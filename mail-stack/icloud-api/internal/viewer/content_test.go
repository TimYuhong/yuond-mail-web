package viewer

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"html"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	xhtml "golang.org/x/net/html"

	"icloud-api/internal/mail"
)

func TestViewerMIME(t *testing.T) {
	const data = "Content-Type: multipart/mixed; boundary=b\r\n\r\n" +
		"--b\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n正常正文\r\n" +
		"--b\r\nContent-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n<p>code=3A 012345</p>\r\n" +
		"--b\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename=blob.bin\r\nContent-Transfer-Encoding: base64\r\n\r\nQUJDREVGR0g=\r\n" +
		"--b\r\nContent-Type: message/rfc822\r\n\r\nSubject: nested\r\n\r\ncode: 999999\r\n--b--\r\n"
	text, web, items, err := mail.ReadViewerMIME(strings.NewReader(data), int64(len(data)))
	if err != nil || text != "正常正文" || web != "<p>code: 012345</p>" || len(items) != 2 ||
		items[0] != (Attachment{Filename: "blob.bin", ContentType: "application/octet-stream", Size: 9}) ||
		items[1] != (Attachment{Filename: "attachment", ContentType: "message/rfc822", Size: 0}) {
		t.Fatalf("incorrect MIME projection: %q %q %v %v", text, web, items, err)
	}
	if _, _, _, err := mail.ReadViewerMIME(strings.NewReader(data), 101<<20); err == nil {
		t.Fatal("oversized archive accepted")
	}
}

func TestViewerArchiveLifecycle(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "mail.eml")
	a := NewArchive(dir)
	write := func(code string) {
		t.Helper()
		if err := os.WriteFile(path, []byte("Content-Type: text/plain; charset=utf-8\n\nNotice: "+code), 0600); err != nil {
			t.Fatal(err)
		}
	}
	ctx := t.Context()
	write("012345")
	st, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if !a.IsReadable("mail.eml") {
		t.Fatal("missing archive")
	}
	var wg sync.WaitGroup
	for i := range 32 {
		wg.Go(func() {
			subject, want := "Verify your email", "012345"
			if i%2 == 0 {
				subject, want = "Receipt", ""
			}
			got, err := a.ListOTP(ctx, "/mail.eml", "012345", subject, true)
			if err != nil || got != want {
				t.Errorf("delivery %d: got %q, %v", i, got, err)
			}
		})
	}
	wg.Wait()
	write("023456")
	if err := os.Chtimes(path, st.ModTime(), st.ModTime()); err != nil {
		t.Fatal(err)
	}
	got, err := a.Read(ctx, "mail.eml", "023456", "Verify your email")
	if err != nil || got.Text != "Notice: 023456" || got.OTP != "023456" || got.Attachments == nil {
		t.Fatalf("stale result %#v %v", got, err)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if a.IsReadable("mail.eml") {
		t.Fatal("deleted archive visible")
	}
	got, err = a.Read(ctx, "mail.eml", "", "")
	if err != nil || got.Text != "" || got.OTP != "" || got.Attachments == nil {
		t.Fatalf("deleted body %#v %v", got, err)
	}
	stopped, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := a.Read(stopped, "mail.eml", "", ""); !errors.Is(err, context.Canceled) {
		t.Fatal("ignored cancellation")
	}
}

func TestViewerArchiveBoundary(t *testing.T) {
	base := t.TempDir()
	dir := filepath.Join(base, "in")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(base, "out.eml")
	if err := os.WriteFile(target, []byte("Subject: foreign\n\nprivate"), 0600); err != nil {
		t.Fatal(err)
	}
	paths := []string{"../out.eml", "/../out.eml", "."}
	if os.Symlink(target, filepath.Join(dir, "link")) == nil {
		paths = append(paths, "link")
	}
	a := NewArchive(dir)
	for _, path := range paths {
		got, err := a.Read(t.Context(), path, "", "")
		if err != nil || got.Text != "" || a.IsReadable(path) {
			t.Errorf("archive path escaped: %q", path)
		}
	}
}

func TestViewerCacheRetention(t *testing.T) {
	a := NewArchive("unused")
	a.put("huge", nil, Body{Text: strings.Repeat("a", 2<<20)})
	if a.bytes != 0 {
		t.Fatal("oversized item retained")
	}
	for i := range 600 {
		a.put(fmt.Sprint(i), nil, Body{Text: "small"})
		if a.lru.Len() > 512 || a.lru.Len() != len(a.cache) {
			t.Fatal("unbounded LRU entries")
		}
	}
	chunk := strings.Repeat("b", 1<<20)
	for i := range 34 {
		a.put(fmt.Sprint("big", i), nil, Body{HTML: chunk})
		if a.bytes > 32<<20 {
			t.Fatal("unbounded LRU bytes")
		}
	}
}

func FuzzViewerDecodedText(f *testing.F) {
	for _, input := range []string{"", "  中文验证码：012345\r\n", "\t<div>plain text</div>", "0️⃣"} {
		f.Add(input)
	}
	f.Fuzz(func(t *testing.T, raw string) {
		if len(raw) > 16384 || !utf8.ValidString(raw) {
			t.Skip()
		}
		encoded := base64.StdEncoding.EncodeToString([]byte(raw))
		for _, label := range []string{"utf-8", "x-missing-charset"} {
			data := "Content-Type: text/plain; charset=" + label + "\nContent-Transfer-Encoding: base64\n\n" + encoded
			plain, web, items, err := mail.ReadViewerMIME(strings.NewReader(data), int64(len(data)))
			if err != nil || web != "" || plain != strings.TrimSpace(raw) || len(items) != 0 {
				t.Fatalf("text round-trip failed: %q %v", plain, err)
			}
		}
	})
}

func FuzzViewerDocument(f *testing.F) {
	for _, url := range []string{"javascript:example", "dAta:text/html,test", " java\nscript:example", "https://example.test/?x=1&y=2"} {
		f.Add(url)
	}
	f.Fuzz(func(t *testing.T, url string) {
		if len(url) > 4096 || !utf8.ValidString(url) {
			t.Skip()
		}
		source := `<html><head><meta charset="latin1"></head><body><script>hidden</script><form>secret</form><a onclick="bad" href="` + html.EscapeString(url) + `">link</a><img onerror="bad" srcdoc="bad"></body></html>`
		doc := Body{HTML: source}.Document()
		if strings.Count(doc, headPrefix) != 1 {
			t.Fatalf("invalid head %q", doc)
		}
		z := xhtml.NewTokenizer(strings.NewReader(doc))
		for {
			switch z.Next() {
			case xhtml.ErrorToken:
				return
			case xhtml.StartTagToken, xhtml.SelfClosingTagToken:
				tag := z.Token()
				if tag.Data == "script" || tag.Data == "form" {
					t.Fatal("active content")
				}
				for _, a := range tag.Attr {
					if strings.HasPrefix(a.Key, "on") || a.Key == "srcdoc" || a.Key == "href" && dangerousURL(a.Val) {
						t.Fatalf("unsafe attribute %#v", a)
					}
				}
			}
		}
	})
}

func TestViewerDocumentIsolatedByRevision(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "body.eml")
	a := NewArchive(dir)
	for i := range 2 {
		want := fmt.Sprintf("合成正文 %d", i)
		raw := "Content-Type: text/html; charset=UTF-8\r\n\r\n<p>" + want + "</p><script>bad()</script>"
		if err := os.WriteFile(path, []byte(raw), 0600); err != nil {
			t.Fatal(err)
		}
		b, err := a.Read(t.Context(), "body.eml", "", "")
		if err != nil {
			t.Fatal(err)
		}
		if b.rendered != nil && b.rendered.doc != "" {
			t.Fatal("eager render")
		}
		var wg sync.WaitGroup
		for range 8 {
			wg.Go(func() {
				doc := b.Document()
				if strings.Contains(doc, "bad()") || !strings.Contains(doc, want) {
					t.Error("stale or unsafe HTML")
				}
			})
		}
		wg.Wait()
		if allowFileCache && (b.rendered == nil || b.rendered.doc == "") {
			t.Error("missing rendered document")
		}
		b.HTML = "<p>different</p>"
		if strings.Contains(b.Document(), want) {
			t.Error("reused revision across inputs")
		}
	}
}

func TestLargeViewerQueue(t *testing.T) {
	dir := t.TempDir()
	a := NewArchive(dir)
	for _, path := range []string{"large.eml", "small.eml"} {
		if err := os.WriteFile(filepath.Join(dir, path), []byte("Subject: example\r\n\r\nok"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Truncate(filepath.Join(dir, "large.eml"), largeArchiveBytes); err != nil {
		t.Fatal(err)
	}
	if err := a.large.lock(t.Context()); err != nil {
		t.Fatal(err)
	}
	defer a.large.unlock()
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Millisecond)
	defer cancel()
	if _, err := a.Read(ctx, "large.eml", "", ""); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("large item bypassed queue: %v", err)
	}
	if len(a.slots) != 0 || len(a.pending) != 0 {
		t.Fatal("abandoned parse still pending")
	}
	ctx2, stop := context.WithTimeout(t.Context(), time.Second)
	defer stop()
	if body, err := a.Read(ctx2, "small.eml", "", ""); err != nil || body.Text != "ok" {
		t.Fatalf("small item stalled: %v", err)
	}
}

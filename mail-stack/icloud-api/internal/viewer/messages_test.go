package viewer

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"math"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"

	"icloud-api/internal/inbox"
	"icloud-api/internal/store"
)

const mailBox = "Box+one@example.test"

func messageFixture(t *testing.T, count int) (*Reader, string) {
	t.Helper()
	db, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	root := t.TempDir()
	r := New(db.DB(), db.DB(), root)
	t.Cleanup(func() { r.Close() })
	_, err = db.DB().Exec(`
    CREATE TABLE read_messages(alias_id INTEGER,message_id INTEGER,PRIMARY KEY(alias_id,message_id));
    INSERT INTO accounts(id,name,email,imap_host,imap_port,imap_username,password_ciphertext,created_at,updated_at)
      VALUES(1,'main','a@test','host.invalid',993,'a','',1,1);
    INSERT INTO aliases(id,account_id,address,api_key_hash,api_key_prefix,created_at,updated_at)
      VALUES(1,1,'Box+one@example.test',X'01','a',1,1),(2,1,'two@example.test',X'02','b',1,1),
            (3,1,'empty@example.test',X'03','c',1,1);
    WITH RECURSIVE ids(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM ids WHERE i<?)
    INSERT INTO archived_messages(id,account_id,uid_validity,upstream_uid,created_at,internal_date,subject,from_json,synced_at)
      SELECT i,1,1,i,i,1700000000000000000+i%5,'','[{"name":"发件人","email":"from@test"}]',1 FROM ids;
    INSERT INTO alias_messages(alias_id,message_id,mailbox_uid,created_at)
      SELECT 1,id,id,1 FROM archived_messages;
    INSERT INTO alias_messages(alias_id,message_id,mailbox_uid,created_at) VALUES (2,1,1,1);
    INSERT INTO read_messages SELECT 1,id FROM archived_messages WHERE id%2=1;`, count)
	if err != nil {
		t.Fatal(err)
	}
	return r, root
}

// Generate ties and a max ID that is not necessarily on page one. The
// concatenated pages must equal an independent in-memory sort, for every size.
func TestMailboxPagePartition(t *testing.T) {
	const count = 211
	r, _ := messageFixture(t, count)
	expected := make([]int, count)
	for i := range expected {
		expected[i] = i + 1
	}
	slices.SortFunc(expected, func(a, b int) int {
		if a%5 == b%5 {
			return b - a
		}
		return b%5 - a%5
	})
	for _, size := range []int{1, 2, 7, 20, 199, 200, 201, 10000} {
		p := url.Values{"limit": {strconv.Itoa(size)}}
		got := make([]int, 0, count)
		for {
			page, err := r.List(t.Context(), " BOX+ONE@example.test ", p)
			if err != nil {
				t.Fatal(err)
			}
			if page.AliasID != 1 || page.Address != mailBox || page.MaxMessageID != count || page.TotalCount != count || page.NextCursor == nil {
				t.Fatalf("inconsistent mailbox metadata, size %d", size)
			}
			if len(page.Messages) != min(count-len(got), size, maxMessages) {
				t.Fatalf("page length %d, offset %d, size %d", len(page.Messages), len(got), size)
			}
			for _, m := range page.Messages {
				if m.Unread != (m.ID%2 == 0) || m.Subject != "(无主题)" || m.From != "发件人 <from@test>" || m.ReceivedAt != "2023-11-15 06:13:20" {
					t.Fatalf("header/flag mismatch %+v", m)
				}
				got = append(got, int(m.ID))
			}
			if *page.NextCursor == nil {
				break
			}
			if len(got) >= count {
				t.Fatal("spurious next page")
			}
			p.Set("cursor", **page.NextCursor)
		}
		if !slices.Equal(got, expected) {
			t.Fatalf("lost or duplicated deliveries, size %d", size)
		}
	}
	legacy, err := r.List(t.Context(), mailBox, nil)
	if err != nil || legacy.TotalCount != count || legacy.MaxMessageID != count || len(legacy.Messages) != maxMessages {
		t.Fatal(err)
	}
	b, _ := json.Marshal(legacy)
	if strings.Contains(string(b), "next_cursor") {
		t.Fatal("legacy shape changed")
	}
	last, err := r.List(t.Context(), "empty@example.test", url.Values{"cursor": {""}})
	b, _ = json.Marshal(last)
	if err != nil || !strings.Contains(string(b), `"messages":[]`) || !strings.Contains(string(b), `"next_cursor":null`) {
		t.Fatal(err, string(b))
	}
}

func TestMailboxRecipientAndReadBoundary(t *testing.T) {
	r, dir := messageFixture(t, 1)
	const mime = "Content-Type: text/html; charset=utf-8\r\n\r\n<p>你好</p><script>unsafe()</script>"
	if err := os.WriteFile(filepath.Join(dir, "test.eml"), []byte(mime), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := r.archive.Exec("UPDATE archived_messages SET content_path='test.eml',content_state='available'"); err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	const address = "two@example.test"
	marks := 0
	mark := func(ctx context.Context, aliasID, messageID int64, addr string) error {
		if aliasID != 2 || messageID != 1 || addr != address {
			t.Fatalf("wrong delivery %d/%d %q", aliasID, messageID, addr)
		}
		marks++
		_, err := r.state.ExecContext(ctx, "INSERT OR IGNORE INTO read_messages VALUES(?,?)", aliasID, messageID)
		return err
	}
	preview, err := r.Detail(ctx, address, 1, "/here", true, mark)
	if err != nil || !preview.HasHTML || preview.HTML == nil || !strings.Contains(*preview.HTML, "你好") || strings.Contains(*preview.HTML, "unsafe()") || preview.To != address {
		t.Fatal(err, preview)
	}
	plus, err := r.Detail(ctx, mailBox, 1, "/here/", true, nil)
	if err != nil || plus.HTMLURL != "/here/messages/1/html?address=box%2Bone%40example.test" {
		t.Fatal(err, plus.HTMLURL)
	}
	for _, target := range []string{"missing@test", "empty@example.test"} {
		_, err = r.Detail(ctx, target, 1, "/here", false, mark)
		var problem *inbox.Error
		if !errors.As(err, &problem) || problem.Status != 404 {
			t.Fatalf("wrong alias accepted %q %v", target, err)
		}
	}
	before, err := r.List(ctx, address, nil)
	if err != nil || !before.Messages[0].Unread || marks != 0 {
		t.Fatal("preview caused read or leaked another alias' state", err)
	}
	refused := errors.New("reader owner offline")
	_, err = r.Detail(ctx, address, 1, "/here", false, func(context.Context, int64, int64, string) error { return refused })
	if !errors.Is(err, refused) {
		t.Fatal("unconfirmed read was accepted")
	}
	normal, err := r.Detail(ctx, address, 1, "/here", false, mark)
	b, _ := json.Marshal(normal)
	if err != nil || marks != 1 || strings.Contains(string(b), `"html":`) || !strings.Contains(string(b), `"attachments":[]`) {
		t.Fatal(err, string(b))
	}
	doc, err := r.HTML(ctx, address, 1, mark)
	if err != nil || doc != *preview.HTML || marks != 2 {
		t.Fatal("preview and document differ", err)
	}
	after, err := r.List(ctx, address, nil)
	if err != nil || after.Messages[0].Unread {
		t.Fatal("stale flags after read", err)
	}
}

func FuzzMailCursorRoundTrip(f *testing.F) {
	f.Add(int64(0), int64(1))
	f.Add(int64(math.MaxInt64), int64(math.MaxInt64))
	f.Add(int64(-1), int64(123))
	f.Add(int64(1), int64(0))
	f.Fuzz(func(t *testing.T, date, id int64) {
		m := mailRow{date: date, id: id}
		k, ok := mailCursor(m.cursor())
		if ok != (date >= 0 && id > 0) || ok && k != m {
			t.Fatal("cursor domain or round trip")
		}
		raw := strconv.FormatInt(date, 10) + ":" + strconv.FormatInt(id, 10)
		for _, bad := range []string{"0" + raw, raw + ":1", "+" + raw, raw + "\n", strings.Repeat("9", 20) + ":2"} {
			if _, ok := mailCursor(base64.URLEncoding.EncodeToString([]byte(bad))); ok {
				t.Fatalf("accepted invalid cursor %q", bad)
			}
		}
	})
}

// Interleaving insertion and deletion of the page anchor must not move
// unseen, older messages across the cursor. Totals must reflect the new view.
func TestMailboxMutationAcrossPages(t *testing.T) {
	for _, size := range []int{1, 7, 13, 29} {
		r, _ := messageFixture(t, 31)
		ctx := t.Context()
		baseline, err := r.List(ctx, mailBox, nil)
		if err != nil {
			t.Fatal(err)
		}
		head, err := r.List(ctx, mailBox, url.Values{"limit": {strconv.Itoa(size)}})
		if err != nil {
			t.Fatal(err)
		}
		if _, err = r.archive.Exec(`
            DELETE FROM alias_messages WHERE alias_id=1 AND message_id=?;
            INSERT INTO archived_messages(id,account_id,uid_validity,upstream_uid,created_at,internal_date,synced_at)
              VALUES (999,1,1,999,1,1800000000000000000,1);
            INSERT INTO alias_messages(alias_id,message_id,mailbox_uid,created_at) VALUES(1,999,999,1)`, head.Messages[size-1].ID); err != nil {
			t.Fatal(err)
		}
		next, err := r.List(ctx, mailBox, url.Values{"limit": {"200"}, "cursor": {**head.NextCursor}})
		if err != nil || next.MaxMessageID != 999 || next.TotalCount != 31 || !slices.Equal(next.Messages, baseline.Messages[size:]) {
			t.Fatalf("page drift after anchor deletion at %d: %v", size, err)
		}
	}
}

func TestMailboxOTPIsolation(t *testing.T) {
	r, _ := messageFixture(t, 1)
	if _, err := r.archive.Exec("UPDATE alias_messages SET otp=CASE WHEN alias_id=1 THEN '234567' ELSE '987654' END"); err != nil {
		t.Fatal(err)
	}
	for i := range 32 {
		addr, expected := mailBox, "234567"
		if i%2 != 0 {
			addr, expected = "two@example.test", "987654"
		}
		detail, err := r.Detail(t.Context(), addr, 1, "/admin", true, nil)
		if err != nil || detail.OTP != expected {
			t.Fatalf("wrong preview OTP on delivery %d: %v", i, err)
		}
		page, err := r.List(t.Context(), addr, nil)
		if err != nil || page.Messages[0].OTP != expected {
			t.Fatalf("wrong list OTP on delivery %d: %v", i, err)
		}
	}
}

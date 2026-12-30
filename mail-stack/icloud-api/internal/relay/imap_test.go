package relay

import (
	"bufio"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"net"
	"strings"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2/imapclient"
	"golang.org/x/text/encoding/simplifiedchinese"
)

func TestRelayAppleMessages(t *testing.T) {
	const apple = "Apple <appleid@id.apple.com>"
	for _, tc := range []struct {
		sender, subject, body, want string
		ok                          bool
	}{
		{apple, "请验证您的邮箱", "请填写验证码：213456", "213456", true},
		{apple, "Apple 邮箱验证", "<html><head><style>body{color:#123456}</style></head><body><a href='https://app.test/999888'>Verify</a><script>777777</script><strong>849201</strong></body></html>", "849201", true},
		{apple, "Verification", "https://apple.example.test/123456 test@example.test #111222", "", true},
		{apple, "Welcome", "Copyright 2026", "", true},
		{apple, "Payment", "Order ID: 554433, CA 950140", "", true},
		{apple, "Code", "1234567", "", true},
		{"\"apple.com\" <fake@invalid.test>", "Code", "123456", "", false},
		{"Apple <apple@apple.com.example>", "Code", "123456", "", false},
		{"Apple <apple@badapple.com>", "Code", "123456", "", false},
	} {
		raw := fmt.Sprintf("From: %s\r\nSubject: %s\r\nContent-Type: text/html; charset=utf-8\r\n\r\n%s", tc.sender, tc.subject, tc.body)
		_, code, ok := parseApple([]byte(raw))
		if ok != tc.ok || code != tc.want {
			t.Errorf("%q got %q accepted=%v", tc.subject, code, ok)
		}
	}
	gb := func(text string) string {
		b, err := simplifiedchinese.GBK.NewEncoder().String(text)
		if err != nil {
			t.Fatal(err)
		}
		return base64.StdEncoding.EncodeToString([]byte(b))
	}
	raw := "From: " + apple + "\r\nSubject: =?GB2312?B?" + gb("验证您的电子邮件地址") + "?=\r\nContent-Type: text/plain; charset=gb2312\r\nContent-Transfer-Encoding: base64\r\n\r\n" + gb("请在 2026 年完成验证。验证码为：374217")
	title, code, ok := parseApple([]byte(raw))
	if !ok || title != "验证您的电子邮件地址" || code != "374217" {
		t.Fatalf("GB2312 %q %q", title, code)
	}
}

// A scripted wire peer checks that over-size, old and unrelated messages
// are never downloaded. No live IMAP or DNS access is possible in this test.
func TestRelayScanReadOnly(t *testing.T) {
	client, peer := net.Pipe()
	defer client.Close()
	peer.SetDeadline(time.Now().Add(4 * time.Second))
	done := make(chan error, 1)
	go func() {
		defer peer.Close()
		done <- scriptedMailbox(peer)
	}()
	c := imapclient.New(client, nil)
	defer c.Close()
	if err := c.WaitGreeting(); err != nil {
		t.Fatal(err)
	}
	out := Code{}
	err := scanInbox(c, 42, time.Date(2026, 12, 25, 1, 0, 0, 0, time.UTC), &out)
	if err != nil {
		t.Errorf("scan %v", err)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if !out.Found || out.Code != "849201" || out.Subject != "Verification" || out.ReceivedAt != "2026-12-25 09:30:00" {
		t.Fatalf("unexpected code or date: %+v", out)
	}
}

func scriptedMailbox(conn net.Conn) error {
	fmt.Fprint(conn, "* PREAUTH [CAPABILITY IMAP4rev1] ready\r\n")
	rd := bufio.NewReader(conn)
	raw := "From: Apple <test@id.apple.com>\r\nSubject: Verification\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\nYour code is 849201\r\n"
	noCode := strings.ReplaceAll(raw, "849201", "hello")
	for i, want := range []string{"FETCH 23:42", "UID FETCH 139", "UID FETCH 138"} {
		line, err := rd.ReadString('\n')
		if err != nil {
			return err
		}
		tag, cmd, _ := strings.Cut(line, " ")
		if !strings.HasPrefix(cmd, want) || i > 0 && !strings.Contains(cmd, "BODY.PEEK[]<0.262144>") {
			return fmt.Errorf("unexpected IMAP request %q", cmd)
		}
		if i == 0 {
			for _, m := range []struct {
				n, size, day int
				host         string
			}{
				{42, 400000, 25, "apple.com"}, {41, 42, 25, "other.test"}, {40, 400, 24, "apple.com"}, {39, len(noCode), 25, "id.apple.com"}, {38, len(raw), 25, "id.apple.com"},
			} {
				fmt.Fprintf(conn, "* %d FETCH (UID %d RFC822.SIZE %d INTERNALDATE \"%02d-Dec-2026 01:30:00 +0000\" ENVELOPE (NIL NIL ((NIL NIL \"test\" \"%s\")) NIL NIL NIL NIL NIL NIL NIL))\r\n", m.n, m.n+100, m.size, m.day, m.host)
			}
		} else {
			msg := raw
			if i == 1 {
				msg = noCode
			}
			fmt.Fprintf(conn, "* %d FETCH (UID %d BODY[]<0> {%d}\r\n%s)\r\n", 40-i, 140-i, len(msg), msg)
		}
		fmt.Fprintf(conn, "%s OK success\r\n", tag)
	}
	return nil
}

func TestRelayMX(t *testing.T) {
	for _, tc := range []struct {
		records []*net.MX
		err     error
		ok      bool
		status  string
	}{
		{[]*net.MX{{Host: "m.test.", Pref: 5}}, nil, true, "primary_ok"},
		{[]*net.MX{{Host: "B.test.", Pref: 5}, {Host: "M.test.", Pref: 5}}, nil, true, "shared_priority"},
		{[]*net.MX{{Host: "m.test.", Pref: 10}, {Host: "b.test.", Pref: 5}}, nil, false, "backup_only"},
		{[]*net.MX{{Host: "b.test.", Pref: 5}}, nil, false, "no_mx"},
		{nil, &net.DNSError{IsNotFound: true}, false, "no_mx"},
		{nil, errors.New("sensitive DNS detail"), false, "dns_error"},
	} {
		result := CheckMX(t.Context(), "example.test", "m.test", func(ctx context.Context, d string) ([]*net.MX, error) {
			if d != "example.test." {
				t.Fatal("expected absolute DNS name")
			}
			if _, ok := ctx.Deadline(); !ok {
				t.Fatal("missing deadline")
			}
			return tc.records, tc.err
		})
		if result.OK != tc.ok || result.Status != tc.status || result.Records == nil || strings.Contains(result.Error, "sensitive") {
			t.Fatalf("MX projection %+v", result)
		}
	}
}

func FuzzRelayIdentifiers(f *testing.F) {
	for _, v := range []string{"@EXAMPLE.Test.", "Ab_cd-1", "!x", "a..b", "inbox", "db.example\r\n", "本地", "a.test;", "-flag", "local@host", "@localhost"} {
		f.Add(v)
	}
	f.Fuzz(func(t *testing.T, v string) {
		for _, parse := range []func(string) (string, error){Domain, LocalPart} {
			norm, err := parse(v)
			if err != nil {
				continue
			}
			again, err := parse(norm)
			if err != nil || again != norm || norm == "" || norm[0] == '-' || strings.ContainsAny(norm, "@:\r\n \t/;") || strings.Contains(norm, "..") {
				t.Fatalf("unsafe or unstable token %q", norm)
			}
		}
	})
}

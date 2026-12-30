package httpserver

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func viewer79SQL(t *testing.T, db *sql.DB, q string, params ...any) {
	t.Helper()
	if _, err := db.ExecContext(t.Context(), q, params...); err != nil {
		t.Fatal(err)
	}
}

func viewer79JSON(t *testing.T, name string, out any) {
	t.Helper()
	data, err := os.ReadFile("testdata/viewer79_" + name + ".json")
	if err != nil {
		t.Fatal(err)
	}
	if err = json.Unmarshal(data, out); err != nil {
		t.Fatal(err)
	}
}

// The same four generated MIME messages serve the route, load and cutover
// tests. No live inbox is opened. Only alias 233 shares message 59999 with 239.
func viewer79Fixtures(t *testing.T, l *lab79, size, multipartCount int) time.Time {
	t.Helper()
	return viewer79FixturesAt(t, l, size, multipartCount, time.Now().Truncate(time.Second))
}

func viewer79FixturesAt(t *testing.T, l *lab79, size, multipartCount int, now time.Time) time.Time {
	t.Helper()
	if (size != 60000 && size != 240000) || multipartCount < 0 || multipartCount > 9990 {
		t.Fatal("unexpected viewer lab dimensions")
	}
	var mime map[string]string
	viewer79JSON(t, "mime", &mime)
	write := func(name, raw string) {
		t.Helper()
		if filepath.Base(name) != name || raw == "" {
			t.Fatal("invalid lab MIME fixture")
		}
		if err := os.WriteFile(filepath.Join(l.archive, name), []byte(raw), 0600); err != nil {
			t.Fatal(err)
		}
	}
	for name, raw := range mime {
		write(name, raw)
	}
	for i := 59990; i > 59990-multipartCount; i-- {
		write(fmt.Sprintf("mail-%d.eml", i), fmt.Sprintf("X-Fixture-Id: %d\r\n", i)+mime["alt.eml"])
	}
	var got int
	if err := l.db.QueryRow("SELECT count(*) FROM archived_messages").Scan(&got); err != nil {
		t.Fatal(err)
	}
	if got != size {
		t.Fatalf("seeded %d messages, expected %d", got, size)
	}
	viewer79SQL(t, l.db, `UPDATE archived_messages SET
   internal_date=$1::bigint - CASE WHEN id<=60000 THEN 60000-id ELSE id-1 END*$2::bigint,
   created_at=$1::bigint-abs(60000-id)*1000000000,
   subject=CASE WHEN id>60000 THEN '通知' ELSE subject END,
   from_json=CASE WHEN id>60000 THEN '[]' ELSE from_json END,
   synced_at=CASE WHEN id>60000 THEN 1 ELSE synced_at END,
   content_state='available', content_path=CASE id
     WHEN 59999 THEN 'alt.eml' WHEN 59998 THEN 'plain.eml' WHEN 59997 THEN 'cn.eml'
     WHEN 59996 THEN 'missing.eml' ELSE 'basic.eml' END`, now.UnixNano(), 600000000000000/size)
	viewer79SQL(t, l.db, `UPDATE archived_messages SET subject='登录验证码' WHERE id BETWEEN 59997 AND 59999;
 UPDATE alias_messages SET otp='235716' WHERE message_id=59998;
 UPDATE alias_messages SET otp='582174' WHERE message_id=59999`)
	viewer79SQL(t, l.db, `INSERT INTO alias_messages(alias_id,message_id,mailbox_uid,created_at,otp)
 VALUES (233,59999,$1,$2,'582174')`, size/240+1, now.UnixNano())
	if multipartCount != 0 {
		viewer79SQL(t, l.db, `UPDATE archived_messages SET content_path='mail-'||id||'.eml',subject='登录验证码'
   WHERE id>$1 AND id<=59990`, 59990-multipartCount)
		viewer79SQL(t, l.db, "UPDATE alias_messages SET otp='582174' WHERE message_id>$1 AND message_id<=59990", 59990-multipartCount)
	}
	viewer79SQL(t, l.db, "ANALYZE")
	return now
}
func viewer79Read(t *testing.T, c *http.Client, endpoint string, status int) ([]byte, http.Header) {
	t.Helper()
	req, e := http.NewRequestWithContext(t.Context(), "GET", endpoint, nil)
	labMust79(t, e)
	res, e := c.Do(req)
	labMust79(t, e)
	defer res.Body.Close()
	data, e := io.ReadAll(res.Body)
	labMust79(t, e)
	cache := res.Header.Get("Cache-Control")
	privateAliasPage := strings.HasSuffix(req.URL.Path, "/aliases") && cache == "no-store, private"
	if res.StatusCode != status || res.Header.Get("X-Request-ID") == "" || status == 200 && cache != "no-store" && !privateAliasPage {
		t.Fatalf("GET %s status=%d want %d, Cache-Control=%q", req.URL.Path, res.StatusCode, status, cache)
	}
	if !strings.HasPrefix(res.Header.Get("Content-Type"), "application/json") && !strings.HasPrefix(res.Header.Get("Content-Type"), "text/html") {
		t.Fatal("missing response type")
	}
	return data, res.Header
}

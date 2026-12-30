package httpserver

import (
	"context"
	"encoding/json"
	"html"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/gin-gonic/gin"

	"icloud-api/internal/secure"
	"icloud-api/internal/store"
	"icloud-api/internal/viewer"
)

const (
	fixturePublicAddress = "a-long-public-mailbox@reader.example.test"
	fixturePublicCode    = "Short001"
)

// Synthetic DB and key material only. Both legacy links and current links use the real resolver.
// Both transports use the same DB rows, MIME reader and aggregate queries.
func fixtureReader(t *testing.T) (publicReader, *nextService, string) {
	t.Helper()
	t.Setenv(publicLegacyDir, "")
	db, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	dir := t.TempDir()
	const mime = "MIME-Version: 1.0\r\nContent-Type: multipart/alternative; boundary=x\r\n\r\n--x\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n纯文本验证码 582174\r\n--x\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<h1>合成邮件</h1><p>验证码 582174</p><script>unsafe()</script>\r\n--x--\r\n"
	if err := os.WriteFile(filepath.Join(dir, "fixture.eml"), []byte(mime), 0600); err != nil {
		t.Fatal(err)
	}
	_, err = db.DB().Exec(`
      CREATE TABLE read_messages(alias_id INTEGER,message_id INTEGER,PRIMARY KEY(alias_id,message_id));
      INSERT INTO accounts(id,name,email,imap_host,imap_port,imap_username,password_ciphertext,created_at,updated_at)
        VALUES(1,'test','test@example.test','host.invalid',993,'t','',1,1);
      INSERT INTO aliases(id,account_id,address,api_key_hash,api_key_prefix,created_at,updated_at)
        VALUES(1,1,'a-long-public-mailbox@reader.example.test',zeroblob(32),'a',1,1),(2,1,'other@example.test',X'02','b',1,1);
      CREATE TABLE vault_aliases(alias_id INTEGER PRIMARY KEY);
      CREATE TABLE short_links(code TEXT PRIMARY KEY, alias_id INTEGER,api_key_hash_hex TEXT,created_at INTEGER);
      INSERT INTO short_links VALUES('Short001',1,lower(hex(zeroblob(32))),1);
      WITH RECURSIVE ids(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM ids WHERE i<24)
      INSERT INTO archived_messages(id,account_id,uid_validity,upstream_uid,created_at,internal_date,subject,from_json,synced_at,content_path,content_state)
        SELECT i,1,1,i,i,1700000000000000000+i,'测试来信 '||i,'[{"name":"Yuond","email":"sender@example.test"}]',1,'fixture.eml','available' FROM ids;
      INSERT INTO alias_messages(alias_id,message_id,mailbox_uid,created_at,otp)
        SELECT CASE WHEN id=1 THEN 2 ELSE 1 END,id,id,1,CASE WHEN id=24 THEN '582174' ELSE '' END FROM archived_messages;`)
	if err != nil {
		t.Fatal(err)
	}
	box := viewer.New(db.DB(), db.DB(), dir)
	t.Cleanup(func() {
		box.Close()
		var marked int
		if err := db.DB().QueryRow("SELECT count(*) FROM read_messages").Scan(&marked); err != nil || marked != 0 {
			t.Errorf("public read modified flags: %d %v", marked, err)
		}
	})
	cipher, err := secure.NewCipher(make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	token, err := cipher.DirectLinkToken(1, make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	next := &nextService{archive: db.DB(), state: db.DB(), cipher: cipher, box: box}
	return publicReader{
		box: box, resolve: next.resolvePublic,
		stream: func(c *gin.Context, address string, valid func(context.Context) bool) {
			if address != fixturePublicAddress || !valid(c.Request.Context()) {
				c.Status(401)
				return
			}
			c.Data(200, "text/event-stream", []byte("event: ready\ndata: {}\n\n"))
		},
	}, next, token
}

func registerReaderFixture(r publicReader) *gin.Engine {
	router := gin.New()
	router.GET("/", func(c *gin.Context) { publicEntry(c, 200) })
	r.register(router)
	return router
}

func checkPublicGET(t *testing.T, router http.Handler, path string, status int) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, path, nil)
	req.Header.Set("Accept", "text/html")
	rr := httptest.NewRecorder()
	router.ServeHTTP(rr, req)
	if rr.Code != status {
		t.Fatalf("%s: expected %d, got %d", path, status, rr.Code)
	}
	if !strings.HasPrefix(path, "/viewer-assets/") && rr.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("%s: unsafe caching", path)
	}
	return rr
}

func TestPublicReaderIsolation(t *testing.T) {
	r, n, fixturePublicToken := fixtureReader(t)
	router := registerReaderFixture(r)
	t.Setenv("ICLOUD_API_PUBLIC_DIR", "")
	checkPublicGET(t, router, "/html", 503)
	for _, base := range []string{"/html/" + fixturePublicCode, publicTokenPrefix} {
		path := func(suffix, query string) string {
			params, _ := url.ParseQuery(query)
			if base == publicTokenPrefix {
				params.Set("token", fixturePublicToken)
			}
			if len(params) > 0 {
				return base + suffix + "?" + params.Encode()
			}
			return base + suffix
		}
		get := func(suffix, query string) string {
			return checkPublicGET(t, router, path(suffix, query), 200).Body.String()
		}
		if all := get("/messages", ""); strings.Contains(all, "next_cursor") || strings.Contains(all, "alias_id") || strings.Contains(all, "total_count") {
			t.Error("legacy public response shape")
		}
		var page struct {
			Messages []viewer.Message
			Next     string `json:"next_cursor"`
		}
		if err := json.Unmarshal([]byte(get("/messages", "limit=1&address=other@example.test")), &page); err != nil || len(page.Messages) != 1 || page.Messages[0].ID != 24 || page.Messages[0].OTP != "582174" || page.Next == "" {
			t.Fatalf("initial page: %v %#v", err, page)
		}
		if err := json.Unmarshal([]byte(get("/messages", "limit=1&cursor="+url.QueryEscape(page.Next))), &page); err != nil || len(page.Messages) != 1 || page.Messages[0].ID != 23 {
			t.Fatal("cursor did not advance")
		}
		checkPublicGET(t, router, path("/messages/1", "address=other@example.test"), 404)
		checkPublicGET(t, router, path("/messages/1/html", ""), 404)
		checkPublicGET(t, router, path("/messages", "cursor=invalid"), 400)
		checkPublicGET(t, router, path("/messages/invalid", ""), 422)
		detail := get("/messages/24", "")
		var body viewer.Detail
		if err := json.Unmarshal([]byte(detail), &body); err != nil || body.HTMLURL != path("/messages/24/html", "") || body.HTML != nil || strings.Contains(detail, "alias_id") {
			t.Fatal("unexpected detail shape")
		}
		preview := get("/messages/24", "preview=true")
		if !strings.Contains(preview, "合成邮件") || strings.Contains(preview, "unsafe()") || !strings.Contains(preview, `"html":`) {
			t.Fatal("invalid preview")
		}
		html := checkPublicGET(t, router, body.HTMLURL, 200)
		if !strings.Contains(html.Header().Get("Content-Security-Policy"), "script-src 'none'") || strings.Contains(html.Body.String(), "unsafe()") {
			t.Fatal("unsandboxed HTML")
		}
		if !strings.Contains(get("/events", ""), "event: ready") {
			t.Fatal("SSE failed")
		}
	}
	checkPublicGET(t, router, publicTokenPrefix+"/messages", 422)
	checkPublicGET(t, router, publicTokenPrefix+"/messages?token="+fixturePublicToken+"&token=x", 401)
	checkPublicGET(t, router, "/html/Revoked1/messages?token="+fixturePublicToken, 401)
	checkPublicGET(t, router, "/html/Revoked1/events", 401)
	checkPublicGET(t, router, publicTokenPrefix+"/messages/24?token=invalid", 401)
	for _, issue := range []func(int64, []byte) (string, error){n.cipher.RecentMailToken, n.cipher.OTPToken} {
		token, err := issue(1, make([]byte, 32))
		if err != nil {
			t.Fatal(err)
		}
		checkPublicGET(t, router, publicTokenPrefix+"/messages?token="+token, 200)
	}
	for _, stmt := range []string{
		"INSERT INTO vault_aliases VALUES(1)",
		"DELETE FROM vault_aliases; UPDATE accounts SET enabled=0 WHERE id=1",
		"UPDATE accounts SET enabled=1; UPDATE aliases SET enabled=0 WHERE id=1",
		"UPDATE aliases SET enabled=1,api_key_hash=randomblob(32) WHERE id=1",
	} {
		if _, err := n.archive.Exec(stmt); err != nil {
			t.Fatal(err)
		}
		checkPublicGET(t, router, publicTokenPrefix+"/messages?token="+fixturePublicToken, 401)
		checkPublicGET(t, router, "/html/"+fixturePublicCode+"/messages", 401)
	}
	for _, suffix := range []string{"/messages", "/messages/24", "/messages/24/html", "/events"} {
		// Replace this address between resolution and publication.
		calls := 0
		r.resolve = func(context.Context, string, string) (string, int64, error) {
			calls++
			return fixturePublicAddress, int64(calls), nil
		}
		checkPublicGET(t, registerReaderFixture(r), "/html/"+fixturePublicCode+suffix, 401)
	}
}

func TestPublicReaderLegacyLimit(t *testing.T) {
	r, n, token := fixtureReader(t)
	_, err := n.archive.Exec(`
        WITH RECURSIVE ids(i) AS (SELECT 25 UNION ALL SELECT i+1 FROM ids WHERE i<205)
        INSERT INTO archived_messages(id,account_id,uid_validity,upstream_uid,created_at,internal_date,subject,from_json,synced_at)
          SELECT i,1,1,i,i,1700000000000000000+i,'','[]',1 FROM ids;
        INSERT INTO alias_messages(alias_id,message_id,mailbox_uid,created_at)
          SELECT 1,id,id,1 FROM archived_messages WHERE id>=25;`)
	if err != nil {
		t.Fatal(err)
	}
	router := registerReaderFixture(r)
	for _, path := range []string{"/html/" + fixturePublicCode + "/messages", publicTokenPrefix + "/messages?token=" + token} {
		body := checkPublicGET(t, router, path, 200).Body.Bytes()
		var page viewer.MessageList
		if err := json.Unmarshal(body, &page); err != nil || len(page.Messages) != 200 || page.Messages[0].ID != 205 || page.Messages[199].ID != 6 || strings.Contains(string(body), "next_cursor") {
			t.Fatal("legacy limit broken")
		}
	}
}

func TestPublicReaderStatic(t *testing.T) {
	r, _, fixturePublicToken := fixtureReader(t)
	router := registerReaderFixture(r)
	dir := t.TempDir()
	t.Setenv("ICLOUD_API_PUBLIC_DIR", dir)
	put := func(name, body string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
	}
	put("index.html", "<html>admin</html>")
	checkPublicGET(t, router, "/html", 503)
	put("index.html", `<html data-yuond-reader="ready"></html>`)
	if err := os.Mkdir(filepath.Join(dir, "viewer-assets"), 0700); err != nil {
		t.Fatal(err)
	}
	put("viewer-assets/reader-aBcD1234.js", "export {}")
	for _, path := range []string{"/", "/html", "/html/" + fixturePublicCode, publicTokenPrefix, publicTokenPrefix + "?token=" + fixturePublicToken} {
		resp := checkPublicGET(t, router, path, 200)
		if resp.Header().Get("Referrer-Policy") != "no-referrer" || !strings.Contains(resp.Body.String(), "ready") || strings.Contains(resp.Body.String(), fixturePublicToken) {
			t.Fatal("unsafe shell")
		}
	}
	if !strings.Contains(checkPublicGET(t, router, "/html/Revoked1", 401).Body.String(), "expired") {
		t.Fatal("missing expired state")
	}
	for _, name := range []string{"index.html", "App-aBcD1234.js", "reader-bbbbbbbb.css", "reader-aBcD1234.js.map", "reader-aBcD1234.js%2f.."} {
		checkPublicGET(t, router, "/viewer-assets/"+name, 404)
	}
	js := checkPublicGET(t, router, "/viewer-assets/reader-aBcD1234.js", 200)
	if !strings.HasPrefix(js.Header().Get("Content-Type"), "text/javascript") || !strings.Contains(js.Header().Get("Cache-Control"), "immutable") {
		t.Fatal("incorrect JS response")
	}
}

func TestPublicReaderChromium(t *testing.T) {
	dir := os.Getenv("TEST_PUBLIC_READER_DIR")
	if dir == "" {
		t.Skip("set TEST_PUBLIC_READER_DIR to the standalone production build")
	}
	t.Setenv("ICLOUD_API_PUBLIC_DIR", dir)
	r, _, token := fixtureReader(t)
	r.stream = func(c *gin.Context, address string, valid func(context.Context) bool) {
		if address != fixturePublicAddress || !valid(c.Request.Context()) {
			c.Status(401)
			return
		}
		c.Header("Content-Type", "text/event-stream")
		if sendFrame(c, "ready", gin.H{"ok": true}) {
			<-c.Request.Context().Done()
		}
	}
	srv := httptest.NewServer(registerReaderFixture(r))
	defer srv.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 90*time.Second)
	defer cancel()
	testPath := filepath.Join("..", "..", "..", "..", "tests", "console-v76.mjs")
	run := func(mode string) {
		t.Helper()
		cmd := exec.CommandContext(ctx, "node", testPath, srv.URL, mode)
		cmd.Env = append(os.Environ(), "TEST_READER_TOKEN="+token)
		out, err := cmd.CombinedOutput()
		t.Log(string(out))
		if err != nil {
			t.Fatal(err)
		}
	}
	run("react")
	if legacy := os.Getenv("TEST_PUBLIC_LEGACY_DIR"); legacy != "" {
		t.Setenv(publicLegacyDir, legacy)
		run("legacy")
	}
}

func TestPublicReaderLegacySwitch(t *testing.T) {
	r, _, token := fixtureReader(t)
	router := registerReaderFixture(r)
	react, legacy := t.TempDir(), t.TempDir()
	t.Setenv("ICLOUD_API_PUBLIC_DIR", react)
	write := func(dir, name, body string) {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write(react, "index.html", `<html data-yuond-reader="ready"></html>`)
	before := checkPublicGET(t, router, "/html/Short001/messages", 200).Body.String()
	t.Setenv(publicLegacyDir, "relative")
	checkPublicGET(t, router, "/html", 503)
	t.Setenv(publicLegacyDir, legacy)
	for _, name := range []string{"entry.html", "short.html", "token.html"} {
		write(legacy, name, `<html data-reader-legacy="v1"><title>__ADDRESS_HTML__</title><script>var x=__ADDRESS_JSON__</script></html>`)
	}
	for _, path := range []string{"/", "/html", "/html/Short001", publicTokenPrefix + "?token=" + token} {
		resp := checkPublicGET(t, router, path, 200)
		if strings.Contains(resp.Body.String(), token) || !strings.Contains(resp.Header().Get("Content-Security-Policy"), "script-src 'sha256-") {
			t.Fatal("legacy shell")
		}
	}
	if checkPublicGET(t, router, "/html/Short001/messages", 200).Body.String() != before {
		t.Fatal("API changed during UI rollback")
	}
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	publicReaderEntry(c, 200, `</script><script>alert(1)</script>__ADDRESS_JSON__`, true)
	if rec.Code != 200 || strings.Count(rec.Body.String(), "<script>") != 1 || !strings.Contains(rec.Body.String(), `\u003c/script\u003e`) || !strings.Contains(rec.Body.String(), "&lt;/script&gt;") {
		t.Fatal("unsafe legacy substitution")
	}
	t.Setenv(publicLegacyDir, "")
	if !strings.Contains(checkPublicGET(t, router, "/html/Short001", 200).Body.String(), "ready") {
		t.Fatal("react switch failed")
	}
}

func FuzzPublicReaderLegacyAddress(f *testing.F) {
	for _, address := range []string{"收件箱@example.test", "__ADDRESS_HTML__@__ADDRESS_JSON__", "</script><script>alert(1)</script>", "\"'&<>\u2028\u2029"} {
		f.Add(address)
	}
	f.Fuzz(func(t *testing.T, address string) {
		if !utf8.ValidString(address) {
			t.Skip()
		}
		body := legacyAddressSlots("__ADDRESS_HTML__<script>__ADDRESS_JSON__", address)
		text, script, ok := strings.Cut(body, "<script>")
		var decoded string
		if !ok || strings.ContainsAny(text+script, "<>") || html.UnescapeString(text) != address || json.Unmarshal([]byte(script), &decoded) != nil || decoded != address {
			t.Fatal("HTML and JavaScript values must round-trip without introducing markup")
		}
	})
}

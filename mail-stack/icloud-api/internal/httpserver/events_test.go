package httpserver

import (
	"bufio"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"icloud-api/internal/events"
	"icloud-api/internal/viewer"
)

const eventBase = "/admin/api/v1/mail-box"

func eventFixture(t *testing.T) (*adminAPITestEnv, *http.Cookie) {
	t.Helper()
	t.Setenv("ICLOUD_API_EVENTS_ENABLED", "false")
	t.Setenv("ICLOUD_API_IDLE_ENABLED", "false")
	t.Setenv("SSE_HEARTBEAT_S", "0.08")
	t.Setenv("SSE_AUTH_RECHECK_S", "0.16")
	t.Setenv("SSE_MAX_PER_ALIAS", "2")
	t.Setenv("SSE_MAX_CLIENTS", "8")
	t.Setenv("ICLOUD_API_SWAGGER_DIR", filepath.Join("..", "..", "..", "uapi-mail-viewer", "app", "static", "swagger-ui"))
	t.Setenv("PUBLIC_SHORT_ORIGIN", "")
	e := newAdminAPITestEnv(t)
	cookie, _, _ := e.createSession(t, "synthetic", "synthetic-only")
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "mail.eml"), []byte("Subject: test\r\nContent-Type: text/plain\r\n\r\nYour verification code is 123456\r\n"), 0600); err != nil {
		t.Fatal(err)
	}
	db := e.store.DB()
	_, err := db.Exec(`
 CREATE TABLE vault_aliases(alias_id INTEGER PRIMARY KEY,address TEXT,account_id INTEGER,note TEXT,created_at INTEGER);
 CREATE TABLE short_links(code TEXT PRIMARY KEY,alias_id INTEGER,api_key_hash_hex TEXT);
 INSERT INTO accounts(id,name,email,imap_host,imap_port,imap_username,password_ciphertext,created_at,updated_at)
     VALUES(1,'test','a@test','host.invalid',993,'a','',1,1);
 INSERT INTO aliases(id,account_id,address,api_key_hash,api_key_prefix,created_at,updated_at)
     VALUES(1,1,'notify@example.test',zeroblob(32),'a',1,1);
 INSERT INTO short_links SELECT 'syntheticCode',id,lower(hex(api_key_hash)) FROM aliases;
 INSERT INTO archived_messages(id,account_id,uid_validity,upstream_uid,created_at,internal_date,subject,from_json,synced_at,content_path,content_state)
     VALUES(11,1,1,11,1,1700000000000000000,'private subject','[{"name":"Synthetic","email":"from@test"}]',1,'mail.eml','available');
 INSERT INTO alias_messages(alias_id,message_id,mailbox_uid,created_at,otp) VALUES (1,11,1,1,'123456');`)
	if err != nil {
		t.Fatal(err)
	}
	box := viewer.New(db, db, root)
	t.Cleanup(func() { box.Close() })
	s := e.server
	s.SetInboxReader(nil)
	if err = s.SetNext(box, db); err != nil {
		t.Fatal(err)
	}
	api := gin.New()
	api.Use(s.securityHeaders(), s.eventTiming)
	s.registerEvents(api, api.Group("/admin/api/v1"))
	s.registerPublicNext(api)
	api.GET("/healthz", s.health)
	e.router = api
	stop, err := s.StartEvents(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(stop)
	return e, cookie
}
func TestEventAccessAndPerformance(t *testing.T) {
	e, cookie := eventFixture(t)
	for _, path := range []string{"/docs", "/openapi.json", "/events", "/performance", "/performance/clock", "/docs-assets/swagger-ui-bundle.js"} {
		if w := e.request(t, "GET", eventBase+path, nil, "", nil, ""); w.Code != 401 {
			t.Fatalf("anonymous %s: %d", path, w.Code)
		}
	}
	for _, tc := range []struct {
		method, path, body string
		code               int
		contains           string
	}{
		{"GET", "/openapi.json", "", 200, `"/admin/api/v1/mail-box/events"`},
		{"GET", "/docs", "", 200, "swagger-init.js"},
		{"GET", "/docs-assets/swagger-ui.css", "", 200, "swagger-ui"},
		{"GET", "/docs-assets/swagger-ui-bundle.js", "", 200, "SwaggerUIBundle"},
		{"GET", "/docs-assets/not-found", "", 404, "asset not found"},
		{"GET", "/performance/clock", "", 200, "server_ms"},
		{"POST", "/performance", `{"name":"detail_ms","ms":42}`, 200, "ok"},
		{"POST", "/performance", `{"name":"data@example.test","ms":45}`, 422, "invalid"},
		{"POST", "/performance", strings.Repeat("x", 4097), 413, "too large"},
		{"GET", "/performance?window=300", "", 200, "client.detail_ms"},
		{"GET", "/performance?window=3600", "", 200, "sse_clients"},
		{"GET", "/performance?window=86400", "", 200, "live_sse_dropped"},
		{"GET", "/performance?window=1800", "", 400, "window must"},
		{"GET", "/events?address=absent@example.test", "", 404, "address"},
	} {
		w := e.request(t, tc.method, eventBase+tc.path, []byte(tc.body), "application/json", []*http.Cookie{cookie}, "")
		if w.Code != tc.code || !strings.Contains(w.Body.String(), tc.contains) || w.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("%s got %d %s", tc.path, w.Code, w.Header().Get("Cache-Control"))
		}
		if tc.path == "/openapi.json" && (!json.Valid(w.Body.Bytes()) || strings.Contains(w.Body.String(), "/demo-console/admin")) {
			t.Fatal("bad protected spec")
		}
	}
	if w := e.request(t, "GET", "/healthz", nil, "", nil, ""); w.Code != 200 || strings.Contains(w.Body.String(), "@") {
		t.Fatalf("health leak: %s", w.Body.String())
	}
	for _, p := range []string{"/html/secret/messages", "/json/secret", "/api/v1/view/secret", "/admin/api/v1/auth/login/secret", "/admin/api/v1/mail-box/messages/secret"} {
		if strings.Contains(e.server.redactedRequestPath(p), "secret") {
			t.Fatal("short code leaked to access log")
		}
	}
}
func TestEventStreams(t *testing.T) {
	e, cookie := eventFixture(t)
	httpServer := httptest.NewUnstartedServer(e.router)
	// A healthy stream must live longer than the default HTTP write deadline.
	httpServer.Config.WriteTimeout = 30 * time.Millisecond
	httpServer.Start()
	defer httpServer.Close()
	client := httpServer.Client()
	client.Timeout = 4 * time.Second
	open := func(path string, admin bool) *http.Response {
		t.Helper()
		r, err := http.NewRequestWithContext(t.Context(), "GET", httpServer.URL+path, nil)
		if err != nil {
			t.Fatal(err)
		}
		if admin {
			r.AddCookie(cookie)
		}
		resp, err := client.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		return resp
	}
	frame := func(r *bufio.Reader, want string) string {
		t.Helper()
		for {
			var b strings.Builder
			for {
				line, err := r.ReadString('\n')
				if err != nil {
					t.Fatalf("waiting for %s: %v", want, err)
				}
				if line == "\n" {
					break
				}
				b.WriteString(line)
			}
			if b.String() == ": keepalive\n" {
				if want == "keepalive" {
					return ""
				}
				continue
			}
			if !strings.HasPrefix(b.String(), "event: "+want+"\n") {
				t.Fatalf("expected %s got %q", want, b.String())
			}
			return b.String()
		}
	}
	global := open(eventBase+"/events", true)
	defer global.Body.Close()
	private := open(eventBase+"/events?address=notify@example.test", true)
	defer private.Body.Close()
	public := open("/html/syntheticCode/events", false)
	defer public.Body.Close()
	readers := make([]*bufio.Reader, 0, 3)
	for _, res := range []*http.Response{global, private, public} {
		if res.StatusCode != 200 || !strings.HasPrefix(res.Header.Get("Content-Type"), "text/event-stream") || res.Header.Get("X-Accel-Buffering") != "no" {
			t.Fatalf("stream rejected: %v", res.Status)
		}
		r := bufio.NewReader(res.Body)
		frame(r, "ready")
		readers = append(readers, r)
	}
	extra := open("/html/syntheticCode/events", false)
	extra.Body.Close()
	if extra.StatusCode != 429 {
		t.Fatal("per-alias stream limit")
	}
	frame(readers[0], "keepalive")
	emit := func(id int64) {
		e.server.next.events.hub.Publish(events.Signal{Kind: "insert", Alias: 1, Message: 11, Event: id, Started: time.Now()})
	}
	emit(1)
	coarse := frame(readers[0], "new_mail")
	if !strings.Contains(coarse, "notify@example.test") || strings.Contains(coarse, "123456") || strings.Contains(coarse, "subject") {
		t.Fatalf("invalid admin envelope %q", coarse)
	}
	for n, r := range readers[1:] {
		value := frame(r, "new_mail")
		if !strings.Contains(value, `"otp":"123456"`) || !strings.Contains(value, "private subject") || strings.Contains(value, "server_emit_ms") != (n == 0) || strings.Contains(value, "server_pipeline_ms") != (n == 0) {
			t.Fatalf("bad precise envelope %q", value)
		}
	}
	must := func(query string) {
		t.Helper()
		if _, err := e.store.DB().Exec(query); err != nil {
			t.Fatal(err)
		}
	}
	must("DELETE FROM short_links")
	emit(2)
	frame(readers[2], "revoked")
	frame(readers[0], "new_mail")
	frame(readers[1], "new_mail")
	must("INSERT INTO vault_aliases VALUES (1,'notify@example.test',1,'',1)")
	emit(3)
	vault := frame(readers[0], "vault_changed")
	if strings.Contains(vault, "@") || strings.Contains(vault, "123456") {
		t.Fatal("vault leaked")
	}
	frame(readers[1], "new_mail")
	e.server.notifyNext("notify@example.test")
	frame(readers[0], "resync_required")
	frame(readers[1], "mailbox_changed")
	must("DELETE FROM admin_sessions")
	frame(readers[0], "revoked")
	frame(readers[1], "revoked")
}

func TestEventOfflineCalibration(t *testing.T) {
	e, cookie := eventFixture(t)
	e.server.next.events.calibration = 90 * time.Millisecond
	server := httptest.NewServer(e.router)
	defer server.Close()
	client := server.Client()
	client.Timeout = 3 * time.Second
	for _, tc := range []struct{ path, expected string }{
		{eventBase + "/events", "resync_required"}, {"/html/syntheticCode/events", "mailbox_changed"},
	} {
		req, err := http.NewRequestWithContext(t.Context(), "GET", server.URL+tc.path, nil)
		if err != nil {
			t.Fatal(err)
		}
		if strings.HasPrefix(tc.path, "/admin/") {
			req.AddCookie(cookie)
		}
		resp, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		r := bufio.NewScanner(resp.Body)
		seen := false
		for r.Scan() {
			if r.Text() == "event: "+tc.expected {
				seen = true
				break
			}
		}
		resp.Body.Close()
		if !seen {
			t.Fatalf("offline stream lacked %v", tc.expected)
		}
	}
}

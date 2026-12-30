package httpserver

import (
	"bytes"
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"golang.org/x/crypto/bcrypt"
	"icloud-api/internal/config"
	"icloud-api/internal/inbox"
	"icloud-api/internal/secure"
	"icloud-api/internal/store"
	"icloud-api/internal/testedge"
	"icloud-api/internal/testpg"
	"icloud-api/internal/viewer"
	"icloud-api/migrations"
)

// All scenarios own a private cluster. No caller-supplied endpoint, DSN,
// cookies or user data are accepted. The IDLE worker stays off for fixtures.
type lab79 struct {
	pgPrefix                                  string
	restartPG                                 func(func())
	db, state                                 *sql.DB
	store                                     *store.Store
	srv                                       *Server
	base, api, mail, statePath, archive, csrf string
	client                                    *http.Client
	handler                                   http.Handler
	cipher                                    *secure.Cipher
	checks, pages                             *atomic.Int64
	close                                     func()
	username, password                        string
}

func labMust79(t *testing.T, e error) {
	t.Helper()
	if e != nil {
		t.Fatal(e)
	}
}

func seed79(t *testing.T, db, state *sql.DB, n int) {
	t.Helper()
	if n < 0 || n > 240000 {
		t.Fatal("invalid fixture size")
	}
	if n == 0 {
		return
	}
	_, e := db.Exec(fmt.Sprintf(`INSERT INTO accounts (id, name, email, imap_host, imap_port, imap_username,
 password_ciphertext, created_at, updated_at)
 SELECT i,'Synthetic '||i,'test'||i||'@example.invalid','mail.invalid',993,'disabled','unused',1,1 FROM generate_series(1,6) i;
 INSERT INTO aliases (id,account_id,address,api_key_hash,api_key_prefix,mailbox_uid_next,created_at,updated_at)
 SELECT i,1+(i-1)%%6,'box'||i||'@example.test',int8send(i::bigint),'unused',%d,1,1 FROM generate_series(1,240) i;
 INSERT INTO archived_messages (id,account_id,uid_validity,upstream_uid,created_at,internal_date,subject,from_json,synced_at)
 SELECT i,1+(i-1)%%6,1,i,1800000000000000000+i/3,1800000000000000000+i,
 '通知 '||i,'[{"name":"Studio","email":"team@example.test"}]',1800000000000000000+i/3 FROM generate_series(1,%d) i;
 INSERT INTO alias_messages (alias_id,message_id,mailbox_uid,created_at)
 SELECT 1+(id-1)%%240,id,1+(id-1)/240,created_at FROM archived_messages;`, (n+239)/240+1, n))
	labMust79(t, e)
	ddl, e := os.ReadFile("../../migrations/002_inbox_indexes.sql")
	labMust79(t, e)
	for q := range strings.SplitSeq(string(ddl), ";") {
		if strings.TrimSpace(q) != "" {
			_, e = db.Exec(q)
			labMust79(t, e)
		}
	}
	_, e = db.Exec("ANALYZE")
	labMust79(t, e)
	if state == nil {
		return
	}
	tx, e := state.Begin()
	labMust79(t, e)
	defer tx.Rollback()
	for i := 5; i <= 240; i += 5 {
		_, e = tx.Exec("INSERT INTO vault_aliases(alias_id,address,account_id,note,created_at) VALUES(?,?,?,'private',?)", i, fmt.Sprintf("box%d@example.test", i), 1+(i-1)%6, i)
		labMust79(t, e)
	}
	for i := 17; i <= min(n, 60000); i += 397 {
		_, e = tx.Exec("INSERT INTO read_messages VALUES(?,?,1)", 1+(i-1)%240, i)
		labMust79(t, e)
	}
	labMust79(t, tx.Commit())
}

func newLab79(t *testing.T, count int) *lab79 {
	t.Helper()
	if os.Getenv("YUOND_LAB") != "true" {
		t.Skip("set YUOND_LAB=true for isolated PostgreSQL integration")
	}
	return startLab79(t, count, nil)
}

// restore prepares an existing installation, including its original admin,
// before the candidate opens either store for the first time.
func startLab79(t *testing.T, count int, restore func(*lab79)) *lab79 {
	t.Helper()
	dir := t.TempDir()
	root, e := filepath.Abs("../../../..")
	labMust79(t, e)
	for k, v := range map[string]string{
		"ICLOUD_API_PUBLIC_DIR": filepath.Join(root, "dist-reader"), publicLegacyDir: "",
		"ICLOUD_API_SWAGGER_DIR":    filepath.Join(root, "mail-stack/icloud-api/swagger-ui"),
		"ICLOUD_API_EVENTS_ENABLED": "true", "ICLOUD_API_IDLE_ENABLED": "false",
		"SSE_AUTH_RECHECK_S": "0.25", "SSE_HEARTBEAT_S": "0.1", "PUBLIC_SHORT_ORIGIN": "",
		"MADDY_ADMIN_SOCKET": filepath.Join(dir, "disabled.sock"),
	} {
		t.Setenv(k, v)
	}
	l := &lab79{archive: filepath.Join(dir, "archive"), statePath: filepath.Join(dir, "reads.db"), api: "/admin/api/v1", username: "lab-" + strings.ToLower(rand.Text()), password: rand.Text() + rand.Text(), checks: new(atomic.Int64), pages: new(atomic.Int64)}
	l.mail = l.api + "/mail-box"
	l.pgPrefix, l.restartPG = testpg.StartWithRestart(t)
	labMust79(t, os.Mkdir(l.archive, 0700))
	if restore != nil {
		restore(l)
	}
	l.store, e = store.Open(l.pgPrefix + "postgres?sslmode=disable")
	labMust79(t, e)
	l.db = l.store.DB()
	var cleanup []func()
	l.close = sync.OnceFunc(func() {
		for i := len(cleanup) - 1; i >= 0; i-- {
			cleanup[i]()
		}
	})
	t.Cleanup(l.close)
	cleanup = append(cleanup, func() { l.store.Close() })
	l.cipher, e = secure.NewCipher(bytes.Repeat([]byte("x"), 32))
	labMust79(t, e)
	labMust79(t, l.store.ConfigureMailArchive(l.archive, 1<<30))
	labMust79(t, inbox.PrepareEmpty(t.Context(), l.db, l.statePath))
	owner, e := inbox.OpenOwner(l.statePath)
	labMust79(t, e)
	cleanup = append(cleanup, func() { owner.Close() })
	l.state = owner.DB
	seed79(t, l.db, l.state, count)
	labMust79(t, migrations.InstallEvents(t.Context(), l.db))
	l.srv, e = New(l.store, l.cipher, config.Config{GinMode: gin.TestMode, SessionTTL: time.Hour, PollInterval: time.Minute, InboxStatePath: l.statePath}, slog.New(slog.NewTextHandler(io.Discard, nil)), nil)
	labMust79(t, e)
	l.srv.cfg.AdminPath = "/admin"
	l.srv.cfg.InboxStatePath = l.statePath
	reader, e := inbox.Open(l.db, l.statePath)
	labMust79(t, e)
	cleanup = append(cleanup, func() { reader.Close() })
	l.srv.SetInboxReader(reader)
	messages := viewer.New(l.db, reader.StateDB(), l.archive)
	cleanup = append(cleanup, func() { messages.Close() })
	labMust79(t, l.srv.SetNext(messages, l.state))
	l.srv.inbox.afterAuth = func() { l.checks.Add(1) }
	l.srv.inbox.onRead = func() { l.pages.Add(1) }
	if restore == nil {
		hash, e := bcrypt.GenerateFromPassword([]byte(l.password), 12)
		labMust79(t, e)
		_, e = l.store.CreateAdmin(t.Context(), l.username, string(hash))
		labMust79(t, e)
	}
	l.handler, e = l.srv.Router()
	labMust79(t, e)
	stop, e := l.srv.StartEvents(context.Background())
	labMust79(t, e)
	srv := httptest.NewServer(l.handler)
	cleanup = append(cleanup, srv.Close, stop)
	l.base = srv.URL
	l.client, l.csrf = l.login(t)
	return l
}

func (l *lab79) login(t *testing.T) (*http.Client, string) {
	t.Helper()
	jar, e := cookiejar.New(nil)
	labMust79(t, e)
	c := &http.Client{Jar: jar, Transport: &http.Transport{MaxIdleConns: 512, MaxIdleConnsPerHost: 512, IdleConnTimeout: time.Minute}, Timeout: 30 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	t.Cleanup(c.CloseIdleConnections)
	tmp := *l
	tmp.client = c
	tmp.csrf = ""
	tmp.request(t, "GET", l.api+"/auth/session", nil, 401)
	token := func(b []byte, session bool) string {
		var r struct {
			Data struct {
				CSRF  string `json:"csrf_token"`
				Admin struct{ Username string }
			}
		}
		labMust79(t, json.Unmarshal(b, &r))
		if r.Data.CSRF == "" || (session || r.Data.Admin.Username != "") && r.Data.Admin.Username != l.username {
			t.Fatal("session identity or CSRF mismatch")
		}
		return r.Data.CSRF
	}
	tmp.csrf = token(tmp.request(t, "GET", l.api+"/auth/csrf", nil, 200), false)
	tmp.csrf = token(tmp.request(t, "POST", l.api+"/auth/login", map[string]string{"username": l.username, "password": l.password}, 200), false)
	if tmp.csrf != token(tmp.request(t, "GET", l.api+"/auth/session", nil, 200), true) {
		t.Fatal("session CSRF mismatch")
	}
	return c, tmp.csrf
}

func (l *lab79) request(t *testing.T, method, path string, body any, status int) []byte {
	t.Helper()
	var data []byte
	var err error
	switch v := body.(type) {
	case nil:
	case []byte:
		data = v
	case string:
		data = []byte(v)
	default:
		data, err = json.Marshal(body)
		labMust79(t, err)
	}
	req, e := http.NewRequest(method, l.base+path, bytes.NewReader(data))
	labMust79(t, e)
	req.Header.Set("Origin", l.base)
	req.Header.Set("Sec-Fetch-Site", "same-origin")
	if method != "GET" && method != "HEAD" {
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-CSRF-Token", l.csrf)
	}
	resp, e := l.client.Do(req)
	labMust79(t, e)
	defer resp.Body.Close()
	b, e := io.ReadAll(resp.Body)
	labMust79(t, e)
	if resp.StatusCode != status {
		t.Fatalf("%s %s: status %d, want %d", method, req.URL.Path, resp.StatusCode, status)
	}
	return b
}

// Replay the original cookie on a fresh client after logout. Testing with
// the emptied cookie jar alone cannot detect stale session-cache acceptance.
func TestLab79Auth(t *testing.T) {
	l := newLab79(t, 0)
	anon := *l
	anon.client = &http.Client{Transport: l.client.Transport, Timeout: 4 * time.Second}
	endpoint := l.mail + "/inbox"
	anon.request(t, "GET", endpoint, nil, 401)
	l.request(t, "GET", endpoint, nil, 200)
	other := *l
	other.client, other.csrf = l.login(t)
	old, inboxReplay := l.replay(t), l.replay(t)
	old.request(t, "GET", l.api+"/auth/session", nil, 200)
	inboxReplay.request(t, "GET", endpoint, nil, 200)
	l.request(t, "POST", l.api+"/auth/logout", nil, 204)
	old.request(t, "GET", l.api+"/auth/session", nil, 401)
	inboxReplay.request(t, "GET", endpoint, nil, 401)
	other.request(t, "GET", endpoint, nil, 200)
}

// Retain the captured cookie even when an earlier 401 tries to clear it.
type replayJar79 struct{ http.CookieJar }

func (replayJar79) SetCookies(*url.URL, []*http.Cookie) {}

func (l *lab79) replay(t *testing.T) *lab79 {
	t.Helper()
	old := *l
	u, _ := url.Parse(l.base + l.mail + "/inbox")
	jar, _ := cookiejar.New(nil)
	// CookieJar.Cookies omits Path. Letting the fresh jar infer a path from
	// /mail-box/inbox would turn the /auth/session replay into an anonymous GET.
	var found bool
	for _, c := range l.client.Jar.Cookies(u) {
		if c.Name == sessionCookie && c.Value != "" {
			c.Path = l.srv.cfg.AdminPath
			jar.SetCookies(u, []*http.Cookie{c})
			found = true
		}
	}
	if !found {
		t.Fatal("no session to replay")
	}
	old.client = &http.Client{Transport: l.client.Transport, Jar: replayJar79{jar}, Timeout: 4 * time.Second}
	return &old
}

func (l *lab79) edge(t *testing.T) string {
	t.Helper()
	addr := testedge.Addr(t)
	block := testedge.Block(t, "../../../..", "console", "# Public client SSE", "# React TimYu")
	block = strings.ReplaceAll(block, "/__ADMIN_PATH__/admin", "/admin")
	// Keep the test-only non-default loopback port for origin checks.
	block = strings.ReplaceAll(block, "$host;", "$http_host;")
	testedge.Start(t, t.TempDir(), addr, fmt.Sprintf(`upstream backend_icloud_api {server %s;keepalive 64;}
 server {listen %s;
 %s
 location / {return 404;}
 }`, strings.TrimPrefix(l.base, "http://"), addr, block))
	return "http://" + addr
}

package httpserver

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"icloud-api/internal/domain"
	"icloud-api/internal/events"
	"icloud-api/internal/relay"
	"icloud-api/internal/store"
)

func TestRelayAuthContract(t *testing.T) {
	env := newAdminAPITestEnv(t)
	if secret := os.Getenv("YUOND_RELAY_TEST_PASSWORD"); secret != "" {
		port, err := strconv.Atoi(os.Getenv("YUOND_RELAY_TEST_PORT"))
		if err != nil || port < 1024 || port > 65535 || len(secret) < 32 {
			t.Fatal("invalid synthetic PostgreSQL harness")
		}
		u := url.URL{Scheme: "postgres", Host: net.JoinHostPort("127.0.0.1", strconv.Itoa(port)), User: url.UserPassword("synthetic", secret), Path: "/yuond_console_test", RawQuery: "sslmode=disable"}
		archive, err := store.Open(u.String())
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { archive.Close() })
		env.store = archive
		env.server.store = archive
	}
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "reads.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(`PRAGMA journal_mode=WAL;
 CREATE TABLE staged_maddy_relays(address TEXT PRIMARY KEY,account_id INTEGER NOT NULL,imap_host TEXT NOT NULL,imap_port INTEGER NOT NULL,
 password_ciphertext TEXT NOT NULL,created_at INTEGER NOT NULL,version TEXT NOT NULL DEFAULT '',state TEXT NOT NULL DEFAULT 'ready');`); err != nil {
		t.Fatal(err)
	}
	cfg := relay.Config{SNI: "mail.example.test", Password: "test-secret", Port: 993}
	svc := relay.New(cfg, env.store, db, env.cipher)
	online := true
	svc.Helper = func(_ context.Context, r relay.Request) (relay.Response, error) {
		if !online {
			return relay.Response{}, errors.New("offline test-secret")
		}
		switch r.Action {
		case "list_domains":
			return relay.Response{OK: true, Domains: []string{"example.test", "extra.test"}}, nil
		case "add_domain":
			return relay.Response{OK: true, Mailbox: "inbox@" + r.Domain}, nil
		case "provision_relay_mailbox":
			return relay.Response{OK: true, Address: r.LocalPart + "@" + r.Domain, Host: cfg.SNI, Port: cfg.Port, Password: "relay-test-secret"}, nil
		default:
			t.Fatal("unexpected action")
			return relay.Response{}, nil
		}
	}
	svc.MX = func(_ context.Context, d string) ([]*net.MX, error) {
		if d != "example.test." {
			t.Fatalf("unexpected domain: %s", d)
		}
		return []*net.MX{{Host: "mail.example.test.", Pref: 10}}, nil
	}
	svc.Login = func(_ context.Context, address, password string) (uint32, error) {
		if address != "myrelay@example.test" || password != "relay-test-secret" {
			t.Fatal("unexpected login target")
		}
		return 73, nil
	}
	svc.Find = func(_ context.Context, address, password string, _ time.Time) (relay.Code, error) {
		if address != "myrelay@example.test" || password != "relay-test-secret" {
			t.Fatal("unexpected mailbox")
		}
		return relay.Code{Address: address, Found: true, Code: "123456"}, nil
	}
	env.server.SetInboxReader(nil)
	const api = "/admin/api/v1"
	env.server.relayRoutes(env.router.(*gin.Engine).Group(api), svc)
	env.createAdmin(t, "relay-admin", "synthetic-admin-password")
	challenge := env.request(t, http.MethodGet, api+"/auth/csrf", nil, "", nil, "")
	token := adminAPITestCSRFToken(t, challenge)
	login := env.request(t, http.MethodPost, api+"/auth/login", []byte(`{"username":"relay-admin","password":"synthetic-admin-password"}`), "application/json", challenge.Result().Cookies(), token)
	if login.Code != 200 {
		t.Fatalf("login %d", login.Code)
	}
	cookies := cookiesByName(login.Result().Cookies(), sessionCookie)
	if len(cookies) == 0 {
		t.Fatal("missing session cookie")
	}
	csrf := adminAPITestCSRFToken(t, login)
	const root = api + "/mail-box"
	request := func(method, suffix, body, token string, status int) map[string]any {
		t.Helper()
		w := env.request(t, method, root+suffix, []byte(body), "application/json", cookies, token)
		if w.Header().Get("Cache-Control") != "no-store" || strings.Contains(w.Body.String(), "test-secret") || strings.Contains(w.Body.String(), "v1.") || w.Code != status {
			t.Fatalf("unsafe or unexpected response %s %d (want %d)", suffix, w.Code, status)
		}
		var payload map[string]any
		if err := json.Unmarshal(w.Body.Bytes(), &payload); err != nil {
			t.Fatal(err)
		}
		return payload
	}
	if r := env.request(t, "GET", root+"/domains", nil, "", nil, ""); r.Code != 401 {
		t.Fatal("anonymous domains access")
	}
	if r := serveAdminRouterRequest(env.router, "POST", root+"/domains", nil, map[string]string{"Origin": "https://other.invalid"}, cookies...); r.Code != 403 {
		t.Fatal("cross-origin access")
	}
	request("GET", "/domains/check-mx?domain=invalid", "", "", 400)
	mx := request("GET", "/domains/check-mx?domain=example.test", "", "", 200)
	if mx["mx_status"] != "primary_ok" || mx["mx_ok"] != true {
		t.Fatal("invalid MX projection")
	}
	request("POST", "/domains", `{"domain":"example.test"}`, csrf, 503)
	// Exercise the real discovery wakeup without opening a network connection.
	discovery := make(chan struct{}, 5)
	t.Setenv("IDLE_DISCOVER_INTERVAL_S", "3600")
	idle := events.NewIdle(func(context.Context) ([]domain.Account, error) {
		discovery <- struct{}{}
		return nil, nil
	}, env.cipher.Decrypt, func(int64, time.Time) bool { return true }, nil)
	env.server.next = &nextService{}
	env.server.next.events.idle = idle
	stop := idle.Start(t.Context())
	defer stop()
	expectDiscovery := func() {
		t.Helper()
		select {
		case <-discovery:
		case <-time.After(time.Second):
			t.Fatal("no discovery wakeup")
		}
	}
	expectDiscovery()
	for _, already := range []bool{false, true} {
		r := request("POST", "/domains", `{"domain":"Example.test","name":"自建域名"}`, csrf, 200)
		expectDiscovery()
		if r["idle_triggered"] != true || r["already_existed"] != already || r["mailbox"] != "inbox@example.test" {
			t.Fatal("domain onboarding not idempotent")
		}
	}
	account, err := env.store.GetAccountByEmail(t.Context(), "custom@example.test")
	if err != nil || account.MailboxType != domain.MailboxTypeCustom || !strings.HasPrefix(account.PasswordCiphertext, "v1.") {
		t.Fatal("custom domain account not encrypted", err)
	}
	request("POST", "/accounts/"+strconv.FormatInt(account.ID, 10)+"/maddy-relay/provision", "{}", csrf, 400)
	r := request("GET", "/domains", "", "", 200)
	if r["helper_available"] != true || len(r["domains"].([]any)) != 2 {
		t.Fatal("domain merge")
	}
	online = false
	r = request("GET", "/domains", "", "", 200)
	if r["helper_available"] != false || len(r["domains"].([]any)) != 1 {
		t.Fatal("helper unavailable must preserve accounts")
	}
	request("POST", "/domains", `{"domain":"example.test"}`, csrf, 503)
	online = true
	a, err := env.store.CreateAccount(t.Context(), domain.Account{Name: "普通主号", Email: "user@icloud.test", IMAPHost: "imap.invalid", IMAPUsername: "user@icloud.test", IMAPPort: 993, Enabled: true, PasswordCiphertext: account.PasswordCiphertext})
	if err != nil {
		t.Fatal(err)
	}
	path := "/accounts/" + strconv.FormatInt(a.ID, 10) + "/maddy-relay"
	request("POST", path+"/provision", "{}", "", 403)
	request("POST", path+"/bind", "{}", "stale", 403)
	request("POST", path+"/provision", `{"domain":"example.test"}{}`, csrf, 422)
	p := request("POST", path+"/provision", `{"domain":"example.test","local_part":"myrelay"}`, csrf, 200)
	version := p["version"].(string)
	if p["address"] != "myrelay@example.test" || version == "" || p["status"] != "provisioned" {
		t.Fatal("provision contract")
	}
	code := request("GET", path+"/verification-code?address=myrelay%40example.test&version="+version, "", "", 200)
	if code["found"] != true || code["code"] != "123456" {
		t.Fatal("verification projection")
	}
	request("POST", path+"/bind", `{"version":"stale"}`, csrf, 409)
	payload := `{"address":"myrelay@example.test","version":"` + version + `"}`
	calls := 0
	env.server.SetIdleSync(func(id int64, _ time.Time) error {
		if id != a.ID {
			t.Fatal("wrong account queued")
		}
		calls++
		return nil
	})
	for range 2 {
		if request("POST", path+"/bind", payload, csrf, 200)["bound"] != true {
			t.Fatal("bind")
		}
	}
	expectDiscovery()
	if calls != 1 {
		t.Fatal("repeated bind queued duplicate sync")
	}
}

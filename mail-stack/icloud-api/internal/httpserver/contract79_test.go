package httpserver

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"icloud-api/internal/inbox"
	"icloud-api/internal/viewer"
)

// The historic contract and WAL schema were exported from 81f8040 using
// synthetic inputs. No dependency on a second service, local database or DSN.
func contract79Read(t *testing.T, path string) []byte {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func contract79Check(t *testing.T, db *sql.DB, q string, want any) {
	t.Helper()
	var got any
	if err := db.QueryRowContext(t.Context(), q).Scan(&got); err != nil {
		t.Fatal(err)
	}
	if got != want {
		t.Fatalf("query %q: got %v, want %v", q, got, want)
	}
}

func contract79JSON[T any](t *testing.T, b []byte) T {
	t.Helper()
	var out T
	if err := json.Unmarshal(b, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

type baseline79 struct {
	Anonymous []int
	Queries   []string
	Pages     []json.RawMessage
}

func historic79(t *testing.T) baseline79 {
	t.Helper()
	return contract79JSON[baseline79](t, contract79Read(t, "testdata/contract79.json"))
}

// Check actual registration too. A broad guard returning 401 for an
// unregistered endpoint must not pass the anonymous response contract.
func contract79Routes(t *testing.T, r http.Handler, api string) {
	t.Helper()
	table := contract79Read(t, "../../../../docs/console-v7-contract.md")
	routes := regexp.MustCompile(`(?m)^\| (GET|POST|DELETE|PUT|PATCH) \| (\S+) \| (\w+) \|`).FindAllStringSubmatch(string(table), -1)
	if len(routes) != 54 {
		t.Fatalf("route count %d", len(routes))
	}
	codes := historic79(t).Anonymous
	pathVars := regexp.MustCompile(`\{\w+\}`)
	routesByID := regexp.MustCompile(`/:[^/]+`)
	registered := map[string]bool{}
	router, ok := r.(*gin.Engine)
	if !ok {
		t.Fatal("cannot inspect router")
	}
	for _, entry := range router.Routes() {
		registered[entry.Method+" "+routesByID.ReplaceAllString(entry.Path, "/*")] = true
	}
	invoke := func(method, path string, want int) {
		t.Helper()
		w := httptest.NewRecorder()
		req := httptest.NewRequestWithContext(t.Context(), method, "http://offline.test"+path, nil)
		r.ServeHTTP(w, req)
		if w.Code != want {
			t.Fatalf("anonymous %s %s got %d want %d", method, path, w.Code, want)
		}
	}
	seen := map[string]bool{}
	for _, row := range routes {
		method, scope := row[1], row[3]
		path := strings.NewReplacer("A/", api+"/", "M/", api+"/mail-box/").Replace(row[2])
		for _, action := range []string{"rotate-key", "rotate-credentials"} {
			if action == "rotate-credentials" && !strings.Contains(path, "{action}") {
				continue
			}
			key := method + " " + pathVars.ReplaceAllString(strings.Replace(path, "{action}", action, 1), "*")
			if seen[key] || !registered[key] {
				t.Fatalf("missing or duplicate route: %s", key)
			}
			seen[key] = true
		}
		sample := pathVars.ReplaceAllString(strings.NewReplacer("{action}", "rotate-key", "{code}", "Abcd1234").Replace(path), "7")
		if scope == "local" {
			invoke(method, sample, 200)
			continue
		}
		if len(codes) == 0 {
			t.Fatal("missing expected anonymous status")
		}
		if scope == "token" {
			invoke(method, sample, 422)
			sample += "?token=invalid"
		}
		invoke(method, sample, codes[0])
		codes = codes[1:]
	}
	for key := range registered {
		_, path, _ := strings.Cut(key, " ")
		if (strings.HasPrefix(path, api+"/mail-box/") || strings.HasPrefix(path, "/api/v1/view") ||
			strings.HasPrefix(path, "/html") || strings.HasPrefix(path, "/json/")) && !seen[key] {
			t.Fatalf("undocumented reader route: %s", key)
		}
	}
	if len(codes) != 0 {
		t.Fatal("unused anonymous responses")
	}
	invoke("GET", "/api/v1/view?token=invalid", 401)
}

// Repeat the original WAL snapshot experiment with a live writer, followed
// by a logged-in read through the real Gin router and actual store migrations.
func TestContract79Snapshot(t *testing.T) {
	temp := t.TempDir()
	src, e := sql.Open("sqlite", filepath.Join(temp, "state.db"))
	if e != nil {
		t.Fatal(e)
	}
	defer src.Close()
	src.SetMaxOpenConns(1)
	viewer79SQL(t, src, "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;")
	viewer79SQL(t, src, string(contract79Read(t, "testdata/contract79.sql")))
	path := filepath.Join(temp, "restore.db")
	viewer79SQL(t, src, "VACUUM INTO ?", path)
	viewer79SQL(t, src, "INSERT INTO read_messages VALUES(2,7,123)")
	contract79Check(t, src, "SELECT count(*) FROM read_messages", int64(2))

	dst, e := sql.Open("sqlite", path)
	if e != nil {
		t.Fatal(e)
	}
	defer dst.Close()
	dst.SetMaxOpenConns(1)
	viewer79SQL(t, dst, "PRAGMA journal_mode=WAL")
	contract79Check(t, dst, "PRAGMA integrity_check", "ok")
	contract79Check(t, dst, "SELECT v FROM meta WHERE k='seeded'", "1")
	contract79Check(t, dst, "SELECT note FROM vault_aliases WHERE alias_id=2", "私用")
	contract79Check(t, dst, "SELECT alias_id FROM short_links WHERE code='6Xwro5SIHw'", int64(1))
	contract79Check(t, dst, `SELECT count(*) FROM staged_maddy_relays WHERE account_id=11 AND address='test@example.test'
    AND imap_host='imap.test' AND imap_port=993 AND password_ciphertext='v1.fixture' AND state='ready'
    AND created_at=1798619543 AND version='57001caacdde4c689de9ba342ee89227'`, int64(1))
	expected := map[viewer79Pair]bool{{1, 7}: true}
	if !reflect.DeepEqual(viewer79Flags(t, &lab79{state: dst}), expected) {
		t.Fatal("snapshot followed subsequent commit")
	}

	env := newAdminAPITestEnv(t)
	cookie, _, _ := env.createSession(t, "offline-admin", "synthetic-login")
	db := env.store.DB()
	viewer79SQL(t, db, `
 INSERT INTO accounts(id,name,email,imap_host,imap_port,imap_username,password_ciphertext,created_at,updated_at)
 VALUES (11,'One','a@test','mail.test',993,'a','',1,1),(12,'Two','b@test','mail.test',993,'b','',1,1);
 INSERT INTO aliases(id,account_id,address,api_key_hash,api_key_prefix,created_at,updated_at)
 VALUES(1,11,'external',X'01','a',1,1),(2,11,'personal',X'02','b',1,1),(3,12,'other',X'03','c',1,1);
 INSERT INTO archived_messages(id,account_id,uid_validity,upstream_uid,created_at,internal_date,subject,from_json,synced_at)
 VALUES(7,11,1,7,1800000000123456789,1800000000123456789,'中文 100%_!','["Sender"]',1),
 (6,11,1,6,1800000000123456788,1800000000123456789,'Message 6','["Sender"]',1);
 INSERT INTO alias_messages(alias_id,message_id,mailbox_uid,created_at)
 VALUES(1,7,7,1800000000123456789),(2,7,7,1800000000123456789),(1,6,6,1800000000123456788)`)
	reader, e := inbox.Open(db, path)
	if e != nil {
		t.Fatal(e)
	}
	defer reader.Close()
	env.server.SetInboxReader(reader)
	box := viewer.New(db, reader.StateDB(), temp)
	defer box.Close()
	t.Setenv("PUBLIC_SHORT_ORIGIN", "")
	t.Setenv("ICLOUD_API_PUBLIC_DIR", temp)
	t.Setenv(publicLegacyDir, "")
	t.Setenv("MADDY_ADMIN_SOCKET", filepath.Join(temp, "none.sock"))
	if e = os.WriteFile(filepath.Join(temp, "index.html"), []byte(`<html data-yuond-reader="ready"></html>`), 0600); e != nil {
		t.Fatal(e)
	}
	if e = env.server.SetNext(box, dst); e != nil {
		t.Fatal(e)
	}
	env.router, e = env.server.Router()
	if e != nil {
		t.Fatal(e)
	}
	contract79Routes(t, env.router, "/admin/api/v1")
	baseline := historic79(t)
	if len(baseline.Queries) != 4 || len(baseline.Pages) != 4 {
		t.Fatal("missing browser query vectors")
	}
	for i, q := range baseline.Queries {
		reply := env.request(t, "GET", "/admin/api/v1/mail-box/inbox?"+q, nil, "", []*http.Cookie{cookie}, "")
		if reply.Code != 200 || reply.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("%s: %d, cache=%s", q, reply.Code, reply.Header().Get("Cache-Control"))
		}
		got := contract79JSON[any](t, reply.Body.Bytes())
		if !reflect.DeepEqual(got, contract79JSON[any](t, baseline.Pages[i])) {
			t.Fatalf("historical page %d differs: %s", i, bytes.TrimSpace(reply.Body.Bytes()))
		}
	}
	if !reflect.DeepEqual(viewer79Flags(t, &lab79{state: dst}), expected) {
		t.Fatal("history changed read flags")
	}
}

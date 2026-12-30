package httpserver

import (
	"bufio"
	"bytes"
	"context"
	"database/sql"
	"io"
	"maps"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"icloud-api/internal/inbox"
)

const (
	contract79Addr  = "box239@example.test"
	contract79Query = "?address=" + contract79Addr
	// Frozen synthetic V7.6 values from the fixture written by the original
	// service. The shared lab uses a fixed test-only key and synthetic alias hashes.
	contract79Code  = "TE22jUhqX4"
	contract79Token = "icm_ZGx0AwAAAAAAAADv5vJW8FwsvfH7MnAWJugFq95OnEY"
)

func contract79Stream(t *testing.T, l *lab79, path, want string, trigger func()) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
	defer cancel()
	req, e := http.NewRequestWithContext(ctx, "GET", l.base+path, nil)
	labMust79(t, e)
	r, e := l.client.Do(req)
	labMust79(t, e)
	defer r.Body.Close()
	if r.StatusCode != 200 || !strings.HasPrefix(r.Header.Get("Content-Type"), "text/event-stream") || r.Header.Get("X-Accel-Buffering") != "no" {
		t.Fatalf("stream %s status %d", want, r.StatusCode)
	}
	scan := bufio.NewScanner(r.Body)
	ready := false
	for scan.Scan() {
		name, event := strings.CutPrefix(scan.Text(), "event: ")
		if !event {
			continue
		}
		if !ready {
			if name != "ready" {
				t.Fatalf("missing ready, got %s", name)
			}
			ready = true
			trigger()
		} else if name == want {
			return
		}
	}
	t.Fatalf("missing %s: %v", want, scan.Err())
}

func contract79Access(t *testing.T, l, public *lab79) {
	t.Helper()
	get := func(path string) []byte { return l.request(t, "GET", path, nil, 200) }
	if !contract79JSON[struct {
		Events bool `json:"mail_events"`
	}](t, get("/healthz")).Events {
		t.Fatal("events offline")
	}
	contract79Stream(t, l, l.mail+"/events?address=box238@example.test", "new_mail", func() {
		viewer79SQL(t, l.db, "INSERT INTO alias_messages(alias_id,message_id,mailbox_uid,created_at) VALUES(238,59992,252,1)")
	})
	viewer79SQL(t, l.db, "DELETE FROM alias_messages WHERE alias_id=238 AND message_id=59992")
	second := *l
	second.client, second.csrf = l.login(t)
	replay := second.replay(t)
	replay.request(t, "GET", l.mail+"/performance", nil, 200)
	second.request(t, "POST", l.api+"/auth/logout", nil, 204)
	for _, path := range []string{"/events", "/performance", "/performance/clock", "/domains", "/docs", "/openapi.json", "/vault", "/docs-assets/swagger-init.js"} {
		public.request(t, "GET", l.mail+path, nil, 401)
		replay.request(t, "GET", l.mail+path, nil, 401)
		if path != "/events" {
			get(l.mail + path)
		}
	}
	l.request(t, "POST", l.mail+"/performance", `{"name":"list_ms","ms":12}`, 200)
	l.request(t, "POST", l.mail+"/performance", `{"name":"not_a_metric","ms":1}`, 422)
	untrusted := *l
	untrusted.csrf = ""
	untrusted.request(t, "POST", l.mail+"/accounts/1/maddy-relay/bind", "{}", 403)
	untrusted.request(t, "DELETE", l.api+"/aliases/239", nil, 403)
	for _, tc := range []struct {
		path, header, value string
		code                int
	}{
		{l.mail + "/vault", "Sec-Fetch-Site", "cross-site", 403},
		{l.mail + "/messages/59999/read" + contract79Query, "X-Yuond-Delivery-Alias", "233", 409},
	} {
		req, e := http.NewRequestWithContext(t.Context(), "POST", l.base+tc.path, strings.NewReader(`{"alias_id":239}`))
		labMust79(t, e)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set(tc.header, tc.value)
		resp, e := l.client.Do(req)
		labMust79(t, e)
		resp.Body.Close()
		if resp.StatusCode != tc.code {
			t.Fatalf("%s: got %d, want %d", tc.header, resp.StatusCode, tc.code)
		}
	}
}

// Concurrent reads of one delivery produce one flag. The other address
// sharing its archive, as well as every other read flag, stays unchanged.
func contract79Reads(t *testing.T, l *lab79, mail string) {
	t.Helper()
	initial := viewer79Flags(t, l)
	pair := viewer79Pair{239, 59999}
	if initial[pair] {
		t.Fatal("fixture already read")
	}
	marked := maps.Clone(initial)
	marked[pair] = true
	assertFlags := func(want map[viewer79Pair]bool) {
		t.Helper()
		if !maps.Equal(want, viewer79Flags(t, l)) {
			t.Fatal("unexpected read flags")
		}
	}
	l.request(t, "POST", mail+"/read?address=box1@example.test", nil, 404)
	l.request(t, "GET", mail+contract79Query+"&preview=1", nil, 200)
	assertFlags(initial)
	contract79Stream(t, l, l.mail+"/events"+contract79Query, "mailbox_changed", func() {
		var workers sync.WaitGroup
		for range 12 {
			workers.Go(func() {
				for range 2 {
					r, e := l.client.Get(l.base + mail + contract79Query)
					if e != nil {
						t.Error(e)
						return
					}
					_, e = io.Copy(io.Discard, r.Body)
					r.Body.Close()
					if r.StatusCode != 200 || e != nil {
						t.Errorf("concurrent read: %d %v", r.StatusCode, e)
					}
				}
			})
		}
		workers.Wait()
	})
	assertFlags(marked)
	l.request(t, "POST", mail+"/unread"+contract79Query, nil, 204)
	assertFlags(initial)
	l.request(t, "GET", mail+"/html"+contract79Query, nil, 200)
	assertFlags(marked)
	l.request(t, "POST", mail+"/unread"+contract79Query, nil, 204)
	assertFlags(initial)
	l.request(t, "POST", l.mail+"/mark-all-read?address=box232@example.test", nil, 200)
	for mid := 232; mid <= 60000; mid += 240 {
		initial[viewer79Pair{232, mid}] = true
	}
	assertFlags(initial)
}

func contract79Public(t *testing.T, l, public *lab79) {
	t.Helper()
	m := l.mail
	link := contract79JSON[map[string]string](t, l.request(t, "GET", m+"/view-link"+contract79Query, nil, 200))
	short := link["short_view_path"]
	raw := "?token=" + contract79Token
	if link["short_code"] != contract79Code || short != "/html/"+contract79Code || link["view_path"] != "/api/v1/view"+raw || link["short_otp_path"] != "/json/"+contract79Code {
		t.Fatal("historic credentials changed")
	}
	before := viewer79Flags(t, l)
	for _, path := range []string{"/", "/html", short, link["view_path"]} {
		if !bytes.Contains(public.request(t, "GET", path, nil, 200), []byte("data-yuond-reader")) {
			t.Fatal("missing public reader marker")
		}
	}
	for base, params := range map[string]string{short: "", "/api/v1/view": raw} {
		for _, path := range []string{"/messages", "/messages/59999", "/messages/59999/html"} {
			public.request(t, "GET", base+path+params, nil, 200)
		}
		public.request(t, "GET", base+"/messages/59998"+params, nil, 404)
	}
	if !maps.Equal(before, viewer79Flags(t, l)) {
		t.Fatal("public view updated admin read flags")
	}
	viewer79SQL(t, l.db, "UPDATE aliases SET credential_mode='v2' WHERE id=239")
	code := contract79JSON[struct{ Code string }](t, public.request(t, "GET", link["short_otp_path"], nil, 200))
	if code.Code != "582174" {
		t.Fatal("wrong synthetic OTP")
	}
	viewer79SQL(t, l.db, "UPDATE aliases SET credential_mode='legacy' WHERE id=239")
	type vaultResponse struct{ Item map[string]any }
	var item map[string]any
	contract79Stream(t, public, short+"/events", "revoked", func() {
		item = contract79JSON[vaultResponse](t, l.request(t, "POST", m+"/vault", `{"alias_id":239,"note":"私人"}`, 200)).Item
	})
	for _, path := range []string{short + "/messages", link["json_path"], link["short_otp_path"]} {
		public.request(t, "GET", path, nil, 401)
	}
	l.request(t, "GET", m+"/view-link"+contract79Query, nil, 409)
	again := contract79JSON[vaultResponse](t, l.request(t, "POST", m+"/vault", map[string]string{"address": contract79Addr}, 200))
	if item["note"] != "私人" || !reflect.DeepEqual(again.Item, item) {
		t.Fatal("vault insertion by address not idempotent")
	}
	patch := contract79JSON[vaultResponse](t, l.request(t, "PATCH", m+"/vault/239", map[string]string{"note": strings.Repeat("测", 240)}, 200))
	if patch.Item["note"] != strings.Repeat("测", 200) {
		t.Fatal("note truncation changed")
	}
	contract79Vault(t, l)
	l.request(t, "DELETE", m+"/vault/239", nil, 200)
	public.request(t, "GET", short+"/messages", nil, 200)
	l.request(t, "POST", l.api+"/aliases/239/rotate-key", nil, 200)
	public.request(t, "GET", short+"/messages", nil, 401)
	public.request(t, "GET", link["json_path"], nil, 401)
	next := contract79JSON[map[string]string](t, l.request(t, "GET", m+"/view-link"+contract79Query, nil, 200))
	if next["short_code"] == "" || next["short_code"] == contract79Code {
		t.Fatal("rotation reused stale code")
	}
}

func contract79Vault(t *testing.T, l *lab79) {
	t.Helper()
	get := func(path string) []byte { return l.request(t, "GET", l.api+path, nil, 200) }
	vault := contract79JSON[struct {
		Total   int `json:"total_vault_count"`
		Account int `json:"account_vault_count"`
		Items   []struct{ Total int }
	}](t, get("/mail-box/vault?account_id=5&query=box239"))
	if vault.Total != 49 || vault.Account != 9 || len(vault.Items) != 1 || vault.Items[0].Total != 250 {
		t.Fatal("vault counts differ")
	}
	type page struct {
		Data struct {
			Counts     map[string]int
			Items      []struct{ ID int }
			Pagination struct{ Total int }
		}
	}
	p := contract79JSON[page](t, get("/aliases?filter=all&limit=500")).Data
	if p.Counts["all"] != 191 || len(p.Items) != 191 || p.Counts["custom"] != 32 {
		t.Fatalf("external counts: %+v", p.Counts)
	}
	for _, row := range p.Items {
		if row.ID == 239 {
			t.Fatal("private alias exposed")
		}
	}
	for _, mode := range []string{"unread", "custom", "icloud"} {
		other := contract79JSON[page](t, get("/aliases?filter="+mode+"&offset=2&limit=7")).Data
		if other.Pagination.Total != p.Counts[mode] || len(other.Items) != 7 {
			t.Fatalf("filtered pagination %s", mode)
		}
	}
	account := contract79JSON[struct {
		Data struct {
			Vault   int `json:"account_vault_count"`
			Aliases []struct{}
			Account struct {
				Count int `json:"alias_count"`
			}
		}
	}](t, get("/accounts/5")).Data
	if account.Vault != 9 || len(account.Aliases) != 31 || account.Account.Count != 31 {
		t.Fatal("account detail counts")
	}
	links := contract79JSON[struct {
		Items   map[string]any
		Skipped []string `json:"skipped_vault_addresses"`
	}](t, l.request(t, "POST", l.mail+"/short-links/batch", map[string][]string{"addresses": {contract79Addr, "box238@example.test", contract79Addr}}, 200))
	if len(links.Items) != 1 || links.Items["box238@example.test"] == nil || !slices.Equal(links.Skipped, []string{contract79Addr}) {
		t.Fatal("batch vault exposure")
	}
	for _, tc := range [][2]string{{"DELETE", "/accounts/5"}, {"DELETE", "/aliases/239"}, {"PATCH", "/aliases/239"}, {"POST", "/aliases/239/rotate-key"}, {"POST", "/aliases/239/rotate-credentials"}} {
		result := l.request(t, tc[0], l.api+tc[1], nil, 409)
		if !bytes.Contains(result, []byte("VAULT_PROTECTED")) {
			t.Fatalf("unguarded %s %s", tc[0], tc[1])
		}
	}
}

func contract79Deletion(t *testing.T, l *lab79, mail string) {
	t.Helper()
	m := l.mail
	l.request(t, "POST", m+"/vault", `{"alias_id":1}`, 200)
	batch := contract79JSON[struct {
		Deleted []int `json:"deleted_ids"`
		Skipped []int
		OK      bool
	}](t, l.request(t, "POST", m+"/vault/batch-delete", `{"alias_ids":[1,1,7]}`, 200))
	if !batch.OK || !slices.Equal(batch.Deleted, []int{1}) || !slices.Equal(batch.Skipped, []int{7}) {
		t.Fatal("incorrect batch deletion")
	}
	contract79Check(t, l.db, "SELECT id FROM aliases WHERE id=7 AND NOT EXISTS (SELECT 1 FROM aliases WHERE id=1)", int64(7))
	l.request(t, "DELETE", m+"/vault/7/alias", nil, 404)
	l.request(t, "POST", m+"/vault", `{"alias_id":7}`, 200)
	l.request(t, "DELETE", m+"/vault/7/alias", nil, 200)
	shared := filepath.Join(l.archive, "alt.eml")
	l.request(t, "DELETE", mail+contract79Query, nil, 200)
	if _, e := os.Stat(shared); e != nil {
		t.Fatal("shared MIME removed early")
	}
	l.request(t, "GET", mail+contract79Query, nil, 404)
	other := "?address=box233@example.test"
	l.request(t, "GET", mail+other+"&preview=1", nil, 200)
	l.request(t, "DELETE", mail+other, nil, 200)
	if _, e := os.Stat(shared); !os.IsNotExist(e) {
		t.Fatal("unreferenced MIME remains")
	}
	target := m + "/messages?address=box238@example.test&max_message_id="
	for _, bad := range []string{"bad%", "55;1", "10&max_message_id=55", "15&address=box239@example.test"} {
		l.request(t, "DELETE", target+bad, nil, 400)
	}
	contract79Check(t, l.db, "SELECT count(*) FROM alias_messages WHERE alias_id=238", int64(250))
	removed := contract79JSON[struct{ Deleted int }](t, l.request(t, "DELETE", target+"59997", nil, 200))
	if removed.Deleted != 249 {
		t.Fatal("clear crossed upper bound")
	}
	if _, e := os.Stat(filepath.Join(l.archive, "basic.eml")); e != nil {
		t.Fatal("other MIME removed")
	}
	l.request(t, "GET", m+"/messages/59998?address=box238@example.test&preview=1", nil, 200)
	l.request(t, "DELETE", target+"0", nil, 422)
}

// Import into the frozen schema, checking constraints in addition to counts.
// This checks data portability without running the retired service.
func contract79Handover(t *testing.T, l *lab79, legacy *sql.DB) {
	t.Helper()
	l.close()
	owner, e := inbox.OpenOwner(l.statePath)
	labMust79(t, e)
	defer owner.Close()
	source := url.URL{Scheme: "file", Path: l.statePath, RawQuery: "mode=ro"}
	viewer79SQL(t, legacy, "ATTACH DATABASE ? AS upgraded", source.String())
	for _, table := range []string{"meta", "short_links", "vault_aliases", "read_messages", "staged_maddy_relays"} {
		viewer79SQL(t, legacy, "DELETE FROM main."+table+"; INSERT INTO main."+table+" SELECT * FROM upgraded."+table)
		contract79Check(t, legacy, "SELECT count(*) FROM (SELECT * FROM upgraded."+table+" EXCEPT SELECT * FROM main."+table+")", int64(0))
		contract79Check(t, legacy, "SELECT count(*) FROM (SELECT * FROM main."+table+" EXCEPT SELECT * FROM upgraded."+table+")", int64(0))
	}
	viewer79SQL(t, legacy, "DETACH DATABASE upgraded")
	contract79Check(t, legacy, "PRAGMA integrity_check", "ok")
	contract79Check(t, legacy, "SELECT v FROM meta WHERE k='seeded'", "1")
	contract79Check(t, legacy, "SELECT count(*) FROM short_links WHERE code='TE22jUhqX4'", int64(0))
	contract79Check(t, legacy, "SELECT alias_id FROM vault_aliases WHERE alias_id=5 AND NOT EXISTS (SELECT 1 FROM vault_aliases WHERE alias_id=239)", int64(5))
	contract79Check(t, legacy, "SELECT count(*) FROM read_messages WHERE alias_id=232", int64(250))
}

func TestContract79Owner(t *testing.T) {
	l := newLab79(t, 60000)
	viewer79Fixtures(t, l, 60000, 0)
	viewer79SQL(t, l.db, `UPDATE aliases SET api_key_hash=sha256(int8send(id));
 INSERT INTO account_mailbox_settings VALUES(1,'custom','example.test',1,1)`)
	legacy, e := sql.Open("sqlite", ":memory:")
	labMust79(t, e)
	defer legacy.Close()
	legacy.SetMaxOpenConns(1)
	viewer79SQL(t, legacy, string(contract79Read(t, "testdata/contract79.sql")))
	var code, hash string
	var created int64
	labMust79(t, legacy.QueryRow("SELECT code,api_key_hash_hex,created_at FROM short_links WHERE alias_id=239").Scan(&code, &hash, &created))
	viewer79SQL(t, l.state, "INSERT INTO short_links VALUES(?,239,?,?)", code, hash, created)
	if second, e := inbox.OpenOwner(l.statePath); e == nil {
		second.Close()
		t.Fatal("two simultaneous writers")
	}
	public := *l
	public.client = &http.Client{Transport: l.client.Transport, Timeout: 5 * time.Second, CheckRedirect: l.client.CheckRedirect}
	contract79Routes(t, l.handler, l.api)
	mail := l.mail + "/messages/59999"
	contract79Access(t, l, &public)
	contract79Reads(t, l, mail)
	contract79Public(t, l, &public)
	contract79Deletion(t, l, mail)
	contract79Handover(t, l, legacy)
}

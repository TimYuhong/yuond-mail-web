package httpserver

import (
	"encoding/base64"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"icloud-api/internal/inbox"
)

// The old harness measured the hop to Go's session endpoint. The Go reader
// verifies credentials in process. Exercise that same bounded lookup alone
// at the requested width so it can be separated from end-to-end timings.
func perf79Auth(t *testing.T, l *lab79, clients []*http.Client, width int) {
	requests := make([]*http.Request, width)
	for i := range requests {
		req, e := http.NewRequestWithContext(t.Context(), "GET", l.base+l.mail+"/inbox", nil)
		labMust79(t, e)
		for _, cookie := range clients[i%len(clients)].Jar.Cookies(req.URL) {
			req.AddCookie(cookie)
		}
		requests[i] = req
	}
	times := make([]float64, 12*width)
	for wave := range 12 {
		start := make(chan struct{})
		var wg sync.WaitGroup
		for i, req := range requests {
			wg.Go(func() {
				c := &gin.Context{Request: req}
				<-start
				now := time.Now()
				session, e := l.srv.verifyInbox(c)
				times[wave*width+i] = float64(time.Since(now)) / 1e6
				if e != nil || session.Username != l.username {
					t.Error("standalone auth failed")
				}
			})
		}
		close(start)
		wg.Wait()
	}
	t.Logf("session_lookups=%d p50/95/99_ms=%v", len(times), perf79Percentiles(times))
}

func perf79Diagnostics(t *testing.T, l *lab79) {
	for _, q := range []inbox.Query{{}, {State: "read"}, {State: "read", Scope: "vault"}, {Scope: "vault"}, {State: "read", AccountID: 3}} {
		var times []float64
		var first inbox.Page
		for i := range 12 {
			begin := time.Now()
			page, e := l.srv.inbox.source.Page(t.Context(), q)
			times = append(times, float64(time.Since(begin))/1e6)
			labMust79(t, e)
			if len(page.Items) == 0 {
				t.Fatal("expected non-empty diagnostic page")
			}
			if i == 0 {
				first = page
			} else if !reflect.DeepEqual(first, page) {
				t.Fatal("unstable snapshot")
			}
		}
		t.Logf("query=%+v rows=%d p50/95/99_ms=%v", q, len(first.Items), perf79Percentiles(times))
	}
}

// Compare the optimized head and sparse fallback to an unbounded ordered SQL
// join. Check both the exposed rows and the extra row signalled by next_cursor.
func perf79Vault(t *testing.T, l *lab79) {
	for _, c := range []struct {
		one   int
		limit int
	}{{0, 30}, {0, 100}, {5, 30}, {9999, 30}} {
		if c.one != 0 {
			viewer79SQL(t, l.state, "DELETE FROM vault_aliases;")
			viewer79SQL(t, l.state, "INSERT INTO vault_aliases VALUES(?,?,?, '',1)", c.one, fmt.Sprintf("box%d@example.test", c.one), 1+(c.one-1)%6)
		}
		page, e := l.srv.inbox.source.Page(t.Context(), inbox.Query{Scope: "vault", Limit: c.limit})
		labMust79(t, e)
		rows, e := l.db.QueryContext(t.Context(), `SELECT m.id,a.id,a.account_id,a.address,
   m.subject,m.created_at::text,m.created_at/1000000,m.internal_date,
   m.from_json::json->0->>'name', m.from_json::json->0->>'email'
   FROM archived_messages m
   JOIN alias_messages am ON am.message_id=m.id JOIN aliases a ON a.id=am.alias_id AND a.account_id=m.account_id
   JOIN accounts ac ON ac.id=a.account_id WHERE a.enabled AND ac.enabled AND
   CASE WHEN $1::bigint=0 THEN a.id%5=0 ELSE a.id=$1 END
   ORDER BY m.created_at DESC,m.id DESC,a.id DESC LIMIT $2`, c.one, c.limit+1)
		labMust79(t, e)
		n := 0
		for rows.Next() {
			var want inbox.Item
			var received int64
			var name, email string
			labMust79(t, rows.Scan(&want.ID, &want.AliasID, &want.AccountID, &want.Address, &want.Subject, &want.ArchivedNS, &want.ArchivedMS, &received, &name, &email))
			want.From = name + " <" + email + ">"
			want.ReceivedAt = time.Unix(0, received).UTC().Format("2006-01-02T15:04:05.000-07:00")
			want.IsVaulted = true
			want.Unread = want.ID < 17 || (want.ID-17)%397 != 0
			if n < c.limit && (len(page.Items) <= n || page.Items[n] != want) {
				t.Fatalf("vault %v delivery mismatch at %d", c, n)
			}
			n++
		}
		labMust79(t, rows.Err())
		labMust79(t, rows.Close())
		if len(page.Items) != min(c.limit, n) || (page.NextCursor != nil) != (n > c.limit) {
			t.Fatal("wrong vault lookahead")
		}
	}
}

// Independent cursor generation from raw row tuples, including timestamp ties.
func perf79Distinct(t *testing.T, l *lab79) ([]string, [][]byte) {
	rows, e := l.db.QueryContext(t.Context(), `SELECT m.created_at,m.id,am.alias_id FROM archived_messages m
 JOIN alias_messages am ON m.id=am.message_id ORDER BY m.created_at DESC,m.id DESC,am.alias_id DESC LIMIT 128`)
	labMust79(t, e)
	var cases []string
	seen := map[string]bool{}
	for rows.Next() {
		var ns, mid, aid int64
		labMust79(t, rows.Scan(&ns, &mid, &aid))
		key := fmt.Sprintf("%d:%d:%d", ns, mid, aid)
		if seen[key] {
			t.Fatal("duplicate distinct cursor")
		}
		seen[key] = true
		cases = append(cases, "cursor=n"+url.QueryEscape(base64.URLEncoding.EncodeToString([]byte(key))))
	}
	labMust79(t, rows.Err())
	labMust79(t, rows.Close())
	if len(cases) != 128 {
		t.Fatal("incomplete distinct control")
	}
	return perf79Cases(t, l, cases, "e71c31b1c999eb8ff2e4f6d5fed8ec6964a53345dca789e9e6485f92684a9c4c")
}

func perf79PGReference(t *testing.T, l *lab79) ([]string, [][]byte) {
	next, head, second := perf79Cursors(t, l)
	paths, bodies := perf79Cases(t, l, []string{"", next, "scope=external", "scope=vault", "state=unread", "state=read", "account_id=3&state=read", "scope=vault&state=read"}, "d6f797daec02ea5b948a455dbfbab98af998133fe09e595d408948ef8bf3f873")
	var group [][]byte
	fetch := func(q string, status int) {
		group = append(group, perf79List(t, l.client, l.base, perf79Path(l, q), nil, status))
	}
	for _, q := range []string{"cursor=" + head, "after=" + head, "after=" + second + "&limit=100", "limit=1", "account_id=777", "account_id=6&state=unread&scope=external&q=" + url.QueryEscape(" 通知 59 "), "scope=vault&account_id=3&state=read&q=" + url.QueryEscape("STUDIO <team@example.test>"), "limit=12&q=box240%40", "q=%25_%21"} {
		fetch(q, 200)
	}
	perf79Frozen(t, group, "cd0e7d3d6fa027373f6f702ddd116f010ea551642f7e255bce924501a1843dad")
	group = nil
	for _, q := range []string{"cursor=", "cursor=invalid", "after=" + strings.TrimPrefix(next, "cursor="), "q=%00"} {
		fetch(q, 400)
	}
	for _, q := range []string{"scope=any", "limit=0", "limit=101", "account_id=-2", "account_id=9223372036854775808", "cursor=" + strings.Repeat("i", 129), "q=" + url.QueryEscape(strings.Repeat("邮", 201)), "limit=not-an-int&state=none"} {
		fetch(q, 422)
	}
	perf79Frozen(t, group, "f4fa122919ea07bc0a40158496430d0e64fc615f8fbf5876080d342055c158ec")
	old := *l
	old.client, old.csrf = l.login(t)
	stale := perf79Cookie(t, old.client, l.base+paths[0])
	old.request(t, "POST", old.api+"/auth/logout", nil, 204)
	anonymous := *l.client
	anonymous.Jar = nil
	group = nil
	for _, cookie := range []string{"", stale} {
		group = append(group, perf79List(t, &anonymous, l.base, paths[0], http.Header{"Cookie": {cookie}}, 401))
	}
	for _, bad := range []http.Header{{"Origin": {"https://other.invalid"}}, {"Sec-Fetch-Site": {"cross-site"}}} {
		group = append(group, perf79List(t, l.client, l.base, paths[0], bad, 403))
	}
	perf79Frozen(t, group, "7980d41a5a05ebd68c6a93412e85c2e010d985c925401ca56120c971530c5114")
	return paths, bodies
}

func perf79SecondRecipient(t *testing.T, l *lab79) {
	viewer79SQL(t, l.db, `INSERT INTO alias_messages(alias_id,message_id,mailbox_uid,created_at)
 SELECT 234,id,251,created_at FROM archived_messages WHERE id=60000;
 UPDATE aliases SET mailbox_uid_next=252 WHERE id=234`)
	viewer79SQL(t, l.state, "INSERT INTO read_messages VALUES(234,60000,1)")
}
func perf79Mutate(t *testing.T, l *lab79) {
	perf79SecondRecipient(t, l)
	read := func(q string, status int) []byte {
		return perf79List(t, l.client, l.base, perf79Path(l, q), nil, status)
	}
	first := read("limit=1", 200)
	a := perf79Page(t, first)
	if a.NextCursor == nil {
		t.Fatal("missing next cursor")
	}
	second := read("limit=1&cursor="+url.QueryEscape(*a.NextCursor), 200)
	b := perf79Page(t, second)
	if b.FirstCursor == nil || a.Items[0].ID != 60000 || a.Items[0].AliasID != 240 || !a.Items[0].Unread || b.Items[0].ID != 60000 || b.Items[0].AliasID != 234 || b.Items[0].Unread {
		t.Fatal("delivery flags or order changed")
	}
	after := read("after="+url.QueryEscape(*b.FirstCursor), 200)
	if !slices.Equal(perf79Page(t, after).Items, a.Items) {
		t.Fatal("missing recipient at page boundary")
	}
	viewer79SQL(t, l.state, "INSERT INTO vault_aliases VALUES(234,'moved@example.test',6,'',1)")
	conflict := read("", 409)
	viewer79SQL(t, l.state, "DELETE FROM vault_aliases WHERE alias_id=234")
	perf79Frozen(t, [][]byte{first, second, after, conflict}, "ff84818977e805b855f09484cf8b8ec46ba96db9be819129a9e1ca45925c3ef5")
}

func TestPerf79Postgres(t *testing.T) {
	l := newLab79(t, 60000)
	l.srv.inbox.source = &perf79Probe{inboxSource: l.srv.inbox.source}
	perf79Diagnostics(t, l)
	width := perf79Int(t, "YUOND_WIDTH", 128, 1, 128)
	bursts := perf79Int(t, "YUOND_BURSTS", 8, 0, 1000)
	sessions := perf79Int(t, "YUOND_SESSIONS", 4, 1, 8)
	clients := []*http.Client{l.client}
	for len(clients) < sessions {
		c, _ := l.login(t)
		clients = append(clients, c)
	}
	contract79Check(t, l.db, "SELECT count(*) FROM admin_sessions", int64(sessions))
	if os.Getenv("YUOND_DIAGNOSTICS") == "true" {
		perf79Auth(t, l, clients, width)
	}
	if os.Getenv("YUOND_NGINX") == "true" {
		l.base = l.edge(t)
	}
	paths, expected := perf79PGReference(t, l)
	distinct, control := perf79Distinct(t, l)
	t.Log("161 canonical response checks before load")
	workload := os.Getenv("YUOND_WORKLOAD")
	if workload != "" && workload != "mixed" && workload != "identical" && workload != "distinct" {
		t.Fatal("invalid YUOND_WORKLOAD")
	}
	drivers := []string{"go", "node", "node", "go"}
	switch driver := os.Getenv("YUOND_DRIVER"); driver {
	case "go", "node":
		drivers = []string{driver}
	case "":
	default:
		t.Fatal("invalid YUOND_DRIVER")
	}
	for _, c := range []struct {
		name  string
		paths []string
		data  [][]byte
	}{
		{"mixed", paths, expected}, {"identical", paths[:1], expected[:1]}, {"distinct", distinct[:width], control[:width]},
	} {
		if bursts == 0 || workload != "" && workload != c.name {
			continue
		}
		totals := make(map[string]*perf79Run)
		for _, driver := range drivers {
			var r perf79Run
			if driver == "node" {
				r = perf79Waves(t, l, l.base, clients, c.paths, c.data, nil, false, width, bursts)
			} else {
				r = perf79GoWaves(t, l, clients, c.paths, c.data, width, bursts, false)
			}
			if c.name == "distinct" && r.Pages != int64(width*(bursts+1)) {
				t.Fatal("distinct pages were coalesced")
			}
			if totals[driver] == nil {
				totals[driver] = new(perf79Run)
			}
			total := totals[driver]
			total.Times = append(total.Times, r.Times...)
			total.ElapsedMS += r.ElapsedMS
		}
		for driver, total := range totals {
			total.log(t, c.name+"/"+driver)
		}
	}
	perf79Mutate(t, l)
	t.Log("165 canonical response checks including live mutations")
	perf79Vault(t, l)
}

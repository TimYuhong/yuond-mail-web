package httpserver

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"icloud-api/internal/inbox"
	"modernc.org/sqlite"
)

// Observe actual archive requests and their bound LIMIT without production hooks.
type perf79Connector struct {
	d               driver.Driver
	queries, limits atomic.Int64
}
type perf79Conn struct {
	driver.Conn
	stats *perf79Connector
}

func (c *perf79Connector) Driver() driver.Driver { return c.d }
func (c *perf79Connector) Connect(context.Context) (driver.Conn, error) {
	conn, e := c.d.Open(":memory:")
	if e != nil {
		return nil, e
	}
	return &perf79Conn{conn, c}, nil
}
func (c *perf79Conn) QueryContext(ctx context.Context, q string, args []driver.NamedValue) (driver.Rows, error) {
	if len(args) > 0 {
		c.stats.queries.Add(1)
		if limit, ok := args[len(args)-1].Value.(int64); ok {
			c.stats.limits.Add(limit)
		}
	}
	return c.Conn.(driver.QueryerContext).QueryContext(ctx, q, args)
}

func perf79Memory(t *testing.T) (*lab79, *perf79Connector) {
	t.Helper()
	env := newAdminAPITestEnv(t)
	counter := &perf79Connector{d: &sqlite.Driver{}}
	archive := sql.OpenDB(counter)
	t.Cleanup(func() { archive.Close() })
	archive.SetMaxOpenConns(1)
	viewer79SQL(t, archive, `CREATE TABLE accounts(id INTEGER PRIMARY KEY,enabled INTEGER);
 CREATE TABLE aliases(id INTEGER PRIMARY KEY,account_id INTEGER,address TEXT,enabled INTEGER);
 CREATE TABLE archived_messages(id INTEGER PRIMARY KEY,account_id INTEGER,created_at INTEGER,internal_date INTEGER,subject TEXT,from_json TEXT);
 CREATE TABLE alias_messages(alias_id INTEGER,message_id INTEGER,PRIMARY KEY(alias_id,message_id));`)
	path := filepath.Join(t.TempDir(), "state.db")
	labMust79(t, inbox.PrepareEmpty(t.Context(), archive, path))
	owner, e := inbox.OpenOwner(path)
	labMust79(t, e)
	t.Cleanup(func() { owner.Close() })
	viewer79SQL(t, archive, `INSERT INTO accounts VALUES (11,1),(12,1);
 INSERT INTO aliases VALUES (1,11,'external',1),(2,11,'personal',1),(3,12,'other',1);
 WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<12000)
 INSERT INTO archived_messages SELECT i,11,1800000000123456789+i,1800000000123456789,'Message '||i,'[{"name":"通知","email":"team@example.test"}]' FROM ids;
 INSERT INTO alias_messages SELECT 1+(id%5=0),id FROM archived_messages;
 CREATE INDEX archive_idx ON archived_messages(created_at DESC,id DESC);
 CREATE INDEX recipient_idx ON alias_messages(message_id,alias_id DESC);`)
	viewer79SQL(t, owner.DB, `INSERT INTO vault_aliases VALUES(2,'personal',11,'private',1);
 WITH RECURSIVE ids(i) AS (VALUES(2) UNION ALL SELECT i+2 FROM ids WHERE i<12000)
 INSERT INTO read_messages SELECT 1,i,1 FROM ids WHERE i%5!=0;`)
	reader, e := inbox.Open(archive, path)
	labMust79(t, e)
	t.Cleanup(func() { reader.Close() })
	l := &lab79{srv: env.server, mail: "/admin/api/v1/mail-box", pages: new(atomic.Int64), checks: new(atomic.Int64)}
	cookie, _, _ := env.createSession(t, "memory", "synthetic-password")
	l.srv.SetInboxReader(&perf79Probe{inboxSource: reader})
	l.srv.inbox.afterAuth = func() { l.checks.Add(1) }
	l.srv.inbox.onRead = func() { l.pages.Add(1) }
	l.handler, e = l.srv.Router()
	labMust79(t, e)
	srv := httptest.NewServer(l.handler)
	t.Cleanup(srv.Close)
	l.base = srv.URL
	jar, e := cookiejar.New(nil)
	labMust79(t, e)
	u, e := url.Parse(srv.URL)
	labMust79(t, e)
	jar.SetCookies(u, []*http.Cookie{cookie})
	l.client = &http.Client{Jar: jar, Transport: &http.Transport{}, Timeout: 10 * time.Second}
	t.Cleanup(l.client.CloseIdleConnections)
	return l, counter
}

func perf79Cases(t *testing.T, l *lab79, cases []string, want string) ([]string, [][]byte) {
	t.Helper()
	var paths []string
	var expected [][]byte
	for _, q := range cases {
		path := perf79Path(l, q)
		body := perf79List(t, l.client, l.base, path, nil, 200)
		perf79Page(t, body)
		paths = append(paths, path)
		expected = append(expected, body)
	}
	perf79Frozen(t, expected, want)
	return paths, expected
}

func TestPerf79Memory(t *testing.T) {
	if os.Getenv("YUOND_LAB") != "true" {
		t.Skip("set YUOND_LAB=true to run burst tests")
	}
	l, counter := perf79Memory(t)
	next, _, _ := perf79Cursors(t, l)
	mixed, expected := perf79Cases(t, l, []string{"", next, "scope=external", "scope=vault", "state=read", "state=unread", "account_id=11", "account_id=11&scope=external&state=unread"}, "4e9421e6d4cf8c8638173596dcf3d1d892aba0ce5df012ee88f1d928f1ea6748")
	same, control := perf79Cases(t, l, []string{"", "limit=100"}, "f3ccbbbe925f2fd897625c1ee4afb970e4f144c50ac6cd9f150a2b436dbb9dbe")
	width := perf79Int(t, "YUOND_WIDTH", 128, 1, 128)
	bursts := perf79Int(t, "YUOND_BURSTS", 8, 1, 1000)
	for _, tc := range []struct {
		name   string
		paths  []string
		bodies [][]byte
	}{
		{"mixed30", mixed, expected}, {"same30", same[:1], control[:1]}, {"same100", same[1:], control[1:]},
	} {
		for _, mode := range []string{"direct", "loopback"} {
			counter.queries.Store(0)
			counter.limits.Store(0)
			run := perf79GoWaves(t, l, []*http.Client{l.client}, tc.paths, tc.bodies, width, bursts, mode == "direct")
			if counter.queries.Load() < run.Pages || counter.limits.Load() < counter.queries.Load() {
				t.Fatal("missing archive metrics")
			}
			run.log(t, mode+"/"+tc.name)
			t.Logf("archive_sql=%d limit_sum=%d encoded_batches=%d (including warmup)", counter.queries.Load(), counter.limits.Load(), run.Pages)
		}
	}
}

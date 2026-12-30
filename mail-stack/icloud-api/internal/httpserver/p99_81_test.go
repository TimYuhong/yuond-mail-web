package httpserver

import (
	"net/http"
	"os"
	"testing"
	"time"

	"icloud-api/internal/inbox"
)

func TestReadBurst81(t *testing.T) {
	compare := os.Getenv("YUOND_P99_AB") == "true"
	n := 240
	if compare {
		n = 60000
	}
	l := newLab79(t, n)
	b := l.srv.inbox

	// A 4-wide auth wave and a 4-wide archive wave may overlap. Exercising
	// both then releasing them must not evict connections between bursts.
	before := l.db.Stats()
	func() {
		for range cap(b.auth) + cap(b.reads) {
			c, e := l.db.Conn(t.Context())
			labMust79(t, e)
			defer c.Close()
		}
	}()
	after := l.db.Stats()
	if after.MaxIdleClosed != before.MaxIdleClosed || after.MaxOpenConnections != 16 {
		t.Fatalf("idle evictions=%d open limit=%d", after.MaxIdleClosed-before.MaxIdleClosed, after.MaxOpenConnections)
	}

	if compare {
		compareIdle81(t, l)
	}
	// Cross the 32-row allocation boundary and vary consecutive senders.
	// The second request must see the updated JSON and never reuse prior text.
	viewer79SQL(t, l.db, `UPDATE archived_messages SET from_json='["旧称"]' WHERE id>(SELECT max(id)-100 FROM archived_messages);
 UPDATE archived_messages SET from_json='[]' WHERE id=(SELECT max(id) FROM archived_messages);
 UPDATE archived_messages SET from_json='[{"name":"发件人","email":"x@example.test"}]' WHERE id=(SELECT max(id)-32 FROM archived_messages)`)
	for _, name := range []string{"旧称", "新称"} {
		if name == "新称" {
			viewer79SQL(t, l.db, `UPDATE archived_messages SET from_json='["新称"]' WHERE from_json='["旧称"]'`)
		}
		p, e := b.source.Page(t.Context(), inbox.Query{Limit: 100})
		labMust79(t, e)
		if len(p.Items) != 100 || p.NextCursor == nil {
			t.Fatal("page truncated")
		}
		for i, row := range p.Items {
			want := name
			switch i {
			case 0:
				want = "-"
			case 32:
				want = "发件人 <x@example.test>"
			}
			if row.From != want || row.ID != int64(n-i) {
				t.Fatalf("unexpected delivery at %d", i)
			}
		}
	}
}

// Optional ABBA diagnostic. No wall-clock assertion on a shared host.
// Both profiles use the same 128 workers, authenticated clients, DB,
// cursors, reference bodies and per-wave integrity checks.
func compareIdle81(t *testing.T, l *lab79) {
	t.Helper()
	clients := []*http.Client{l.client}
	for len(clients) < 4 {
		c, _ := l.login(t)
		clients = append(clients, c)
	}
	l.base = l.edge(t)
	paths, expected := perf79PGReference(t, l)
	distinct, control := perf79Distinct(t, l)
	defer l.db.SetMaxIdleConns(8)
	for _, x := range []int{4, 8, 8, 4} {
		l.db.SetMaxIdleConns(x)
		for _, dn := range []bool{false, true} {
			p, b := paths, expected
			if dn {
				p, b = distinct, control
			}
			base := l.db.Stats()
			start := time.Now()
			r := perf79GoWaves(t, l, clients, p, b, 128, 24, false)
			end := l.db.Stats()
			t.Logf("pool=%d distinct=%t ms=%d maxidleclosed=%d waits=%d open=%d page_reads=%d p50/95/99_ms=%v", x, dn, time.Since(start).Milliseconds(), end.MaxIdleClosed-base.MaxIdleClosed, end.WaitCount-base.WaitCount, end.OpenConnections, r.Pages, perf79Percentiles(r.Times))
		}
	}
}

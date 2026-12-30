package httpserver

import (
	"context"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/stdlib"
	"icloud-api/internal/inbox"
)

// Count only the statements issued by the page reader, excluding the
// background outbox and session activity on the application's own pool.
type pageTrace85 struct {
	queries, rows int64
}

func (*pageTrace85) TraceQueryStart(ctx context.Context, _ *pgx.Conn, _ pgx.TraceQueryStartData) context.Context {
	return ctx
}

func (p *pageTrace85) TraceQueryEnd(_ context.Context, _ *pgx.Conn, q pgx.TraceQueryEndData) {
	p.queries++
	p.rows += q.CommandTag.RowsAffected()
}

// Many external read markers must not displace sparse vault results. Exercise
// both paths on live SQLite WAL and PostgreSQL with the original fixture keys.
func TestVaultQueries85(t *testing.T) {
	l := newLab79(t, 60000)
	viewer79SQL(t, l.state, `WITH RECURSIVE ids(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM ids WHERE i<60000)
        INSERT OR IGNORE INTO read_messages SELECT 1+(i-1)%240,i,1 FROM ids WHERE i%5!=0;
        INSERT INTO read_messages VALUES(5,60000,1),(5,70000,1)`)
	// The last two markers point to a different recipient and a missing mail.
	// Neither counts. Of 48 vault aliases only 30 have a live read delivery.
	var ids []int64
	for i := int64(5); i <= 240; i += 5 {
		ids = append(ids, i)
	}
	var countsMS, pageMS []float64
	for i := range 21 {
		start := time.Now()
		counts, err := l.srv.next.box.VaultCounts(t.Context(), ids)
		elapsed := time.Since(start)
		labMust79(t, err)
		if len(counts) != 48 || counts[5].Unread != 249 {
			t.Fatal("wrong vault counts")
		}
		var read int64
		for _, stat := range counts {
			if stat.Total != 250 || stat.Unread < 249 || stat.Unread > 250 {
				t.Fatal("incorrect count for a recipient")
			}
			read += stat.Total - stat.Unread
		}
		start = time.Now()
		page, err := l.srv.inbox.source.Page(t.Context(), inbox.Query{Scope: "vault", State: "read"})
		pageTime := time.Since(start)
		labMust79(t, err)
		if read != 30 || len(page.Items) != 30 || page.NextCursor != nil {
			t.Fatalf("read=%d, rows=%d, more=%v", read, len(page.Items), page.NextCursor != nil)
		}
		for _, row := range page.Items {
			if row.Unread || !row.IsVaulted || (row.ID-17)%397 != 0 || row.AliasID != 1+(row.ID-1)%240 {
				t.Fatal("wrong delivery")
			}
		}
		if i > 0 {
			countsMS = append(countsMS, float64(elapsed)/1e6)
			pageMS = append(pageMS, float64(pageTime)/1e6)
		}
	}
	t.Logf("n=%d vault_counts_ms p50/95/99=%v vault_read_page_ms p50/95/99=%v", len(pageMS), perf79Percentiles(countsMS), perf79Percentiles(pageMS))

	// Gate the work performed, independent of runner speed.
	cfg, err := pgx.ParseConfig(l.pgPrefix + "postgres?sslmode=disable")
	labMust79(t, err)
	trace := &pageTrace85{}
	cfg.Tracer = trace
	db := stdlib.OpenDB(*cfg)
	defer db.Close()
	reader, err := inbox.Open(db, l.statePath)
	labMust79(t, err)
	defer reader.Close()
	page, err := reader.Page(t.Context(), inbox.Query{Scope: "vault", State: "read"})
	labMust79(t, err)
	t.Logf("vault_read_page pg_queries=%d pg_rows=%d", trace.queries, trace.rows)
	if trace.queries != 1 || trace.rows != 30 || len(page.Items) != 30 {
		t.Fatal("sparse vault read walked unrelated deliveries")
	}
}

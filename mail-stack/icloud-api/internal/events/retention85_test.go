package events

import (
	"context"
	"os"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"icloud-api/internal/testpg"
)

type cleanupTrace struct{ scans int }

func (tr *cleanupTrace) TraceQueryStart(ctx context.Context, _ *pgx.Conn, data pgx.TraceQueryStartData) context.Context {
	if data.SQL == cleanProcessed {
		tr.scans++
	}
	return ctx
}
func (*cleanupTrace) TraceQueryEnd(context.Context, *pgx.Conn, pgx.TraceQueryEndData) {}

// Advance just the maintenance schedule. PostgreSQL is real, including updates
// that acknowledge a low ID later than the rest and a pending retry.
func TestProcessedRetention85(t *testing.T) {
	if os.Getenv("ICLOUD_API_EVENTS_PG_TEST") != "true" {
		t.Skip("opt in to temporary PostgreSQL")
	}
	ctx := t.Context()
	cfg, err := pgx.ParseConfig(testpg.Start(t) + "postgres?sslmode=disable")
	if err != nil {
		t.Fatal(err)
	}
	trace := &cleanupTrace{}
	cfg.Tracer = trace
	conn, err := pgx.ConnectConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	exec := func(stmt string) {
		t.Helper()
		if _, e := conn.Exec(ctx, stmt); e != nil {
			t.Fatal(e)
		}
	}
	exec(`CREATE TABLE mail_events(id bigint primary key, processed boolean not null);
	CREATE INDEX idx_mail_events_processed ON mail_events(id DESC) WHERE processed;
	INSERT INTO mail_events SELECT i,i>2 FROM generate_series(1,104099) i;`)
	now := time.Now()
	r := retention{next: now.Add(time.Minute), pending: true}
	tick := func(minute int, work bool, scans int) {
		t.Helper()
		if err := r.maintain(ctx, conn, now.Add(time.Duration(minute)*time.Minute), work); err != nil {
			t.Fatal(err)
		}
		if trace.scans != scans {
			t.Fatalf("minute %d: %d scans, want %d", minute, trace.scans, scans)
		}
	}
	counts := func(wantProcessed, wantPending int) {
		t.Helper()
		var processed, pending int
		if err := conn.QueryRow(ctx, "SELECT count(*) FILTER(WHERE processed), count(*) FILTER(WHERE NOT processed AND id<=2) FROM mail_events").Scan(&processed, &pending); err != nil {
			t.Fatal(err)
		}
		if processed != wantProcessed || pending != wantPending {
			t.Fatal("processed, pending", processed, pending)
		}
	}
	tick(0, false, 0)
	tick(1, false, 1)
	counts(100001, 2)
	tick(2, false, 2)
	counts(100000, 2)
	for n := 3; n <= 12; n++ {
		tick(n, false, 2)
	}
	t.Logf("12 scheduled minutes, %d cleanup queries with 10 idle ticks skipped", trace.scans)
	exec("UPDATE mail_events SET processed=true WHERE id=1")
	tick(12, true, 2)
	tick(13, false, 3)
	counts(100000, 1)
	var oldest int
	if err := conn.QueryRow(ctx, "SELECT min(id) FROM mail_events WHERE processed").Scan(&oldest); err != nil || oldest != 4100 {
		t.Fatal("newest processed records not preserved", oldest, err)
	}
}

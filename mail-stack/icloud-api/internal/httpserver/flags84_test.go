package httpserver

import (
	"context"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/stdlib"
	"icloud-api/internal/events"
)

// Cancel the PostgreSQL COMMIT *only* on our reader's private connection.
// At this point the single SQLite writer has already committed the flags.
type cancelCommit84 struct{ calls int }

func (tr *cancelCommit84) TraceQueryStart(ctx context.Context, _ *pgx.Conn, q pgx.TraceQueryStartData) context.Context {
	if strings.EqualFold(q.SQL, "commit") {
		tr.calls++
		stop, cancel := context.WithCancel(ctx)
		cancel()
		return stop
	}
	return ctx
}

func (*cancelCommit84) TraceQueryEnd(context.Context, *pgx.Conn, pgx.TraceQueryEndData) {}

func TestFlagCommit84(t *testing.T) {
	l := newLab79(t, 1)
	cfg, err := pgx.ParseConfig(l.pgPrefix + "postgres?sslmode=disable")
	labMust79(t, err)
	trace := &cancelCommit84{}
	cfg.Tracer = trace
	db := stdlib.OpenDB(*cfg)
	defer db.Close()
	// Keep our traces separate from background listeners and other requests.
	s := &Server{next: &nextService{archive: db, state: l.state}}
	hub := events.NewHub(4, 2)
	s.next.events.hub = hub
	global, local, other := hub.Subscribe(0), hub.Subscribe(1), hub.Subscribe(2)
	defer global.Close()
	defer local.Close()
	defer other.Close()
	const address = "box1@example.test"
	write := func(unread bool) {
		t.Helper()
		if err := s.writeFlags(t.Context(), 1, 1, address, unread); err == nil {
			t.Fatal("unexpected success after PostgreSQL commit cancellation")
		}
	}
	quiet := func(sub *events.Subscription) {
		t.Helper()
		select {
		case <-sub.Next():
			t.Fatal("unexpected extra or unrelated signal")
		default:
		}
	}
	for i, unread := range []bool{false, true} {
		write(unread)
		got, err := l.srv.next.box.AlreadyRead(t.Context(), 1, 1)
		if err != nil || got == unread || trace.calls != 2*i+1 {
			t.Fatalf("SQLite flag or PostgreSQL cancellation missing: %v %v %d", got, err, trace.calls)
		}
		for _, sub := range []*events.Subscription{global, local} {
			select {
			case sig := <-sub.Next():
				if sig.Kind != "change" || sig.Alias != 1 || sig.Message != 0 || sig.Event != 0 {
					t.Fatal("expected a content-free refresh signal")
				}
			default:
				t.Fatal("committed flag change did not reach peers")
			}
		}
		write(unread) // Idempotent repeat cannot trigger another change.
		quiet(global)
		quiet(local)
		quiet(other)
	}
	_, err = l.state.Exec("CREATE TRIGGER reject_flag BEFORE INSERT ON read_messages BEGIN SELECT RAISE(ABORT,'rollback'); END")
	labMust79(t, err)
	write(false)
	if trace.calls != 4 {
		t.Fatal("unexpected PostgreSQL commit after SQLite failure")
	}
	quiet(global)
	quiet(local)
	quiet(other)
}

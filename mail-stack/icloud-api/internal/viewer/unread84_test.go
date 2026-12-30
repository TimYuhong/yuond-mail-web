package viewer

import (
	"context"
	"database/sql"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/stdlib"
	"icloud-api/internal/inbox"
	"icloud-api/internal/testpg"
)

// Stop the reader between database snapshots without timing sleeps or
// production hooks. The writer uses another PostgreSQL connection.
type countTrace84 struct {
	afterSelect func()
}

type countSelect84 struct{}

func (tr *countTrace84) TraceQueryStart(ctx context.Context, c *pgx.Conn, q pgx.TraceQueryStartData) context.Context {
	if c.PgConn().TxStatus() == 'T' && strings.HasPrefix(strings.TrimSpace(q.SQL), "SELECT") {
		return context.WithValue(ctx, countSelect84{}, true)
	}
	return ctx
}

func (tr *countTrace84) TraceQueryEnd(ctx context.Context, _ *pgx.Conn, q pgx.TraceQueryEndData) {
	if q.Err == nil && ctx.Value(countSelect84{}) == true && tr.afterSelect != nil {
		tr.afterSelect()
	}
}

func TestUnreadSnapshots84(t *testing.T) {
	if os.Getenv("YUOND_LAB") != "true" {
		t.Skip("set YUOND_LAB=true for the private PostgreSQL and SQLite WAL test")
	}
	dsn := testpg.Start(t) + "postgres?sslmode=disable"
	writer, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	statsExec(t, writer, `CREATE TABLE aliases(id bigint PRIMARY KEY,address text);
		CREATE TABLE alias_messages(alias_id bigint,message_id bigint,PRIMARY KEY(alias_id,message_id));
		INSERT INTO aliases VALUES(1,'one@example.test'),(2,'two@example.test');
		INSERT INTO alias_messages VALUES(1,1),(2,1);`)
	path := filepath.Join(t.TempDir(), "reads.db")
	state, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer state.Close()
	statsExec(t, state, `PRAGMA journal_mode=WAL;
		CREATE TABLE vault_aliases(alias_id INTEGER PRIMARY KEY,address TEXT,account_id INTEGER);
		CREATE TABLE read_messages(alias_id INTEGER,message_id INTEGER,PRIMARY KEY(alias_id,message_id));
		INSERT INTO vault_aliases VALUES(1,'one@example.test',1),(2,'two@example.test',1);
		INSERT INTO read_messages VALUES(2,1);`)
	reads, err := inbox.OpenReadState(t.Context(), path)
	if err != nil {
		t.Fatal(err)
	}
	defer reads.Close()
	cfg, err := pgx.ParseConfig(dsn)
	if err != nil {
		t.Fatal(err)
	}
	trace := &countTrace84{}
	cfg.Tracer = trace
	pg := stdlib.OpenDB(*cfg)
	defer pg.Close()
	r := New(pg, reads, t.TempDir())
	defer r.Close()

	t.Run("delete-then-unvault", func(t *testing.T) {
		// At no point is this delivery both live and external.
		called := false
		trace.afterSelect = func() {
			trace.afterSelect = nil
			called = true
			statsExec(t, writer, "DELETE FROM alias_messages WHERE alias_id=1")
			statsExec(t, state, "DELETE FROM vault_aliases WHERE alias_id=1")
		}
		for i := range 2 {
			got, err := r.Unread(t.Context(), "")
			if !called || err != nil || len(got.Summary) != 0 {
				t.Fatalf("read %d exposed a nonexistent external delivery: %v %v", i, got, err)
			}
		}
	})
	t.Run("delete-then-clear-flags", func(t *testing.T) {
		// A read delivery is deleted and only then its obsolete flag is cleared.
		called := false
		trace.afterSelect = func() {
			trace.afterSelect = nil
			called = true
			statsExec(t, writer, "DELETE FROM alias_messages WHERE alias_id=2")
			statsExec(t, state, "DELETE FROM read_messages WHERE alias_id=2")
		}
		for i := range 2 {
			got, err := r.VaultCounts(t.Context(), []int64{2})
			if !called || err != nil || got[2].Unread != 0 || i == 1 && got[2].Total != 0 {
				t.Fatalf("read %d resurrected a deleted vault message: %v %v", i, got, err)
			}
		}
	})
	t.Run("commit-during-aggregation", func(t *testing.T) {
		// The second SELECT is the grouped archive read. A flag written at
		// that point must affect the next refresh, not this pinned pair.
		const address = "three@example.test"
		statsExec(t, writer, "INSERT INTO aliases VALUES(3,'three@example.test'); INSERT INTO alias_messages VALUES(3,1)")
		n := 0
		trace.afterSelect = func() {
			n++
			if n == 2 {
				trace.afterSelect = nil
				statsExec(t, state, "INSERT INTO read_messages VALUES(3,1)")
			}
		}
		check := func(want MailCount) {
			t.Helper()
			got, err := r.Unread(t.Context(), address)
			if err != nil || n != 2 || got.Summary[address] != want {
				t.Fatalf("expected %v with both snapshots pinned, got %v %v", want, got, err)
			}
		}
		check(MailCount{Total: 1, Unread: 1})
		check(MailCount{Total: 1})
		statsExec(t, writer, "DELETE FROM alias_messages WHERE alias_id=3")
		check(MailCount{})
	})
	t.Run("bounded-retry-and-recovery", func(t *testing.T) {
		statsExec(t, writer, "INSERT INTO aliases VALUES(4,'four@example.test'); INSERT INTO alias_messages VALUES(4,1)")
		attempts := 0
		trace.afterSelect = func() {
			attempts++
			statsExec(t, state, "INSERT INTO read_messages VALUES(5,?)", attempts)
		}
		got, err := r.Unread(t.Context(), "")
		trace.afterSelect = nil
		if err != errStateMoved || got.Summary != nil || attempts != 4 || r.stats.counts != nil {
			t.Fatalf("unbounded retry or mixed publication after %d changes: %v %v", attempts, got, err)
		}
		if pg.Stats().InUse != 0 || reads.Stats().InUse != 0 {
			t.Fatal("reader leaked a connection")
		}
		got, err = r.Unread(t.Context(), "")
		if err != nil || got.Summary["four@example.test"] != (MailCount{Total: 1, Unread: 1}) {
			t.Fatalf("did not recover on first quiet read: %v %v", got, err)
		}
	})
}

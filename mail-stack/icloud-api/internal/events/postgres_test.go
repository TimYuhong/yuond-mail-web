package events

import (
	"context"

	"database/sql"

	"os"

	"path/filepath"

	"testing"
	"time"

	"icloud-api/internal/testpg"
)

// Absolutely no caller-supplied DSN. Only a disposable PostgreSQL cluster in
// a private directory bound to loopback, available while this test runs.
func eventDatabase(t *testing.T) *sql.DB {
	t.Helper()
	if os.Getenv("ICLOUD_API_EVENTS_PG_TEST") != "true" {
		t.Skip("enable ICLOUD_API_EVENTS_PG_TEST=true with initdb and pg_ctl on PATH")
	}
	db, err := sql.Open("pgx", testpg.Start(t)+"postgres?sslmode=disable")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	return db
}

func TestPostgresOutbox(t *testing.T) {
	db := eventDatabase(t)
	mustExec := func(query string) {
		t.Helper()
		if _, err := db.Exec(query); err != nil {
			t.Fatal(err)
		}
	}
	mustExec(`CREATE TABLE accounts(id bigint primary key,enabled boolean);
 CREATE TABLE aliases(id bigint primary key,account_id bigint,enabled boolean);
 CREATE TABLE alias_messages(alias_id bigint,message_id bigint,otp text,primary key(alias_id,message_id));
 CREATE TABLE archived_messages(id bigint primary key,content_state text, content_path text, created_at bigint,internal_date bigint,account_id bigint);
 INSERT INTO accounts VALUES(1,true),(2,true),(3,false);
 INSERT INTO aliases VALUES(1,1,true),(2,1,false),(3,2,true),(4,3,true);
 INSERT INTO archived_messages SELECT n,'available','file-'||n,1,1,1 FROM generate_series(1,1000) AS n;`)
	h := NewHub(8, 8)
	sub := h.Subscribe(1)
	defer sub.Close()
	dead := h.Subscribe(2)
	defer dead.Close()
	wrongOwner, disabledAccount := h.Subscribe(3), h.Subscribe(4)
	defer wrongOwner.Close()
	defer disabledAccount.Close()
	worker := func() *Consumer {
		return &Consumer{Hub: h, Metrics: NewPerformance(true), DB: db, Readable: func(path string) bool { return path != "file-4" }}
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	if stop, err := worker().Start(ctx); err == nil {
		stop()
		t.Fatal("started without migration")
	}
	path := filepath.Join("..", "..", "migrations", "001_mail_events.sql")
	migration, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	mustExec(string(migration))
	first := worker()
	stop, err := first.Start(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer stop()
	if extra, err := worker().Start(ctx); err == nil {
		extra()
		t.Fatal("duplicate consumer")
	}
	expect := func(kind string, message int64) {
		t.Helper()
		select {
		case sig := <-sub.Next():
			if sig.Message != message || sig.Kind != kind {
				t.Fatalf("got %v, expected %s %d", sig, kind, message)
			}
		case <-time.After(4 * time.Second):
			t.Fatalf("missing %s %d, online=%v", kind, message, first.Online())
		}
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	if _, err = tx.Exec("INSERT INTO alias_messages VALUES(1,1,'')"); err != nil {
		t.Fatal(err)
	}
	mustExec("INSERT INTO alias_messages VALUES(1,2,'')")
	expect("insert", 2)
	if err = tx.Commit(); err != nil {
		t.Fatal(err)
	}
	expect("insert", 1)
	mustExec("BEGIN;INSERT INTO alias_messages VALUES(1,3,'');ROLLBACK")
	mustExec("UPDATE archived_messages SET account_id=3 WHERE id=3")
	mustExec("INSERT INTO alias_messages VALUES(1,4,''),(1,5,''),(2,6,''),(3,6,''),(4,3,'')")
	expect("insert", 5)
	pending := func() bool {
		var n int
		return db.QueryRow("SELECT count(*) FROM mail_events WHERE NOT processed").Scan(&n) == nil && n == 0
	}
	waitFor(t, func() bool {
		var n int
		return db.QueryRow("SELECT attempts FROM mail_events WHERE message_id=4").Scan(&n) == nil && n == 1
	})
	mustExec("UPDATE mail_events SET attempts=3,next_attempt_at=0 WHERE message_id=4")
	mustExec("UPDATE alias_messages SET otp='synthetic' WHERE message_id=5")
	expect("change", 4)
	expect("change", 5)
	waitFor(t, pending)
	if len(dead.queue)+len(wrongOwner.queue)+len(disabledAccount.queue) != 0 {
		t.Fatal("delivered to disabled alias, incorrect owner or disabled account")
	}
	// Kill only this synthetic listener, then persist new work while detached.
	var killed bool
	if err = db.QueryRow("SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype='advisory' AND classid=1498762572 AND objid=7401").Scan(&killed); err != nil || !killed {
		t.Fatalf("listener not found %v", err)
	}
	expect("change", 0)
	mustExec("INSERT INTO alias_messages VALUES(1,7,'')")
	expect("change", 0)
	expect("insert", 7)
	waitFor(t, pending)
	// More than one batch, with no readers on the sub. Backpressure must
	// never stop a database acknowledgement or starve a different subscriber.
	mustExec("INSERT INTO alias_messages SELECT 1,n,'' FROM generate_series(8,1000) n")
	waitFor(t, pending)
	if _, _, _, dropped := h.Stats(); dropped == 0 {
		t.Fatal("slow subscriber unbounded")
	}
	stop()
	if first.Online() {
		t.Fatal("lease retained after stop")
	}
	another, err := worker().Start(ctx)
	if err != nil {
		t.Fatal(err)
	}
	another()
}

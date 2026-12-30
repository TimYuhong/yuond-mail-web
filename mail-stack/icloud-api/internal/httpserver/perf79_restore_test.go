package httpserver

import (
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/jackc/pgx/v5/stdlib"
	"icloud-api/internal/inbox"
	"icloud-api/internal/store"
	"modernc.org/sqlite"
)

// Stream the binary delivery tuples in cursor order. No addresses, message
// content or session material are stored in logs or on disk for comparison.
func perf79Archive(t *testing.T, db *sql.DB) string {
	t.Helper()
	for table, count := range map[string]int64{"accounts": 6, "aliases": 240, "archived_messages": 60000, "alias_messages": 60001, "admin_sessions": 0} {
		contract79Check(t, db, "SELECT count(*) FROM "+table, count)
	}
	conn, e := db.Conn(t.Context())
	labMust79(t, e)
	defer conn.Close()
	digest := sha256.New()
	labMust79(t, conn.Raw(func(raw any) error {
		tag, e := raw.(*stdlib.Conn).Conn().PgConn().CopyTo(t.Context(), digest, `COPY (
 SELECT m.created_at,m.id,a.id,a.account_id,a.address,a.enabled,
 m.subject,m.internal_date,am.mailbox_uid FROM archived_messages m
 JOIN alias_messages am ON am.message_id=m.id
 JOIN aliases a ON a.id=am.alias_id AND a.account_id=m.account_id
 ORDER BY m.created_at DESC,m.id DESC,a.id DESC
 ) TO STDOUT (FORMAT BINARY)`)
		if e == nil && tag.RowsAffected() != 60001 {
			return fmt.Errorf("unexpected delivery count %d", tag.RowsAffected())
		}
		return e
	}))
	return string(digest.Sum(nil))
}

func perf79State(t *testing.T, db *sql.DB) string {
	t.Helper()
	contract79Check(t, db, "PRAGMA integrity_check", "ok")
	hash := sha256.New()
	enc := json.NewEncoder(hash)
	for _, table := range []string{"meta", "read_messages", "vault_aliases", "short_links", "staged_maddy_relays"} {
		labMust79(t, enc.Encode(table))
		rows, e := db.Query("SELECT * FROM " + table + " ORDER BY 1,2")
		labMust79(t, e)
		columns, e := rows.Columns()
		labMust79(t, e)
		vals := make([]any, len(columns))
		ptrs := make([]any, len(columns))
		for i := range vals {
			ptrs[i] = &vals[i]
		}
		for rows.Next() {
			labMust79(t, rows.Scan(ptrs...))
			labMust79(t, enc.Encode(vals))
		}
		labMust79(t, rows.Err())
		labMust79(t, rows.Close())
	}
	return string(hash.Sum(nil))
}

// Exercise both directions of SQLite's online backup API while the reader
// is open. This also checks committed WAL data and the live inode.
func perf79SQLite(t *testing.T, db *sql.DB, path string, restore bool) {
	t.Helper()
	conn, e := db.Conn(t.Context())
	labMust79(t, e)
	defer conn.Close()
	labMust79(t, conn.Raw(func(raw any) error {
		c := raw.(interface {
			NewBackup(string) (*sqlite.Backup, error)
			NewRestore(string) (*sqlite.Backup, error)
		})
		open := c.NewBackup
		if restore {
			open = c.NewRestore
		}
		b, e := open(path)
		if e != nil {
			return e
		}
		more, e := b.Step(-1)
		if e == nil && more {
			e = errors.New("incomplete SQLite snapshot")
		}
		return errors.Join(e, b.Finish())
	}))
}

func perf79Pages(t *testing.T, l *lab79) []inbox.Page {
	t.Helper()
	var pages []inbox.Page
	fetch := func(q string) inbox.Page {
		params, e := url.ParseQuery(q)
		labMust79(t, e)
		query, errs := parseInboxQuery(params)
		if len(errs) != 0 {
			t.Fatal("invalid recovery query")
		}
		direct, e := l.srv.inbox.source.Page(t.Context(), query)
		labMust79(t, e)
		viaHTTP := perf79Page(t, perf79List(t, l.client, l.base, perf79Path(l, q), nil, 200))
		if !reflect.DeepEqual(viaHTTP, direct) {
			t.Fatal("authenticated page differs from reader")
		}
		pages = append(pages, viaHTTP)
		return viaHTTP
	}
	first := fetch("limit=1")
	if first.NextCursor == nil {
		t.Fatal("missing continuation")
	}
	second := fetch("limit=1&cursor=" + url.QueryEscape(*first.NextCursor))
	a, b := first.Items[0], second.Items[0]
	if a.ID != 60000 || b.ID != a.ID || a.AliasID != 240 || b.AliasID != 234 || !a.Unread || b.Unread {
		t.Fatal("delivery identities or read flags lost")
	}
	fetch("scope=vault")
	fetch("state=read")
	fetch("scope=external&state=unread&account_id=6&q=" + url.QueryEscape("通知 59"))
	l.request(t, "POST", l.api+"/auth/logout", nil, 204)
	return pages
}

func TestPerf79Restore(t *testing.T) {
	l := newLab79(t, 60000)
	perf79SecondRecipient(t, l)
	viewer79SQL(t, l.state, `INSERT INTO short_links VALUES('Abcd1234',1,'0000000000000001',1);
 INSERT INTO staged_maddy_relays VALUES('test@example.test',1,'imap.test',993,'v1.fixture',1,'v1','ready')`)
	before := perf79Pages(t, l)
	expected := perf79Archive(t, l.db)
	contract79Check(t, l.state, "SELECT count(*) FROM read_messages", int64(153))
	contract79Check(t, l.state, "SELECT count(*) FROM vault_aliases", int64(48))
	state := perf79State(t, l.state)
	snapshot := filepath.Join(t.TempDir(), "snapshot.db")
	perf79SQLite(t, l.state, snapshot, false)
	l.close() // no connections to the source during CREATE DATABASE

	admin, e := sql.Open("pgx", l.pgPrefix+"template1?sslmode=disable")
	labMust79(t, e)
	defer admin.Close()
	viewer79SQL(t, admin, "CREATE DATABASE perf79_snapshot TEMPLATE postgres ALLOW_CONNECTIONS false")
	modified, e := sql.Open("pgx", l.pgPrefix+"postgres?sslmode=disable")
	labMust79(t, e)
	defer modified.Close()
	viewer79SQL(t, modified, "UPDATE archived_messages SET subject='modified',created_at=1 WHERE id=60000")
	owner, e := inbox.OpenOwner(l.statePath)
	labMust79(t, e)
	defer owner.Close()
	viewer79SQL(t, owner.DB, "DELETE FROM read_messages WHERE alias_id=234 AND message_id=60000; DELETE FROM vault_aliases WHERE alias_id=240")
	if perf79Archive(t, modified) == expected || perf79State(t, owner.DB) == state {
		t.Fatal("control mutations went undetected")
	}

	viewer79SQL(t, admin, "CREATE DATABASE perf79_restored TEMPLATE perf79_snapshot")
	restored, e := store.Open(l.pgPrefix + "perf79_restored?sslmode=disable")
	labMust79(t, e)
	defer restored.Close()
	if perf79Archive(t, restored.DB()) != expected {
		t.Fatal("restored archive differs")
	}
	fresh := *l
	cfg := l.srv.cfg
	cfg.AdminPath = ""
	fresh.srv, e = New(restored, l.cipher, cfg, slog.New(slog.NewTextHandler(io.Discard, nil)), nil)
	labMust79(t, e)
	reader, e := inbox.Open(restored.DB(), l.statePath)
	labMust79(t, e)
	defer reader.Close()
	fresh.srv.cfg.AdminPath = l.srv.cfg.AdminPath
	fresh.srv.SetInboxReader(reader)
	handler, e := fresh.srv.Router()
	labMust79(t, e)
	server := httptest.NewServer(handler)
	defer server.Close()
	fresh.base = server.URL
	fresh.client, fresh.csrf = fresh.login(t)

	old, e := os.Stat(l.statePath)
	labMust79(t, e)
	if perf79State(t, reader.StateDB()) == state {
		t.Fatal("expected modified state before restore")
	}
	perf79SQLite(t, owner.DB, snapshot, true)
	current, e := os.Stat(l.statePath)
	labMust79(t, e)
	if !os.SameFile(old, current) || perf79State(t, reader.StateDB()) != state {
		t.Fatal("live reader did not see restored WAL state")
	}
	if !reflect.DeepEqual(before, perf79Pages(t, &fresh)) {
		t.Fatal("page results changed after restore")
	}
	if perf79Archive(t, restored.DB()) != expected || perf79State(t, owner.DB) != state {
		t.Fatal("read-only validation changed data")
	}
	t.Log("restored 60001 deliveries, 153 reads, 48 vaulted aliases, 5 state tables and 5 authenticated pages")
}

package inbox

import (
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"

	"icloud-api/internal/store"
)

func execSQL(t *testing.T, db *sql.DB, query string, args ...any) {
	t.Helper()
	if _, err := db.ExecContext(t.Context(), query, args...); err != nil {
		t.Fatal(err)
	}
}

func writerDB(t *testing.T, path string) *sql.DB {
	t.Helper()
	u := url.URL{Scheme: "file", Path: filepath.ToSlash(path)}
	writer, err := sql.Open("sqlite", u.String())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { writer.Close() })
	writer.SetMaxOpenConns(1)
	execSQL(t, writer, `PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;`)
	return writer
}

const flagSchema = `
	CREATE TABLE read_messages(alias_id INTEGER NOT NULL,message_id INTEGER NOT NULL,read_at INTEGER NOT NULL,PRIMARY KEY(alias_id,message_id));
	CREATE TABLE vault_aliases(alias_id INTEGER PRIMARY KEY,address TEXT NOT NULL,account_id INTEGER NOT NULL);`

// Reuse the actual archive migrations. Only the two Python-owned flag tables
// need a stand-in, with a separate live WAL writer for changes between calls.
func fixture(t *testing.T) (*Reader, *sql.DB) {
	t.Helper()
	s, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	execSQL(t, s.DB(), `
        INSERT INTO accounts(id,name,email,imap_host,imap_port,imap_username,password_ciphertext,created_at,updated_at) VALUES
            (11,'One','a@test','mail.test',993,'a','',1,1),
            (12,'Two','b@test','mail.test',993,'b','',1,1);
        INSERT INTO aliases(id,account_id,address,api_key_hash,api_key_prefix,created_at,updated_at) VALUES
            (1,11,'external@test',X'01','a',1,1),(2,11,'Personal@test',X'02','b',1,1),
            (3,12,'other@test',X'03','c',1,1),(4,11,'second@test',X'04','d',1,1);
    `)
	path := filepath.Join(t.TempDir(), "只读 #1.sqlite")
	writer := writerDB(t, path)
	execSQL(t, writer, flagSchema+`INSERT INTO vault_aliases VALUES(2,'personal@test',11);`)
	r, err := Open(s.DB(), path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { r.Close() })
	return r, writer
}

// Every message shares the same archival nanosecond. The received timestamp
// is deliberately different to catch pagination by the wrong timestamp.
func seed(t *testing.T, r *Reader, count int) {
	t.Helper()
	execSQL(t, r.archive, `
        WITH RECURSIVE ids(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM ids WHERE i<?)
        INSERT INTO archived_messages(id,account_id,uid_validity,upstream_uid,created_at,internal_date,subject,synced_at)
        SELECT i,11,1,i,1700000000123456789,9987654321,'Message '||i,1 FROM ids`, count)
	execSQL(t, r.archive, `INSERT INTO alias_messages(alias_id,message_id,mailbox_uid,created_at) SELECT 1,id,id,1 FROM archived_messages`)
}

func page(t *testing.T, r *Reader, q Query) Page {
	t.Helper()
	got, err := r.Page(t.Context(), q)
	if err != nil {
		t.Fatal(q, err)
	}
	return got
}

func expect(t *testing.T, p Page, want ...pair) {
	t.Helper()
	got := make([]pair, 0, len(p.Items))
	for _, row := range p.Items {
		got = append(got, pair{row.AliasID, row.ID})
	}
	if !slices.Equal(got, want) {
		t.Fatalf("deliveries %v, expected %v", got, want)
	}
}

func TestPinsAndNewerDeliveries(t *testing.T) {
	r, _ := fixture(t)
	seed(t, r, 2)
	first := page(t, r, Query{Limit: 1})
	expect(t, first, pair{1, 2})
	row := first.Items[0]
	if row.ArchivedNS != "1700000000123456789" || row.ArchivedMS != 1700000000123 || row.ReceivedAt != "1970-01-01T00:00:09.987+00:00" || !row.Unread {
		t.Fatalf("wrong message time or flags: %+v", row)
	}
	execSQL(t, r.archive, `INSERT INTO alias_messages(alias_id,message_id,mailbox_uid,created_at) VALUES(2,2,1,1),(4,2,1,1)`)
	pin := *first.FirstCursor
	if pinned := page(t, r, Query{Limit: 1, Cursor: pin}); !reflect.DeepEqual(pinned, first) {
		t.Fatal("pin moved", pinned)
	}
	expect(t, page(t, r, Query{Cursor: *first.NextCursor}), pair{1, 1})
	newer := page(t, r, Query{After: pin, Limit: 1})
	expect(t, newer, pair{4, 2})
	next := page(t, r, Query{After: pin, Limit: 1, Cursor: *newer.NextCursor})
	expect(t, next, pair{2, 2})
	if next.NextCursor != nil {
		t.Fatal("unexpected next page")
	}
	empty := page(t, r, Query{After: pin, Cursor: pin})
	data, err := json.Marshal(empty)
	if err != nil || string(data) != `{"items":[],"first_cursor":null,"next_cursor":null}` {
		t.Fatalf("empty page %s, %v", data, err)
	}
}

func TestExactRecipientsAndLiveWAL(t *testing.T) {
	r, writer := fixture(t)
	seed(t, r, 1)
	// Alias 3 belongs to a different account, even though it has a delivery link.
	execSQL(t, r.archive, `INSERT INTO alias_messages(alias_id,message_id,mailbox_uid,created_at) VALUES(2,1,1,1),(3,1,1,1)`)
	expect(t, page(t, r, Query{}), pair{2, 1}, pair{1, 1})
	expect(t, page(t, r, Query{AccountID: 12}))
	execSQL(t, writer, `INSERT INTO read_messages VALUES(1,1,1)`)
	expect(t, page(t, r, Query{Scope: "vault", State: "read"}))
	expect(t, page(t, r, Query{Scope: "external", State: "read"}), pair{1, 1})
	expect(t, page(t, r, Query{State: "unread"}), pair{2, 1})
	execSQL(t, writer, `INSERT INTO read_messages VALUES(2,1,1)`)
	got := page(t, r, Query{Scope: "vault", State: "read", AccountID: 11})
	expect(t, got, pair{2, 1})
	if !got.Items[0].IsVaulted || got.Items[0].Unread {
		t.Fatal("read flags", got)
	}
	for _, change := range []string{"account_id=12", "account_id=11,address='renamed@test'"} {
		execSQL(t, writer, "UPDATE vault_aliases SET "+change)
		_, err := r.Page(t.Context(), Query{})
		var conflict *Error
		if !errors.As(err, &conflict) || conflict.Status != 409 || conflict.Detail != "vault membership changed" {
			t.Fatal(err)
		}
	}
	execSQL(t, writer, "DELETE FROM vault_aliases")
	expect(t, page(t, r, Query{Scope: "vault"}))
	expect(t, page(t, r, Query{Scope: "external"}), pair{2, 1}, pair{1, 1})
	execSQL(t, r.archive, "UPDATE aliases SET enabled=0 WHERE id=1")
	expect(t, page(t, r, Query{}), pair{2, 1})
	execSQL(t, r.archive, "UPDATE accounts SET enabled=0 WHERE id=11")
	expect(t, page(t, r, Query{}))
}

func TestSparseAndDenseVaultWindow(t *testing.T) {
	r, writer := fixture(t)
	seed(t, r, 407)
	execSQL(t, writer, `INSERT INTO vault_aliases VALUES(4,'second@test',11)`)
	execSQL(t, r.archive, `
        UPDATE alias_messages SET alias_id=2 WHERE message_id<=8;
        INSERT INTO alias_messages(alias_id,message_id,mailbox_uid,created_at) VALUES(4,8,1,1)`)
	// Both recipients of message 8 are on the 400-message window boundary.
	// A limit of one fills the fast path, two requires the older lookahead.
	for _, limit := range []int{1, 2, 8, 100} {
		q := Query{Limit: limit, Scope: "vault"}
		first := page(t, r, q)
		q.AccountID = 11
		if direct := page(t, r, q); !reflect.DeepEqual(first, direct) {
			t.Fatalf("vault limit %d: %+v vs %+v", limit, first, direct)
		}
		q.AccountID = 0
		all := first
		for p := first; p.NextCursor != nil; {
			q.Cursor = *p.NextCursor
			p = page(t, r, q)
			all.Items = append(all.Items, p.Items...)
			if len(all.Items) > 9 {
				t.Fatal("cursor repeated")
			}
		}
		expect(t, all, pair{4, 8}, pair{2, 8}, pair{2, 7}, pair{2, 6}, pair{2, 5}, pair{2, 4}, pair{2, 3}, pair{2, 2}, pair{2, 1})
	}
}

func TestIncompletePositiveSetsAndSparseUnread(t *testing.T) {
	r, writer := fixture(t)
	seed(t, r, 1001)
	execSQL(t, writer, `
        WITH RECURSIVE ids(i) AS (SELECT 4 UNION ALL SELECT i+1 FROM ids WHERE i<1001)
        INSERT INTO read_messages SELECT 1,i,1 FROM ids;
        INSERT INTO read_messages VALUES(1,2,1);`)
	q := Query{State: "unread", Limit: 1}
	first := page(t, r, q)
	expect(t, first, pair{1, 3})
	q.Cursor = *first.NextCursor
	expect(t, page(t, r, q), pair{1, 1})
	expect(t, page(t, r, Query{State: "read", Limit: 2}), pair{1, 1001}, pair{1, 1000})
	execSQL(t, writer, `
        WITH RECURSIVE ids(i) AS (SELECT 4 UNION ALL SELECT i+1 FROM ids WHERE i<303)
        INSERT INTO vault_aliases SELECT i,'address'||i,11 FROM ids;
        INSERT INTO read_messages VALUES(303,1001,1);`)
	execSQL(t, r.archive, `
        INSERT INTO aliases(id,account_id,address,api_key_hash,api_key_prefix,created_at,updated_at) VALUES(303,11,'address303',X'ef','e',1,1);
        UPDATE alias_messages SET alias_id=303 WHERE message_id=1001;`)
	expect(t, page(t, r, Query{State: "read", Scope: "vault"}), pair{303, 1001})
}

func TestLiteralSearchAndHeaders(t *testing.T) {
	r, _ := fixture(t)
	seed(t, r, 3)
	execSQL(t, r.archive, `
        UPDATE archived_messages SET subject='',from_json='{' WHERE id=1;
        UPDATE archived_messages SET subject='Hi 50%_off!',from_json='[{"name":"\u5c0f\u767d","email":"Lin@test"},"Team"]' WHERE id=2;
    `)
	for _, q := range []string{" 小白 <LIN ", "小白", "50%_OFF!", "%", "_", "!", ">, Team"} {
		p := page(t, r, Query{Q: q})
		expect(t, p, pair{1, 2})
		if p.Items[0].From != "小白 <Lin@test>, Team" {
			t.Fatal("sender", p)
		}
	}
	expect(t, page(t, r, Query{Q: "MESSAGE 3"}), pair{1, 3})
	for _, q := range []string{"email", "name", "' OR 1=1 --"} {
		expect(t, page(t, r, Query{Q: q}))
	}
	p := page(t, r, Query{Q: "无主题"})
	expect(t, p, pair{1, 1})
	if p.Items[0].From != "-" || p.Items[0].Subject != "(无主题)" {
		t.Fatal(p)
	}
}

func TestInvalidCursorsBeforeDatabaseAccess(t *testing.T) {
	r := &Reader{}
	queries := []Query{{Cursor: "x"}, {Cursor: "i!"}, {Cursor: "n"}, {After: "i!"}, {After: "nMToyOjM="}, {Q: "\x00"}}
	for _, raw := range []string{"1:2", "1:2:3:4", "1:2:0", "1:0:3", "-1:2:3", "1:02:3", "+1:2:3", "1:2:9223372036854775808"} {
		queries = append(queries, Query{Cursor: "i" + base64.URLEncoding.EncodeToString([]byte(raw))})
	}
	queries = append(queries, Query{Cursor: "i" + strings.Repeat("Z", 129)}, Query{Cursor: "nMToyOjN="})
	for _, q := range queries {
		_, err := r.Page(t.Context(), q)
		var invalid *Error
		if !errors.As(err, &invalid) || invalid.Status != 400 {
			t.Fatalf("%+v: %v", q, err)
		}
	}
}

func TestReadOnlyAndSchemaChecks(t *testing.T) {
	path := filepath.Join(t.TempDir(), "missing.sqlite")
	if _, err := openState(path); err == nil {
		t.Fatal("accepted missing state")
	}
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("created a state file")
	}
	w := writerDB(t, path)
	execSQL(t, w, "CREATE TABLE read_messages(alias_id INTEGER,message_id INTEGER)")
	if _, err := openState(path); err == nil {
		t.Fatal("accepted missing vault table")
	}
	r, writer := fixture(t)
	if _, err := r.state.Exec("DELETE FROM vault_aliases"); err == nil {
		t.Fatal("writable state")
	}
	seed(t, r, 1)
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := r.Page(ctx, Query{}); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancellation: %v", err)
	}
	execSQL(t, writer, "DROP TABLE read_messages")
	if _, err := r.Page(t.Context(), Query{}); err == nil {
		t.Fatal("returned data without read flags")
	}
	if err := r.Close(); err != nil {
		t.Fatal(err)
	}
	if err := r.archive.Ping(); err != nil {
		t.Fatalf("archive pool closed: %v", err)
	}
}

func TestRejectDetachedSQLiteState(t *testing.T) {
	path := filepath.Join(t.TempDir(), "detached.db")
	writer := writerDB(t, path)
	execSQL(t, writer, flagSchema)
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	// A checkpointed copy has both tables and can be opened successfully
	// by SQLite. It must not be accepted without the live writer's sidecars.
	for _, suffix := range []string{"-wal", "-shm"} {
		if db, err := openState(path); err == nil {
			db.Close()
			t.Fatalf("accepted state without %s", suffix)
		}
		if _, err := os.Stat(path + suffix); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("created a replacement %s", suffix)
		}
		if err := os.WriteFile(path+suffix, nil, 0600); err != nil {
			t.Fatal(err)
		}
	}
}

func TestRejectRollbackJournal(t *testing.T) {
	path := filepath.Join(t.TempDir(), "rollback.db")
	writer := writerDB(t, path)
	execSQL(t, writer, "PRAGMA journal_mode=DELETE;"+flagSchema)
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	// Stale files alone must not pass the WAL mode check.
	for _, suffix := range []string{"-wal", "-shm"} {
		if err := os.WriteFile(path+suffix, nil, 0600); err != nil {
			t.Fatal(err)
		}
	}
	if db, err := openState(path); err == nil {
		db.Close()
		t.Fatal("accepted a non-WAL state database")
	}
}

func TestReadOnlyDirectorySeesWriterCommits(t *testing.T) {
	if os.PathSeparator != '/' || os.Geteuid() == 0 {
		t.Skip("POSIX file permissions, unprivileged reader")
	}
	dir := t.TempDir()
	path := filepath.Join(dir, "live.db")
	writer := writerDB(t, path)
	execSQL(t, writer, flagSchema)
	// Keep the original writer's descriptors. All new opens, including
	// opens of WAL and shared memory by the reader, must be read-only.
	for _, suffix := range []string{"", "-wal", "-shm"} {
		if err := os.Chmod(path+suffix, 0400); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Chmod(dir, 0500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(dir, 0700) })
	db, err := openState(path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for n := 0; n < 2; n++ {
		var count int
		if err := db.QueryRow("SELECT COUNT(*) FROM read_messages").Scan(&count); err != nil || count != n {
			t.Fatalf("read %d committed flags, expected %d: %v", count, n, err)
		}
		if n == 0 {
			execSQL(t, writer, "INSERT INTO read_messages VALUES(1,2,3)")
		}
	}
}

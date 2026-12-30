package main

import (
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"github.com/jackc/pgx/v5/stdlib"
	"icloud-api/migrations"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"icloud-api/internal/inbox"
	"icloud-api/internal/store"
	"icloud-api/internal/testpg"
)

func pages(t *testing.T, pg *sql.DB, state string) []inbox.Page {
	t.Helper()
	reader, e := inbox.Open(pg, state)
	must(t, e)
	defer reader.Close()
	read := func(q inbox.Query) inbox.Page {
		p, e := reader.Page(t.Context(), q)
		must(t, e)
		if len(p.Items) == 0 {
			t.Fatalf("empty page for %v", q)
		}
		return p
	}
	first := read(inbox.Query{Limit: 1})
	next := read(inbox.Query{Limit: 1, Cursor: *first.NextCursor})
	a, b := first.Items[0], next.Items[0]
	if a.ID != 60000 || a.AliasID != 240 || !a.Unread || !a.IsVaulted || b.ID != a.ID || b.AliasID != 234 || b.Unread || b.IsVaulted {
		t.Fatal("shared message state mismatch")
	}
	return []inbox.Page{first, next, read(inbox.Query{Scope: "vault"}), read(inbox.Query{State: "read"}), read(inbox.Query{Scope: "external", State: "unread", AccountID: 6, Q: "通知 59"})}
}

// Stream every delivery, event and viewer-state row in deterministic order.
// No mailbox, secret, cursor or digest is written to test logs.
func fingerprint(t *testing.T, pg, state *sql.DB) string {
	t.Helper()
	sum := sha256.New()
	c, e := pg.Conn(t.Context())
	must(t, e)
	defer c.Close()
	must(t, c.Raw(func(raw any) error {
		conn := raw.(*stdlib.Conn).Conn().PgConn()
		for _, row := range []struct {
			q string
			n int64
		}{
			{"SELECT * FROM accounts ORDER BY id", 6},
			{"SELECT * FROM aliases ORDER BY id", 240},
			{"SELECT * FROM archived_messages ORDER BY id", 60000},
			{"SELECT * FROM alias_messages ORDER BY message_id,alias_id", 60001},
			{"SELECT * FROM admin_sessions ORDER BY 1", 0},
			{"SELECT * FROM mail_events ORDER BY id", 60001},
		} {
			tag, e := conn.CopyTo(t.Context(), sum, "COPY ("+row.q+") TO STDOUT (FORMAT BINARY)")
			if e != nil {
				return e
			}
			if tag.RowsAffected() != row.n {
				t.Errorf("unexpected rows %s: %s", row.q, tag.String())
			}
		}
		return nil
	}))
	enc := json.NewEncoder(sum)
	for _, table := range []struct {
		name string
		n    int
	}{
		{"meta", 1}, {"read_messages", 153}, {"vault_aliases", 48}, {"short_links", 1}, {"staged_maddy_relays", 1},
	} {
		rows, e := state.Query("SELECT * FROM " + table.name + " ORDER BY 1,2")
		must(t, e)
		cols, e := rows.Columns()
		must(t, e)
		rec := make([]any, len(cols))
		dest := make([]any, len(cols))
		for i := range rec {
			dest[i] = &rec[i]
		}
		count := 0
		for rows.Next() {
			must(t, rows.Scan(dest...))
			must(t, enc.Encode(rec))
			count++
		}
		must(t, rows.Err())
		must(t, rows.Close())
		if count != table.n {
			t.Fatalf("unexpected %s count %d", table.name, count)
		}
	}
	return string(sum.Sum(nil))
}

func TestPostgresRestore(t *testing.T) {
	if os.Getenv("ICLOUD_API_BACKUP_PG_TEST") != "true" {
		t.Skip("set ICLOUD_API_BACKUP_PG_TEST=true with PostgreSQL server + client tools on PATH")
	}
	dsn := testpg.Start(t)
	o, state := seed(t)
	pg, e := store.Open(dsn + "postgres?sslmode=disable")
	must(t, e)
	defer pg.Close()
	must(t, migrations.InstallEvents(t.Context(), pg.DB()))
	_, e = state.Exec(`
 WITH RECURSIVE n(i) AS (VALUES(5) UNION ALL SELECT i+5 FROM n WHERE i<235)
 INSERT INTO vault_aliases SELECT i,'box'||i||'@example.test',1+(i-1)%6,'私人',1 FROM n;
 WITH RECURSIVE n(i) AS (VALUES(17) UNION ALL SELECT i+397 FROM n WHERE i+397<=60000)
 INSERT INTO read_messages SELECT 1+(i-1)%240,i,1 FROM n;`)
	must(t, e)
	_, e = pg.DB().Exec(`
 INSERT INTO accounts(id,name,email,imap_host,imap_port,imap_username,password_ciphertext,created_at,updated_at)
  SELECT i,'test','test'||i||'@example.test','mail.invalid',993,'test','unused',1,1 FROM generate_series(1,6) i;
 INSERT INTO aliases(id,account_id,address,api_key_hash,api_key_prefix,mailbox_uid_next,created_at,updated_at)
  SELECT i,1+(i-1)%6,'box'||i||'@example.test',int8send(i::bigint),'unused',252,1,1 FROM generate_series(1,240)i;
 INSERT INTO archived_messages(id,account_id,uid_validity,upstream_uid,created_at,internal_date,subject,from_json,synced_at,content_path,content_state)
  SELECT i,1+(i-1)%6,1,i,1800000000000000000+i/3,1800000000000000000+i,'通知 '||i,'[]',1,'shared.eml','available' FROM generate_series(1,60000)i;
 INSERT INTO alias_messages(alias_id,message_id,mailbox_uid,created_at)
  SELECT 1+(id-1)%240,id,1+(id-1)/240,created_at FROM archived_messages;
 INSERT INTO alias_messages(alias_id,message_id,mailbox_uid,created_at)
  SELECT 234,id,251,created_at FROM archived_messages WHERE id=60000;`)
	must(t, e)
	before := pages(t, pg.DB(), o.state)
	expected := fingerprint(t, pg.DB(), state)
	start := time.Now()
	receipt, e := o.run(t.Context())
	must(t, e)
	_, hash, _ := strings.Cut(receipt, "manifest-sha256=")
	sets, e := filepath.Glob(filepath.Join(o.out, "*.set"))
	must(t, e)
	if len(sets) != 1 {
		t.Fatal("missing recovery set")
	}
	set := sets[0]
	t.Log("backup", time.Since(start))
	start = time.Now()
	_, e = verify(t.Context(), set, hash, false)
	must(t, e)
	t.Log("verify", time.Since(start))
	_, e = pg.DB().Exec("UPDATE archived_messages SET subject='changed' WHERE id=60000")
	must(t, e)
	_, e = state.Exec("DELETE FROM read_messages")
	must(t, e)
	write(t, filepath.Join(o.archive, "shared.eml"), "changed")
	write(t, filepath.Join(o.keys, "master.key"), "changed")
	restore := options{restore: set, target: filepath.Join(t.TempDir(), "restored"), database: "yuond_restore_demo", local: true, digest: hash}
	bad := restore
	bad.digest = strings.Repeat("0", 64)
	if _, e = bad.run(t.Context()); e == nil {
		t.Fatal("accepted invalid receipt")
	}
	start = time.Now()
	_, e = restore.run(t.Context())
	must(t, e)
	t.Log("restore", time.Since(start))
	if _, e = restore.run(t.Context()); e == nil {
		t.Fatal("accepted existing directory")
	}
	target := restore.target
	restore.target = filepath.Join(t.TempDir(), "second")
	if _, e = restore.run(t.Context()); e == nil {
		t.Fatal("accepted existing database")
	}
	db, e := sql.Open("pgx", dsn+restore.database+"?sslmode=disable")
	must(t, e)
	defer db.Close()
	restored := filepath.Join(target, stateName)
	owner, e := inbox.OpenOwner(restored)
	must(t, e)
	defer owner.Close()
	if fingerprint(t, db, owner.DB) != expected {
		t.Fatal("archive, event or state mismatch")
	}
	if after := pages(t, db, restored); !reflect.DeepEqual(before, after) {
		t.Fatal("inbox results after restore diverged")
	}
	for path, want := range map[string]string{"keys/master.key": strings.Repeat("a", 64) + "\n", "archive/shared.eml": "Subject: Test\r\n\r\n投递"} {
		data, e := os.ReadFile(filepath.Join(target, path))
		must(t, e)
		if string(data) != want {
			t.Fatal("wrong snapshot:", path)
		}
	}
	write(t, filepath.Join(set, "archive", "shared.eml"), "changed")
	if _, e = verify(t.Context(), set, hash, false); e == nil {
		t.Fatal("tampered set accepted")
	}
}

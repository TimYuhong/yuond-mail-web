package main

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"icloud-api/internal/inbox"
	"icloud-api/internal/store"
	"icloud-api/internal/testpg"
	"icloud-api/migrations"
)

func TestCheckRejectsInvalidInput(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("ICLOUD_API_INBOX_STATE_PATH", filepath.Join(dir, "missing.db"))
	t.Setenv("ICLOUD_API_DATABASE_URL", "postgres://not-used")
	t.Setenv("ICLOUD_API_EVENTS_ENABLED", "true")
	for _, flag := range []string{"--timeout=0", "--timeout=3m", "--rows=0", "--rows=65537", "--max-pending=-1", "--max-pending=100001",
		"--min-state-free-mib=-1", "--min-archive-free-mib=17592186044416", "--max-wal-mib=17592186044416", "--dsn=secret", "secret"} {
		var b bytes.Buffer
		if status := run(t.Context(), []string{flag}, &b); status != 2 || b.Len() != 0 {
			t.Fatal("invalid argument accepted or printed")
		}
	}
	var b bytes.Buffer
	if run(t.Context(), nil, &b) != 1 || !strings.Contains(b.String(), "state_wal") || strings.Contains(b.String(), dir) {
		t.Fatal("missing WAL accepted or path leaked")
	}
	files, e := os.ReadDir(dir)
	if e != nil || len(files) > 0 {
		t.Fatal("created files during read-only check")
	}
}

func TestCheckPostgres(t *testing.T) {
	if os.Getenv("YUOND_LAB") != "true" {
		t.Skip("set YUOND_LAB=true for private PostgreSQL checks")
	}
	ctx := t.Context()
	dsn := testpg.Start(t) + "postgres?sslmode=disable"
	path := filepath.Join(t.TempDir(), "reads.db")
	archive := t.TempDir()
	t.Setenv("ICLOUD_API_MAIL_CONTENT_DIR", archive)
	t.Setenv("ICLOUD_API_INBOX_STATE_PATH", path)
	t.Setenv("ICLOUD_API_DATABASE_URL", dsn)
	t.Setenv("ICLOUD_API_EVENTS_ENABLED", "true")
	must := func(e error) {
		t.Helper()
		if e != nil {
			t.Fatal(e)
		}
	}
	writer, e := store.OpenContext(ctx, dsn)
	must(e)
	defer writer.Close()
	pg := writer.DB()
	must(inbox.PrepareEmpty(ctx, pg, path))
	state, e := inbox.OpenOwner(path)
	must(e)
	defer state.Close()
	query := func(q string) { t.Helper(); _, err := pg.ExecContext(ctx, q); must(err) }
	flags := func(q string) { t.Helper(); _, err := state.DB.ExecContext(ctx, q); must(err) }
	check := func(want string, args ...string) report {
		t.Helper()
		var buf bytes.Buffer
		code := run(ctx, args, &buf)
		for _, secret := range []string{"@", path, archive, "sensitive", "postgres://", "SELECT ", "INSERT "} {
			if strings.Contains(buf.String(), secret) {
				t.Fatal("sensitive value in report")
			}
		}
		var r report
		must(json.Unmarshal(buf.Bytes(), &r))
		if r.OK != (want == "") || r.Failure != want || (code == 0) != r.OK {
			t.Fatalf("want %q, exit %d: %+v", want, code, r)
		}
		return r
	}
	t.Setenv("ICLOUD_API_EVENTS_ENABLED", "false")
	check("")
	t.Setenv("ICLOUD_API_EVENTS_ENABLED", "true")
	check("indexes")
	must(migrations.InstallEvents(ctx, pg))
	empty := check("")
	if len(empty.OptionalIndexes) != 3 || empty.SampledAliases != 0 {
		t.Fatal("unexpected initial state")
	}
	s := empty.Storage
	if s == nil || s.StateBytes == nil || *s.StateBytes == 0 || s.WALBytes == nil || s.SHMBytes == nil {
		t.Fatal("missing live SQLite sizes")
	}
	if runtime.GOOS == "linux" {
		if s.StateFreeBytes == nil || s.ArchiveFreeBytes == nil {
			t.Fatal("missing free bytes")
		}
		check("state_space_low", "--min-state-free-mib=17592186044415")
		check("archive_space_low", "--min-archive-free-mib=17592186044415")
	}
	t.Setenv("ICLOUD_API_MAIL_CONTENT_DIR", filepath.Join(archive, "missing"))
	if check("").Storage.ArchiveFreeBytes != nil {
		t.Fatal("missing archive reported as available")
	}
	check("archive_space_unavailable", "--min-archive-free-mib=1")
	t.Setenv("ICLOUD_API_MAIL_CONTENT_DIR", archive)
	check("indexes", "--require-inbox-indexes")
	ddl, e := os.ReadFile("../../migrations/002_inbox_indexes.sql")
	must(e)
	for q := range strings.SplitSeq(string(ddl), ";") {
		if strings.TrimSpace(q) != "" {
			query(q)
		}
	}
	check("", "--require-inbox-indexes")
	query(`INSERT INTO accounts (id,name,email,imap_host,imap_port,imap_username,password_ciphertext,created_at,updated_at)
 SELECT i,'Lab '||i,'user'||i||'@example.test','mail.invalid',993,'lab','sensitive',1,1 FROM generate_series(1,2) i;
 INSERT INTO aliases (id,account_id,address,api_key_hash,api_key_prefix,mailbox_uid_next,created_at,updated_at)
 SELECT i,i,'box'||i||'@example.test',int8send(i::bigint),'unused',9,1,1 FROM generate_series(1,2) i;
 INSERT INTO archived_messages (id,account_id,uid_validity,upstream_uid,created_at,internal_date,subject,from_json,synced_at)
 SELECT i,i,1,i,1,1,'sensitive','[]',1 FROM generate_series(1,2) i;
 INSERT INTO alias_messages (alias_id,message_id,mailbox_uid,created_at) VALUES (1,1,3,1),(2,2,8,1);
 UPDATE mail_events SET attempts=1 WHERE alias_id=1;`)
	flags(`INSERT INTO vault_aliases VALUES(1,'box1@example.test',1,'sensitive',1),(3,'gone@example.test',3,'',1);
 INSERT INTO read_messages VALUES(1,1,1),(2,1,1);`)
	r := check("")
	if r.Queue.Pending != 2 || r.Queue.Retries != 1 || r.HistoricalReads != 1 || r.HistoricalVault != 1 || r.SampledReads != 2 || r.SampledVault != 2 || r.SampledAliases != 2 {
		t.Fatalf("bad counts: %+v", r)
	}
	query(`INSERT INTO mail_delivery_gaps (account_id,uid_validity,upstream_uid,reason,observed_at)
 VALUES (1,1,3,'invalid_header',1),(2,1,4,'recipient_conflict',1),(1,1,5,'unmatched',1),(1,1,6,'invalid_mime',1)`)
	if gaps := check(""); gaps.DeliveryGaps != 4 || gaps.InvalidMIME != 1 || gaps.InvalidHeaders != 1 || gaps.RoutingConflicts != 1 || gaps.UnmatchedRecipients != 1 {
		t.Fatalf("bad delivery gap counts: %+v", gaps)
	}
	check("delivery_gaps", "--require-no-gaps")
	query("DELETE FROM mail_delivery_gaps")
	check("", "--require-no-gaps")
	if !check("event_backlog", "--max-pending=1").Queue.LowerBound {
		t.Fatal("backlog overflow not marked")
	}
	if len(check("", "--rows=1").Limited) != 3 {
		t.Fatal("partial sample hidden")
	}
	query("UPDATE mail_events SET processed=true")
	check("", "--max-pending=0")
	query("ALTER TABLE alias_messages DISABLE TRIGGER mail_events_after_row")
	check("event_trigger")
	query("ALTER TABLE alias_messages ENABLE TRIGGER mail_events_after_row")
	query("DROP INDEX alias_messages_alias_uid_idx; CREATE INDEX alias_messages_alias_uid_idx ON alias_messages(alias_id,mailbox_uid ASC)")
	check("indexes")
	query("DROP INDEX alias_messages_alias_uid_idx; CREATE INDEX alias_messages_alias_uid_idx ON alias_messages(alias_id,mailbox_uid DESC)")
	flags("UPDATE vault_aliases SET account_id=2 WHERE alias_id=1")
	if check("ownership_or_uid").VaultConflicts != 1 {
		t.Fatal("wrong owner not detected")
	}
	flags("UPDATE vault_aliases SET account_id=1,address='other@example.test' WHERE alias_id=1")
	if check("ownership_or_uid").VaultConflicts != 1 {
		t.Fatal("wrong address not detected")
	}
	flags("UPDATE vault_aliases SET address='box1@example.test' WHERE alias_id=1")
	query("UPDATE aliases SET mailbox_uid_next=8 WHERE id=2")
	if check("ownership_or_uid").UIDConflicts != 1 {
		t.Fatal("UID reuse not detected")
	}
	query("UPDATE aliases SET mailbox_uid_next=9 WHERE id=2; UPDATE archived_messages SET account_id=1 WHERE id=2")
	if check("ownership_or_uid").DeliveryConflicts != 1 {
		t.Fatal("cross-account mail not detected")
	}
	query("UPDATE archived_messages SET account_id=2 WHERE id=2")
	flags("UPDATE meta SET v='0' WHERE k='seeded'")
	check("state_schema")
	flags("UPDATE meta SET v='1' WHERE k='seeded'")
	query("ALTER TABLE admin_sessions RENAME TO paused_sessions")
	check("postgres_schema")
	query("ALTER TABLE paused_sessions RENAME TO admin_sessions")
	flags("ALTER TABLE short_links RENAME TO paused_links")
	check("state_schema")
	flags("ALTER TABLE paused_links RENAME TO short_links")
	query("UPDATE schema_migrations SET version=7 WHERE id=1")
	check("postgres_schema")
	query("UPDATE schema_migrations SET version=8 WHERE id=1")
	tx, e := pg.BeginTx(ctx, nil)
	must(e)
	defer tx.Rollback()
	_, e = tx.ExecContext(ctx, "LOCK TABLE public.schema_migrations IN ACCESS EXCLUSIVE MODE")
	must(e)
	check("deadline_or_cancelled", "--timeout=1s")
	must(tx.Rollback())
	canceled, stop := context.WithCancel(ctx)
	stop()
	var out bytes.Buffer
	if run(canceled, nil, &out) != 1 || !strings.Contains(out.String(), "deadline_or_cancelled") {
		t.Fatal("did not cancel")
	}
	restored := check("", "--require-inbox-indexes")
	t.Logf("recovered in %d ms; aliases %d, reads %d, vaulted %d", restored.DurationMS, restored.SampledAliases, restored.SampledReads, restored.SampledVault)
	// Exceed each default row budget and verify that the bounded prefix is
	// explicitly identified. No real mail, secrets or databases are used.
	query(`INSERT INTO aliases (id,account_id,address,api_key_hash,api_key_prefix,mailbox_uid_next,created_at,updated_at)
 SELECT i,1,'box'||i||'@example.test',int8send(i::bigint),'unused',2,1,1 FROM generate_series(4,5003) i;
 INSERT INTO archived_messages (id,account_id,uid_validity,upstream_uid,created_at,internal_date,subject,from_json,synced_at)
 SELECT i,1,1,i,1,1,'lab','[]',1 FROM generate_series(4,5003) i;
 INSERT INTO alias_messages(alias_id,message_id,mailbox_uid,created_at)
 SELECT i,i,1,1 FROM generate_series(4,5003) i;`)
	flags(`WITH RECURSIVE batch(i) AS (SELECT 4 UNION ALL SELECT i+1 FROM batch WHERE i<5003)
 INSERT INTO vault_aliases SELECT i,'box'||i||'@example.test',1,'',1 FROM batch;
 INSERT INTO read_messages SELECT alias_id,alias_id,1 FROM vault_aliases WHERE alias_id>=4;`)
	if overflow := check("event_backlog"); overflow.Queue.Pending != 4097 || !overflow.Queue.LowerBound {
		t.Fatal("unbounded event count")
	}
	limited := check("partial_sample", "--max-pending=5000", "--require-complete")
	if limited.SampledAliases != 4096 || limited.SampledReads != 4096 || limited.SampledVault != 4096 || len(limited.Limited) != 3 {
		t.Fatal("partial sample not marked")
	}
	complete := check("", "--require-complete", "--rows=8192", "--max-pending=5000")
	if complete.SampledAliases != 5002 || complete.SampledReads != 5002 || complete.SampledVault != 5002 || complete.HistoricalReads != 1 || complete.HistoricalVault != 1 || complete.Queue.Pending != 5000 {
		t.Fatal("incorrect aggregate after increasing bounds")
	}
	t.Logf("live PostgreSQL + SQLite, 5002 aliases, 5002 read marks, 5002 vault entries; 4096-row sample %d ms, all aliases %d ms", limited.DurationMS, complete.DurationMS)
	// Grow the live WAL on this temporary writer, then verify the diagnostic
	// leaves the sidecar intact and imposes no default ceiling.
	flags("UPDATE vault_aliases SET note=hex(zeroblob(1048576)) WHERE alias_id=1")
	before, e := os.Stat(path + "-wal")
	must(e)
	high := check("wal_size_high", "--max-wal-mib=1")
	check("", "--max-pending=5000")
	after, e := os.Stat(path + "-wal")
	must(e)
	if before.Size() <= mib || before.Size() != after.Size() || *high.Storage.WALBytes != uint64(before.Size()) {
		t.Fatal("incorrect WAL sample or unexpected WAL resize")
	}
	t.Logf("live WAL %d bytes before, %d bytes after opt-in limit and default checks", before.Size(), after.Size())
	t.Setenv("ICLOUD_API_DATABASE_URL", "invalid://sensitive@host")
	check("postgres_connect")
}

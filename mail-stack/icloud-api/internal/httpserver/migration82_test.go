package httpserver

import (
	"bytes"
	"crypto/sha256"
	"database/sql"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"icloud-api/internal/domain"
	"icloud-api/internal/inbox"
	"icloud-api/internal/secure"
	"icloud-api/internal/viewer"
)

// Both historical readers come from the same frozen tree. No user-provided
// reference, service, database URL, production data or working-tree checkout.
const release66 = "15ccb5787447d29b28faea86909957d18323be30"

func run82(t *testing.T, dir string, stdin []byte, name string, args ...string) []byte {
	t.Helper()
	cmd := exec.CommandContext(t.Context(), name, args...)
	cmd.Dir, cmd.Stdin = dir, bytes.NewReader(stdin)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("%s: %v %s", filepath.Base(name), err, stderr.String())
	}
	return out
}

func legacy82(t *testing.T) (string, []byte) {
	t.Helper()
	dir := t.TempDir()
	archive := run82(t, "../../../..", nil, "git", "archive", release66+":mail-stack/icloud-api")
	run82(t, dir, archive, "tar", "-xf", "-")
	driver := contract79Read(t, "testdata/migration82/main.go")
	labMust79(t, os.WriteFile(filepath.Join(dir, "probe.go"), driver, 0600))
	bin := filepath.Join(dir, "legacy")
	run82(t, dir, nil, "go", "build", "-buildvcs=false", "-mod=readonly", "-o", bin, "probe.go")
	for _, name := range []string{"001_mail_events.sql", "002_inbox_indexes.sql"} {
		old := run82(t, "../../../..", nil, "git", "show", release66+":mail-stack/uapi-mail-viewer/migrations/"+name)
		if !bytes.Equal(old, contract79Read(t, "../../migrations/"+name)) {
			t.Fatalf("%s changed since V6.6, review upgrade and rollback", name)
		}
	}
	src := run82(t, "../../../..", nil, "git", "show", release66+":mail-stack/uapi-mail-viewer/app/db.py")
	return bin, append(src, []byte(`
import sys, hashlib
s = ReadStateStore(sys.argv[1])
mode = sys.argv[2]
pairs = {(1+(i-1)%240,i) for i in range(17,60001,397)}
if mode == 'seed':
    s.seed_old_reads(pairs)
    for i in range(5,241,5):
        s.add_vault_alias(i, f'box{i}@example.test', 1+(i-1)%6, '私用')
    s.get_or_create_short_code(239, hashlib.sha256((239).to_bytes(8,'big')).digest())
    s.save_staged_maddy_relay(1, 'test@example.test', 'mail.test', 993, 'v1.fixture')
if mode == 'updated':
    pairs.add((239,59999))
assert s.is_seeded() and s.get_all_read_pairs() == pairs
assert len(s.get_vault_alias_ids()) == 48 and s.get_vault_alias(5)['note'] == '私用'
assert len(s.list_short_link_candidates()) == 1
assert s.get_staged_maddy_relay_by_address('test@example.test')['state'] == 'ready'
s.close()
`)...)
}

// Compare public tables and sequences, including binary values and nulls. PostgreSQL
// dump order is not stable. Sort within each table under the lab's C locale.
func rows82(t *testing.T, db *sql.DB) [32]byte {
	t.Helper()
	h := sha256.New()
	tables, err := db.QueryContext(t.Context(), `SELECT quote_ident(relname), relkind='S' FROM pg_class
 WHERE relnamespace='public'::regnamespace AND relkind IN ('r','S') ORDER BY 1`)
	labMust79(t, err)
	defer tables.Close()
	for tables.Next() {
		var name string
		var sequence bool
		labMust79(t, tables.Scan(&name, &sequence))
		fmt.Fprintln(h, name)
		if sequence {
			// log_cnt is internal WAL bookkeeping, not logical sequence state.
			var last int64
			var called bool
			labMust79(t, db.QueryRowContext(t.Context(), "SELECT last_value,is_called FROM public."+name).Scan(&last, &called))
			fmt.Fprintln(h, last, called)
			continue
		}
		rows, err := db.QueryContext(t.Context(), "SELECT row_to_json(r)::text FROM public."+name+" r ORDER BY 1")
		labMust79(t, err)
		for rows.Next() {
			var row string
			labMust79(t, rows.Scan(&row))
			fmt.Fprintln(h, row)
		}
		labMust79(t, rows.Err())
		labMust79(t, rows.Close())
	}
	labMust79(t, tables.Err())
	return [32]byte(h.Sum(nil))
}

func seed82(t *testing.T, l *lab79, db *sql.DB) {
	t.Helper()
	seed79(t, db, nil, 60000)
	src := *l
	src.db = db
	viewer79Fixtures(t, &src, 60000, 0)
	// The route fixture deliberately contains a missing file. Rebuild the
	// four MIME variants' complete on-disk metadata for a healthy backup.
	viewer79SQL(t, db, `UPDATE archived_messages SET content_path='basic.eml' WHERE content_path='missing.eml';
 UPDATE aliases SET api_key_hash=sha256(int8send(id));
 UPDATE aliases SET mailbox_uid_next=252 WHERE id=233;
 SELECT setval(pg_get_serial_sequence('accounts','id'),6);
 SELECT setval(pg_get_serial_sequence('aliases','id'),240);
 SELECT setval(pg_get_serial_sequence('archived_messages','id'),60000)`)
	var fixtures map[string]string
	viewer79JSON(t, "mime", &fixtures)
	for name, content := range fixtures {
		viewer79SQL(t, db, "UPDATE archived_messages SET content_bytes=$1, content_sha256=$2 WHERE content_path=$3", len(content), fmt.Sprintf("%x", sha256.Sum256([]byte(content))), name)
	}
	viewer79SQL(t, db, string(contract79Read(t, "../../migrations/001_mail_events.sql")))
}

func delivery82(t *testing.T, l *lab79) {
	t.Helper()
	ctx := t.Context()
	account, err := l.store.GetAccount(ctx, 5)
	labMust79(t, err)
	password, err := l.cipher.Decrypt(account.PasswordCiphertext)
	if err != nil || password != "synthetic-mail-password" {
		t.Fatal("cannot read original encrypted mailbox credentials")
	}
	v2, err := l.store.GetAlias(ctx, 238)
	labMust79(t, err)
	keys, err := l.cipher.DecryptAliasCredentials(v2.ID, v2.CredentialCiphertext)
	if err != nil || !secure.HashEqual(secure.HashToken(keys.APIKey), v2.APIKeyHash) ||
		!secure.HashEqual(secure.HashToken(keys.IMAPPassword), v2.IMAPPasswordHash) ||
		!secure.HashEqual(secure.HashToken(keys.RefreshToken), v2.RefreshTokenHash) || keys.ClientID != v2.OAuthClientID {
		t.Fatal("inconsistent migrated v2 credential bundle")
	}
	aliases, err := l.store.ListEnabledAliasesByAccount(ctx, 5)
	labMust79(t, err)
	raw := contract79Read(t, filepath.Join(l.archive, "alt.eml"))
	now := time.Now().UTC()
	labMust79(t, l.store.ApplyMailboxSync(ctx, 5, account.UpdatedAt, aliases, domain.MailboxSyncResult{
		Reset: true,
		State: domain.IMAPSyncState{AccountID: 5, UIDValidity: 1, LastUID: 60001, UpdatedAt: now},
		ArchivedMessages: []domain.ArchivedMessage{{
			AccountID: 5, UIDValidity: 1, UID: 60001, InternalDate: now,
			AliasIDs: []int64{239}, RawMIME: raw, Subject: "切换后新邮件", OTP: "582174",
		}},
	}, now))
	contract79Check(t, l.db, "SELECT message_id FROM alias_messages WHERE alias_id=239 AND mailbox_uid=251", int64(60001))
	contract79Check(t, l.db, "SELECT count(*) FROM mail_events WHERE alias_id=239 AND message_id=60001 AND kind='insert'", int64(1))
}

// TestMigration82 runs V6.6 -> candidate -> V6.6 on post-upgrade data AND
// cold-restores the pre-upgrade copy independently. Never replace the live
// state with the old copy after resuming traffic.
func TestMigration82(t *testing.T) {
	if os.Getenv("YUOND_MIGRATION_82") != "true" {
		t.Skip("opt in to the historical PostgreSQL, WAL and archive migration drill")
	}
	bin, py := legacy82(t)
	dir := t.TempDir()
	cold := filepath.Join(dir, "archive")
	dump := filepath.Join(dir, "postgres.dump")
	wal := filepath.Join(dir, "reads.db")
	legacy := func(l *lab79, mode, db, archive, state string) {
		t.Helper()
		run82(t, dir, []byte(l.password), bin, db, mode, archive, l.username)
		run82(t, dir, py, "python3", "-I", "-B", "-S", "-", state, mode)
	}
	var before, state string
	var all [32]byte
	var started time.Time
	l := startLab79(t, 0, func(l *lab79) {
		legacy(l, "seed", "postgres", l.archive, l.statePath)
		db, err := sql.Open("pgx", l.pgPrefix+"postgres?sslmode=disable")
		labMust79(t, err)
		defer db.Close()
		seed82(t, l, db)
		legacy(l, "seal", "postgres", l.archive, l.statePath)
		before, all = perf79Archive(t, db), rows82(t, db)
		// Writers are stopped for the entire cross-store snapshot.
		owner, err := inbox.OpenOwner(l.statePath)
		labMust79(t, err)
		defer owner.Close()
		state = perf79State(t, owner.DB)
		start := time.Now()
		run82(t, dir, nil, "pg_dump", "--format=custom", "--file", dump, "postgres")
		perf79SQLite(t, owner.DB, wal, false)
		labMust79(t, os.CopyFS(cold, os.DirFS(l.archive)))
		t.Logf("V6.6 frozen backup: %s", time.Since(start))
		started = time.Now()
	})
	t.Logf("candidate startup through original admin login: %s", time.Since(started))
	if state != perf79State(t, l.state) {
		t.Fatal("startup modified legacy viewer data")
	}
	perf79Cursors(t, l)
	mail := l.mail + "/messages/59999"
	preview := contract79JSON[viewer.Detail](t, l.request(t, "GET", mail+contract79Query+"&preview=1", nil, 200))
	if !preview.HasHTML || preview.OTP != "582174" || !strings.Contains(preview.Text, preview.OTP) || len(preview.Attachments) != 1 || state != perf79State(t, l.state) {
		t.Fatal("preview changed data or lost body/OTP/attachment")
	}
	var code string
	labMust79(t, l.state.QueryRow("SELECT code FROM short_links WHERE alias_id=239").Scan(&code))
	l.request(t, "GET", "/html/"+code+"/messages/59999", nil, 200)
	l.request(t, "GET", mail+"/html"+contract79Query, nil, 200)
	l.request(t, "POST", l.api+"/auth/logout", nil, 204)
	if before != perf79Archive(t, l.db) || state == perf79State(t, l.state) {
		t.Fatal("unexpected changes to migrated archive or missing read state")
	}
	delivery82(t, l)
	l.close()
	started = time.Now()
	legacy(l, "updated", "postgres", l.archive, l.statePath)
	t.Logf("V6.6 reopened candidate read flags, original admin and new delivery: %s", time.Since(started))

	started = time.Now()
	db, err := sql.Open("pgx", l.pgPrefix+"postgres?sslmode=disable")
	labMust79(t, err)
	defer db.Close()
	viewer79SQL(t, db, "CREATE DATABASE rollback82")
	run82(t, dir, nil, "pg_restore", "--exit-on-error", "--single-transaction", "--dbname=rollback82", dump)
	legacy(l, "restored", "rollback82", cold, wal)
	restored, err := sql.Open("pgx", l.pgPrefix+"rollback82?sslmode=disable")
	labMust79(t, err)
	defer restored.Close()
	owner, err := inbox.OpenOwner(wal)
	labMust79(t, err)
	defer owner.Close()
	if before != perf79Archive(t, restored) || all != rows82(t, restored) || state != perf79State(t, owner.DB) {
		t.Fatal("pre-upgrade recovery mismatch")
	}
	var fixtures map[string]string
	viewer79JSON(t, "mime", &fixtures)
	for name, body := range fixtures {
		if string(contract79Read(t, filepath.Join(cold, name))) != body {
			t.Fatal("restored MIME mismatch")
		}
	}
	t.Logf("independent cold restore and verification: %s, all public PG tables and sequences, 60000 messages/60001 deliveries, 5 WAL tables, %d MIME variants", time.Since(started), len(fixtures))
}

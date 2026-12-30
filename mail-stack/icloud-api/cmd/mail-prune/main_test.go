package main

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/emersion/go-imap/v2"

	"icloud-api/internal/opsdb"
	"icloud-api/internal/relay"
	"icloud-api/internal/secure"
	"icloud-api/internal/store"
	"icloud-api/internal/testpg"
)

func fixture(t *testing.T, path, contents string) string {
	t.Helper()
	if err := os.WriteFile(path, []byte(contents), 0600); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestConfig(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("ICLOUD_API_DATABASE_CONFIG_DIR", dir)
	t.Setenv("ICLOUD_API_DATABASE_URL", "")
	t.Setenv("ICLOUD_API_MASTER_KEY", "")
	if _, err := secure.ExistingMasterKey(filepath.Join(dir, "master.key")); err == nil {
		t.Fatal("missing key accepted")
	}
	if entries, err := os.ReadDir(dir); err != nil || len(entries) != 0 {
		t.Fatal("created unexpected master key")
	}
	path := filepath.Join(dir, "credentials")
	valid := "worker\nlocal_db\n" + strings.Repeat("a", 64) + "\n" + strings.Repeat("a", 32) + "\n"
	fixture(t, path, valid)
	if dsn, err := opsdb.DatabaseURL(); err != nil || !strings.HasSuffix(dsn, "@/local_db?host=/var/run/postgresql&sslmode=disable") {
		t.Fatal("credential file mismatch")
	}
	for _, s := range []string{valid + "extra\n", valid[:len(valid)-1], "@" + valid, strings.Replace(valid, "a", "@", 1)} {
		fixture(t, path, s)
		if _, err := opsdb.DatabaseURL(); err == nil {
			t.Fatal("accepted malformed credentials")
		}
	}
}

func TestCronGuard(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("Linux only")
	}
	dir := t.TempDir()
	lock := filepath.Join(dir, "lock")
	held, err := acquire(lock)
	if held == nil || err != nil {
		t.Fatal(err)
	}
	defer held.Close()
	if f, err := acquire(lock); err != nil || f != nil {
		t.Fatal("second owner", err)
	}
	sym := filepath.Join(dir, "symlink")
	if err := os.Symlink(lock, sym); err != nil {
		t.Fatal(err)
	}
	if f, err := acquire(sym); f != nil || err == nil {
		t.Fatal("followed lock symlink")
	}
	for _, options := range []string{"--days=0", "--batch-size=-1", "--archived-uids-json=file", "--passwords-json=file", "--lock-file=foo", "--inventory-stdin=false"} {
		if err := cli(t.Context(), []string{"--inventory-stdin", options}, strings.NewReader(""), io.Discard); err == nil {
			t.Fatal("unexpected cron override", options)
		}
	}
	if _, err := fromFiles("", "", "test", false); err == nil {
		t.Fatal("missing archive manifest")
	}
}

func TestPerMailbox(t *testing.T) {
	dir := t.TempDir()
	users, err := inventory(strings.NewReader("ALICE\r\n alice \nbob\ncarol\ndave\nother\n"), "Alice,Bob,Carol,Dave")
	if err != nil || strings.Join(users, ",") != "alice,bob,carol,dave" {
		t.Fatal(users, err)
	}
	lookup, err := fromFiles(fixture(t, filepath.Join(dir, "proof"), `{"Alice":{"sync_cursors":{"42":3},"uid_validities":{"42":[2,4]},"unsafe_uids":{"42":[1,4]}},"bob":{},"carol":{}}`), fixture(t, filepath.Join(dir, "pass"), `{"ALICE":"secret1"}`), "secret2", false)
	if err != nil {
		t.Fatal(err)
	}
	calls := 0
	run := func(ctx context.Context, _ relay.Config, user, pass string, _ policy, verify evidence) (outcome, error) {
		calls++
		switch user {
		case "alice":
			p, err := verify(ctx, 42, nil)
			if err != nil || p.permits(1) || !p.permits(2) || p.permits(3) || p.permits(4) || p.permits(5) || pass != "secret1" {
				t.Fatal("wrong proof or mailbox credential")
			}
			p, err = verify(ctx, 43, nil)
			if err != nil || p.permits(2) {
				t.Fatal("different mailbox generation authorized")
			}
			return outcome{}, errors.New("synthetic login failure")
		case "bob":
			if pass != "secret2" {
				t.Fatal("missing fallback password")
			}
		default:
			t.Fatal("contacted unknown or skipped account")
		}
		return outcome{}, nil
	}
	var log strings.Builder
	err = execute(t.Context(), &log, relay.Config{}, sample, users, names("CAROL"), lookup, run)
	if err == nil || calls != 2 || !strings.Contains(log.String(), "skipped=2 failed=1") || strings.Contains(log.String(), "secret") {
		t.Fatal("incorrect aggregate or credential leak")
	}
}

func TestPostgresProof(t *testing.T) {
	if os.Getenv("ICLOUD_API_PRUNE_PG_TEST") != "true" {
		t.Skip("set ICLOUD_API_PRUNE_PG_TEST=true with PostgreSQL on PATH")
	}
	ctx := t.Context()
	dsn := testpg.Start(t) + "postgres?sslmode=disable"
	writer, err := store.OpenContext(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	t.Setenv("ICLOUD_API_DATABASE_URL", dsn)
	t.Setenv("ICLOUD_API_MASTER_KEY", strings.Repeat("00", 32))
	conn, err := opsdb.Connect(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	var ro string
	if err := conn.QueryRow(ctx, "SHOW transaction_read_only").Scan(&ro); err != nil || ro != "on" {
		t.Fatal("database session not read only")
	}
	exec := func(q string, args ...any) {
		t.Helper()
		if _, err := writer.DB().ExecContext(ctx, q, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec(`INSERT INTO accounts (id,name,email,imap_host,imap_port,imap_username,password_ciphertext,enabled,last_sync_status,last_synced_at,created_at,updated_at)
 SELECT n,'test',n||'@example.test',host,port,user_name,pass,enabled,status,synced,1,1 FROM (VALUES
 (1,'ALICE','mail.example.org',993,'',true,'ok',1),
 (2,'bob','external.example.org',993,'',true,'ok',1),
 (3,'carol','127.0.0.1',993,'',false,'ok',1),
 (4,'dave','127.0.0.1',993,'',true,'error',1),
 (5,'eli','127.0.0.1',993,'invalid',true,'ok',1),
 (6,'frank','127.0.0.1',993,'',true,'ok',1),
 (7,'frank','127.0.0.1',993,'',false,'ok',1),
 (8,'grace','192.0.2.10',993,'',true,'ok',1)) AS a(n,user_name,host,port,pass,enabled,status,synced);
 INSERT INTO imap_sync_states VALUES(1,42,4294967295,1);
 INSERT INTO aliases(id,account_id,address,api_key_hash,api_key_prefix,created_at,updated_at)
 VALUES(1,1,'test@example.test',decode(repeat('cd',32),'hex'),'a',1,1),
 (2,2,'other@example.test',decode(repeat('ab',32),'hex'),'b',1,1);
 INSERT INTO archived_messages(account_id,uid_validity,upstream_uid,content_state,created_at,internal_date,synced_at)
 SELECT a.*,1,1,1 FROM (VALUES(1,42,2,'failed'),(1,42,3,'missing'),(1,42,4,'unknown'),
 (1,42,5,'evicted'),(1,42,6,'available'),(1,41,7,'available'),(2,42,8,'available'),(1,42,4294967295,'metadata_only')) AS a;
 INSERT INTO alias_messages(alias_id,message_id,mailbox_uid,created_at)
 SELECT 1,id,6,1 FROM archived_messages WHERE account_id=1 AND uid_validity=42 AND upstream_uid=6;`)
	dir := t.TempDir()
	t.Setenv("ICLOUD_API_MAIL_CONTENT_DIR", dir)
	path := "account-1/uidv-42/uid-6.eml"
	full := filepath.Join(dir, path)
	if err := os.MkdirAll(filepath.Dir(full), 0700); err != nil {
		t.Fatal(err)
	}
	msg := "Subject: test\r\n\r\nhello\r\n"
	fixture(t, full, msg)
	exec("UPDATE archived_messages SET content_path=$1,content_bytes=$2,content_sha256=$3 WHERE upstream_uid=6", path, len(msg), fmt.Sprintf("%x", sha256.Sum256([]byte(msg))))
	cipher, _ := secure.NewCipher(make([]byte, 32))
	enc, err := cipher.Encrypt("synthetic-account")
	if err != nil {
		t.Fatal(err)
	}
	exec("UPDATE accounts SET password_ciphertext=$1 WHERE id=1", enc)

	cfg := relay.Config{Host: "127.0.0.1", SNI: "mail.example.org", Port: 993, Password: "unused"}
	lookup, err := discover(ctx, conn, cfg, []string{"alice", "bob", "carol", "dave", "eli", "frank", "grace", "unknown"})
	if err != nil {
		t.Fatal(err)
	}
	for _, user := range []string{"bob", "carol", "dave", "frank", "grace"} {
		if _, verify, err := lookup(user); verify != nil || err != nil {
			t.Fatal("permitted ineligible", user)
		}
	}
	if _, verify, err := lookup("unknown"); verify != nil || !errors.Is(err, errUnmapped) {
		t.Fatal("unknown mailbox misclassified")
	}
	other, err := discover(ctx, conn, relay.Config{Host: "other.local", SNI: "custom.local", Port: 993}, []string{"alice", "eli"})
	if err != nil {
		t.Fatal(err)
	}
	for _, user := range []string{"alice", "eli"} {
		if _, verify, err := other(user); verify != nil || err != nil {
			t.Fatal("accepted unconfigured host", user)
		}
	}
	if _, _, err := lookup("eli"); err == nil {
		t.Fatal("invalid ciphertext ignored")
	}
	pw, check, err := lookup("alice")
	if err != nil || pw != "synthetic-account" || check == nil {
		t.Fatal("credential mismatch")
	}
	ids := []imap.UID{1, 2, 3, 4, 5, 6, 7, 8, 4294967295}
	p, err := check(ctx, 42, ids)
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range ids {
		if p.permits(id) != (id == 6) {
			t.Fatal("misclassified UID", id)
		}
	}
	if _, err = check(ctx, 41, ids); !errors.Is(err, errChanged) {
		t.Fatal("generation mismatch ignored")
	}
	result, err, wire := (peer{matches: " 1 2 3 4 5 6 7 8"}).run(t, sample, check)
	if err != nil || result.deleted != 1 || result.retained != 7 {
		t.Fatalf("wire mismatch %+v %v %s", result, err, wire)
	}
	assertProtected := func(why string) {
		t.Helper()
		p, err := check(ctx, 42, ids)
		if err != nil || p.permits(6) {
			t.Fatalf("failed to protect %s: %+v %v", why, p, err)
		}
	}
	exec("INSERT INTO mail_delivery_gaps VALUES(1,42,6,'recipient_conflict',1)")
	assertProtected("conflict")
	exec("DELETE FROM mail_delivery_gaps")
	exec("UPDATE archived_messages SET body_truncated=true WHERE upstream_uid=6")
	assertProtected("truncated body")
	exec("UPDATE archived_messages SET body_truncated=false WHERE upstream_uid=6")
	fixture(t, full, strings.Replace(msg, "hello", "wrong", 1))
	assertProtected("tampered archive")
	if err := os.Remove(full); err != nil {
		t.Fatal(err)
	}
	assertProtected("missing archive")
	fixture(t, full, msg)
	exec("INSERT INTO alias_messages(alias_id,message_id,mailbox_uid,created_at) SELECT 2,id,6,1 FROM archived_messages WHERE upstream_uid=6")
	assertProtected("cross-account alias")
	exec("DELETE FROM alias_messages")
	assertProtected("missing alias")
	exec("DELETE FROM imap_sync_states")
	if _, err = check(ctx, 42, ids); !errors.Is(err, errChanged) {
		t.Fatal("no sync generation")
	}
	exec("INSERT INTO imap_sync_states VALUES(1,42,5,1)")
	exec("UPDATE accounts SET enabled=false WHERE id=1")
	if _, err = check(ctx, 42, ids); !errors.Is(err, errChanged) {
		t.Fatal("health change ignored")
	}
}

func TestPartialFailure(t *testing.T) {
	for _, err := range []error{errChanged, errProof} {
		calls := 0
		source := func(string) (string, evidence, error) { return "secret", fixed, nil }
		run := func(context.Context, relay.Config, string, string, policy, evidence) (outcome, error) {
			calls++
			if calls == 1 {
				return outcome{}, err
			}
			return outcome{}, nil
		}
		got := execute(t.Context(), io.Discard, relay.Config{}, sample, []string{"a", "b"}, nil, source, run)
		if err == errChanged && (got != nil || calls != 2) || err == errProof && (got == nil || calls != 1) {
			t.Fatalf("cause %v got %v calls=%d", err, got, calls)
		}
	}
}

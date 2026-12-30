package main

import (
	"icloud-api/internal/opsfs"

	"database/sql"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"icloud-api/internal/inbox"
)

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}
func write(t *testing.T, path, body string) {
	t.Helper()
	must(t, os.WriteFile(path, []byte(body), 0600))
}

func seed(t *testing.T) (options, *sql.DB) {
	t.Helper()
	t.Setenv("ICLOUD_API_MASTER_KEY", "")
	dir := t.TempDir()
	o := options{out: filepath.Join(dir, "sets"), days: 7, local: true, state: filepath.Join(dir, "reads.db"), keys: filepath.Join(dir, "keys"), archive: filepath.Join(dir, "archive")}
	must(t, os.MkdirAll(o.keys, 0700))
	must(t, os.MkdirAll(o.archive, 0700))
	write(t, filepath.Join(o.keys, "master.key"), strings.Repeat("a", 64)+"\n")
	write(t, filepath.Join(o.keys, "admin-password"), strings.Repeat("c", 48)+"\n")
	write(t, filepath.Join(o.keys, "oauth-token"), strings.Repeat("d", 64)+"\n")
	write(t, filepath.Join(o.keys, "admin-path"), "/"+strings.Repeat("b", 32)+"/admin/\n")
	write(t, filepath.Join(o.archive, "shared.eml"), "Subject: Test\r\n\r\n投递")
	empty, e := sql.Open("sqlite", ":memory:")
	must(t, e)
	defer empty.Close()
	_, e = empty.Exec(`CREATE TABLE accounts(id); CREATE TABLE aliases(id); CREATE TABLE archived_messages(id); CREATE TABLE alias_messages(id);`)
	must(t, e)
	must(t, inbox.PrepareEmpty(t.Context(), empty, o.state))
	db, e := sql.Open("sqlite", o.state)
	must(t, e)
	db.SetMaxOpenConns(1)
	t.Cleanup(func() { db.Close() })
	_, e = db.Exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
 INSERT INTO read_messages VALUES(234,60000,1);
 INSERT INTO vault_aliases VALUES(240,'box240@example.test',6,'私人',1);
 INSERT INTO short_links VALUES('ABCD1234',1,'fixture',1);
 INSERT INTO staged_maddy_relays VALUES('x@example.test',1,'mail.example.test',993,'fake',1,'version','ready');`)
	must(t, e)
	return o, db
}

func TestWALAndLease(t *testing.T) {
	o, db := seed(t)
	st, e := os.Stat(o.state + "-wal")
	must(t, e)
	if st.Size() == 0 {
		t.Fatal("no WAL")
	}
	lease, e := lock(o.state + ".writer.lock")
	must(t, e)
	if _, e = viewerLock(o.state); e == nil {
		t.Fatal("accepted second writer")
	}
	must(t, lease.Close())
	tx, e := db.Begin()
	must(t, e)
	_, e = tx.Exec("INSERT INTO read_messages VALUES(1,1,1)")
	must(t, e)
	dest := filepath.Join(t.TempDir(), stateName)
	must(t, snapshot(t.Context(), o.state, dest))
	must(t, tx.Rollback())
	owner, e := inbox.OpenOwner(dest)
	must(t, e)
	defer owner.Close()
	var count, id int
	must(t, owner.DB.QueryRow("SELECT count(*),sum(message_id) FROM read_messages").Scan(&count, &id))
	if count != 1 || id != 60000 {
		t.Fatal("WAL commit boundary lost")
	}
}

func TestFailedDumpAndRetention(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "out")
	must(t, os.Mkdir(dir, 0700))
	old := time.Now().Add(-30 * 24 * time.Hour)
	for _, name := range []string{"icloud-api-20250101-000000.sql.gz", "icloud-api-keep.sql.gz", "note", "other"} {
		p := filepath.Join(dir, name)
		write(t, p, name)
		must(t, os.Chtimes(p, old, old))
	}
	must(t, os.Symlink("other", filepath.Join(dir, "icloud-api-20240202-000000.sql.gz")))
	tools := t.TempDir()
	cmd := filepath.Join(tools, "pg_dump")
	write(t, cmd, "#!/bin/sh\necho partial\nexit 3\n")
	must(t, os.Chmod(cmd, 0700))
	t.Setenv("PATH", tools)
	t.Setenv("PGHOST", "127.0.0.1")
	t.Setenv("PGHOSTADDR", "")
	t.Setenv("PGSERVICE", "")
	t.Setenv("PGDATABASE", "test")
	o := options{out: dir, days: 7, local: true}
	lease, e := lock(filepath.Join(dir, ".backup.lock"))
	must(t, e)
	if _, e = o.run(t.Context()); e == nil || !strings.Contains(e.Error(), "lock") {
		t.Fatal("concurrent run allowed")
	}
	must(t, lease.Close())
	if _, e = o.run(t.Context()); e == nil {
		t.Fatal("published partial dump")
	}
	entries, e := os.ReadDir(dir)
	must(t, e)
	if len(entries) != 6 {
		t.Fatal("failure changed existing backups or left partial files")
	}
	must(t, expire(dir, time.Now().Add(-7*24*time.Hour)))
	entries, e = os.ReadDir(dir)
	must(t, e)
	if len(entries) != 5 {
		t.Fatalf("unexpected retention %v", entries)
	}
	write(t, filepath.Join(dir, "existing"), "original")
	if publish(filepath.Join(dir, "note"), filepath.Join(dir, "existing")) == nil {
		t.Fatal("overwrote destination")
	}
}

func TestUnsafeInput(t *testing.T) {
	dir := t.TempDir()
	o, _ := seed(t)
	if opsfs.Disjoint(dir, o.archive, filepath.Join(o.archive, "keys")) == nil {
		t.Fatal("included secrets in archive")
	}
	if opsfs.Disjoint(filepath.Join(o.archive, "out"), o.archive) == nil {
		t.Fatal("recursive output")
	}
	must(t, os.Symlink(o.state, filepath.Join(o.archive, "link")))
	if copyTree(t.Context(), o.archive, dir) == nil {
		t.Fatal("followed symlink")
	}
	must(t, os.Remove(filepath.Join(o.archive, "link")))
	must(t, os.Link(o.state, filepath.Join(o.archive, "hardlink")))
	if copyTree(t.Context(), o.archive, t.TempDir()) == nil {
		t.Fatal("accepted hardlink")
	}
	if checkKeys(o.keys) != nil {
		t.Fatal("valid keys rejected")
	}
	must(t, os.Remove(filepath.Join(o.keys, "master.key")))
	if checkKeys(o.keys) == nil {
		t.Fatal("generated key during verification")
	}
}

func FuzzRestoreSelection(f *testing.F) {
	for _, name := range []string{"postgres", "yuond_restore_a", "postgres://x", "x=1", "yuond_restore_a;", "yuond_restore_", "yuond_restore_测试"} {
		f.Add(name)
	}
	f.Fuzz(func(t *testing.T, name string) {
		if !restoreDB.MatchString(name) {
			return
		}
		if len(name) > 63 || len(name) <= len("yuond_restore_") || !strings.HasPrefix(name, "yuond_restore_") {
			t.Fatal("unsafe database name")
		}
		for _, r := range name {
			if !((r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '_') {
				t.Fatal("not a single local identifier")
			}
		}
	})
}

func TestCheckpointed(t *testing.T) {
	o, db := seed(t)
	must(t, db.Close())
	dest := filepath.Join(t.TempDir(), stateName)
	must(t, snapshot(t.Context(), o.state, dest))
	must(t, validateState(t.Context(), dest))
	for _, suffix := range []string{"-wal", "-shm"} {
		if _, e := os.Lstat(o.state + suffix); !os.IsNotExist(e) {
			t.Fatal("created sidecar on clean stopped source", suffix)
		}
	}
}

func TestComposeDump(t *testing.T) {
	// Check the original SQL/gzip convention and credentials transport without a daemon.
	tools := t.TempDir()
	t.Setenv("PATH", tools+":"+os.Getenv("PATH"))
	t.Setenv("ICLOUD_API_INSTALLATION_STATE_DIR", tools)
	t.Setenv("ICLOUD_API_DATABASE_CONFIG_DIR", tools)
	for name, script := range map[string]string{
		"docker": `test "$1" = exec && test "$2" = fixture
shift 2
exec "$@"`,
		"pg_dump": `test "$*" = "--no-password -h /var/run/postgresql -U app -d archive --no-owner --no-privileges"
test "$PGPASSWORD" = "$(sed -n 3p "$ICLOUD_API_DATABASE_CONFIG_DIR/credentials")"
echo "SELECT 1;"`,
	} {
		path := filepath.Join(tools, name)
		write(t, path, "#!/bin/sh\nset -eu\n"+script+"\n")
		must(t, os.Chmod(path, 0700))
	}
	file := filepath.Join(tools, "credentials")
	opts := options{out: filepath.Join(t.TempDir(), "out"), container: "fixture", days: 7}
	write(t, file, "app\narchive\ninvalid\nunused\n")
	if _, e := opts.run(t.Context()); e == nil {
		t.Fatal("malformed credentials accepted")
	}
	write(t, file, "app\narchive\n"+strings.Repeat("a", 64)+"\n"+strings.Repeat("b", 32)+"\n")
	lease, e := lock(filepath.Join(tools, "restore.lock"))
	must(t, e)
	if _, e = opts.run(t.Context()); e == nil {
		t.Fatal("ignored maintenance lock")
	}
	must(t, lease.Close())
	_, e = opts.run(t.Context())
	must(t, e)
	paths, e := filepath.Glob(filepath.Join(opts.out, "icloud-api-*.sql.gz"))
	must(t, e)
	if len(paths) != 1 || checkDump(paths[0]) != nil {
		t.Fatal("standalone dump missing or corrupt")
	}
}

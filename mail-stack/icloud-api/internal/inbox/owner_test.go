//go:build linux

package inbox

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestOwnerLeaseAndCrash(t *testing.T) {
	// Exit while a transaction is still open. No transaction cleanup or
	// graceful shutdown should be necessary for the next writer to take over.
	if os.Getenv("YUOND_CRASH_FIXTURE") == "writer" {
		o, e := OpenOwner("test.db")
		if e != nil {
			t.Fatal(e)
		}
		execSQL(t, o.DB, "INSERT INTO read_messages VALUES(1,10,1)")
		tx, e := o.DB.Begin()
		if e != nil {
			t.Fatal(e)
		}
		if _, e = tx.Exec("INSERT INTO read_messages VALUES(2,10,1)"); e != nil {
			t.Fatal(e)
		}
		os.Exit(42)
	}
	path := filepath.Join(t.TempDir(), "test.db")
	if _, err := OpenOwner(path); err == nil {
		t.Fatal("created missing db")
	}
	db := writerDB(t, path)
	execSQL(t, db, flagSchema+`ALTER TABLE vault_aliases ADD COLUMN note TEXT;
 ALTER TABLE vault_aliases ADD COLUMN created_at INTEGER;
 CREATE TABLE meta(k TEXT PRIMARY KEY,v TEXT);
 CREATE TABLE short_links(code TEXT PRIMARY KEY,alias_id INTEGER,api_key_hash_hex TEXT,created_at INTEGER,UNIQUE(alias_id,api_key_hash_hex));
 CREATE TABLE staged_maddy_relays(address TEXT PRIMARY KEY,account_id INTEGER,imap_host TEXT,imap_port INTEGER,password_ciphertext TEXT,created_at INTEGER,version TEXT,state TEXT);`)
	if _, err := OpenOwner(path); err == nil {
		t.Fatal("accepted unseeded state")
	}
	execSQL(t, db, "INSERT INTO meta VALUES('seeded','1')")
	db.Close()
	o, e := OpenOwner(path)
	if e != nil {
		t.Fatal(e)
	}
	if second, e := OpenOwner(path); e == nil {
		second.Close()
		t.Fatal("second writer")
	}
	if e = o.Close(); e != nil {
		t.Fatal(e)
	}
	exe, e := os.Executable()
	if e != nil {
		t.Fatal(e)
	}
	cmd := exec.Command(exe, "-test.run=^TestOwnerLeaseAndCrash$")
	cmd.Dir = filepath.Dir(path)
	cmd.Env = append(os.Environ(), "YUOND_CRASH_FIXTURE=writer")
	out, e := cmd.CombinedOutput()
	if failed, ok := e.(*exec.ExitError); !ok || failed.ExitCode() != 42 {
		t.Fatalf("crash fixture %v: %s", e, out)
	}
	o, e = OpenOwner(path)
	if e != nil {
		t.Fatal(e)
	}
	defer o.Close()
	r, e := openState(path)
	if e != nil {
		t.Fatal(e)
	}
	defer r.Close()
	var count, alias int
	if e = r.QueryRow("SELECT count(*),sum(alias_id) FROM read_messages").Scan(&count, &alias); e != nil || count != 1 || alias != 1 {
		t.Fatalf("partial commit after crash %v %d %d", e, count, alias)
	}
	if _, e = r.Exec("DELETE FROM read_messages"); e == nil {
		t.Fatal("query-only reader accepted write")
	}
}

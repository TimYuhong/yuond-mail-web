package inbox

import (
	"database/sql"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"testing"
)

// The bootstrap decision uses portable EXISTS queries. Exercise every
// occupancy subset independently; the cutover test repeats this on real PG.
func TestBootstrapNeverReplacesMailState(t *testing.T) {
	db, e := sql.Open("sqlite", ":memory:")
	if e != nil {
		t.Fatal(e)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	tables := []string{"accounts", "aliases", "archived_messages", "alias_messages"}
	run := func(q string) {
		t.Helper()
		if _, e := db.Exec(q); e != nil {
			t.Fatal(e)
		}
	}
	for _, table := range tables {
		run("CREATE TABLE " + table + "(id INTEGER)")
	}
	path := filepath.Join(t.TempDir(), "viewer.db")
	for mask := 1; mask < 1<<len(tables); mask++ {
		for i, table := range tables {
			run("DELETE FROM " + table)
			if mask&(1<<i) != 0 {
				run("INSERT INTO " + table + " VALUES(1)")
			}
		}
		if e := PrepareEmpty(t.Context(), db, path); e == nil {
			t.Fatalf("seeded occupied subset %04b", mask)
		}
		if _, e := os.Lstat(path); !os.IsNotExist(e) {
			t.Fatalf("wrote file %04b", mask)
		}
	}
	for _, table := range tables {
		run("DELETE FROM " + table)
	}
	for _, s := range []string{"-shm", "-wal", "-journal", ".writer.lock"} {
		if e := os.WriteFile(path+s, []byte("stale"), 0600); e != nil {
			t.Fatal(e)
		}
		if e := PrepareEmpty(t.Context(), db, path); e == nil {
			t.Fatalf("ignored %s", s)
		}
		if e := os.Remove(path + s); e != nil {
			t.Fatal(e)
		}
	}
	// Competing publishers can observe the winning file, never replace it.
	var workers sync.WaitGroup
	for range 8 {
		workers.Go(func() {
			if err := PrepareEmpty(t.Context(), db, path); err != nil && !os.IsExist(err) {
				t.Error(err)
			}
		})
	}
	workers.Wait()
	st, e := os.Stat(path)
	if e != nil || st.Size() == 0 || st.Mode().Perm()&0077 != 0 {
		t.Fatalf("private published database: %v %v", st, e)
	}
	if runtime.GOOS != "linux" {
		return
	}
	owner, e := OpenOwner(path)
	if e != nil {
		t.Fatal(e)
	}
	defer owner.Close()
	if _, e := owner.DB.Exec("INSERT INTO read_messages VALUES(1,1,42)"); e != nil {
		t.Fatal(e)
	}
	if e := PrepareEmpty(t.Context(), db, path); e != nil {
		t.Fatal(e)
	}
	if now, e := os.Stat(path); e != nil || !os.SameFile(st, now) {
		t.Fatal("bootstrap replaced inode")
	}
	if other, e := OpenOwner(path); e == nil {
		other.Close()
		t.Fatal("second WAL writer")
	}
	var n int
	if e := owner.DB.QueryRow("SELECT read_at FROM read_messages").Scan(&n); e != nil || n != 42 {
		t.Fatal("existing state lost")
	}
}

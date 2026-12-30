package inbox

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
)

// PrepareEmpty is only for a new installation. An existing archive requires
// its original state file, even if it has no unread deliveries. Never seed an
// empty replacement over a missing bind mount or an incomplete restore.
func PrepareEmpty(ctx context.Context, pg *sql.DB, path string) error {
	if !filepath.IsAbs(path) {
		return errors.New("expected absolute state path")
	}
	if _, err := os.Lstat(path); !os.IsNotExist(err) {
		return err
	}
	for _, suffix := range []string{"-wal", "-shm", "-journal", ".writer.lock"} {
		if _, e := os.Lstat(path + suffix); !os.IsNotExist(e) {
			return errors.New("orphan viewer state files: restore original volume")
		}
	}
	var used bool
	if err := pg.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM accounts)
 OR EXISTS(SELECT 1 FROM aliases) OR EXISTS(SELECT 1 FROM archived_messages)
 OR EXISTS(SELECT 1 FROM alias_messages)`).Scan(&used); err != nil {
		return err
	}
	if used {
		return errors.New("nonempty mail store: restore the viewer WAL and state directory")
	}
	dir := filepath.Dir(path)
	f, e := os.CreateTemp(dir, ".viewer-init-*")
	if e != nil {
		return e
	}
	tmp := f.Name()
	defer os.Remove(tmp)
	if e = f.Close(); e != nil {
		return e
	}
	if e = createState(ctx, tmp); e != nil {
		return fmt.Errorf("create viewer database: %w", e)
	}
	// Atomic publish, without replacing a competing initializer's file.
	if e = os.Link(tmp, path); e != nil {
		return e
	}
	d, e := os.Open(dir)
	if e != nil {
		return e
	}
	defer d.Close()
	return d.Sync()
}
func createState(ctx context.Context, path string) (err error) {
	u := url.URL{Scheme: "file", Path: path, RawQuery: "mode=rw&_pragma=synchronous(FULL)"}
	db, e := sql.Open("sqlite", u.String())
	if e != nil {
		return e
	}
	db.SetMaxOpenConns(1)
	defer func() { err = errors.Join(err, db.Close()) }()
	var mode string
	if e = db.QueryRowContext(ctx, "PRAGMA journal_mode=WAL").Scan(&mode); e != nil || mode != "wal" {
		return errors.New("WAL unavailable")
	}
	tx, e := db.BeginTx(ctx, nil)
	if e != nil {
		return e
	}
	defer tx.Rollback()
	if _, e = tx.ExecContext(ctx, initialState); e != nil {
		return e
	}
	if e = tx.Commit(); e != nil {
		return e
	}
	if e = verifyWriter(db); e != nil {
		return e
	}
	var busy, logs, written int
	if e = db.QueryRowContext(ctx, "PRAGMA wal_checkpoint(TRUNCATE)").Scan(&busy, &logs, &written); e != nil {
		return e
	}
	if busy != 0 || logs != written {
		return errors.New("incomplete initial checkpoint")
	}
	return nil
}

// Same table keys and indexes as the last dual-runtime release.
const initialState = `
 CREATE TABLE read_messages(alias_id INTEGER NOT NULL,message_id INTEGER NOT NULL,read_at INTEGER NOT NULL,PRIMARY KEY(alias_id,message_id));
 CREATE TABLE meta(k TEXT PRIMARY KEY,v TEXT NOT NULL);
 CREATE TABLE short_links(code TEXT PRIMARY KEY,alias_id INTEGER NOT NULL,api_key_hash_hex TEXT NOT NULL,created_at INTEGER NOT NULL);
 CREATE UNIQUE INDEX idx_short_links_alias_key ON short_links(alias_id,api_key_hash_hex);
 CREATE TABLE vault_aliases(alias_id INTEGER PRIMARY KEY,address TEXT NOT NULL,account_id INTEGER NOT NULL,note TEXT NOT NULL DEFAULT '',created_at INTEGER NOT NULL);
 CREATE INDEX idx_vault_aliases_account_id ON vault_aliases(account_id);
 CREATE TABLE staged_maddy_relays(address TEXT PRIMARY KEY,account_id INTEGER NOT NULL,imap_host TEXT NOT NULL,imap_port INTEGER NOT NULL,password_ciphertext TEXT NOT NULL,created_at INTEGER NOT NULL,version TEXT NOT NULL DEFAULT '',state TEXT NOT NULL DEFAULT 'ready');
 CREATE UNIQUE INDEX staged_maddy_relays_address_uq ON staged_maddy_relays(lower(address));
 CREATE INDEX idx_staged_maddy_relays_account_id ON staged_maddy_relays(account_id);
 INSERT INTO meta(k,v) VALUES('seeded','1');
`

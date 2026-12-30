package inbox

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// Owner runs only after the existing read-state writer has been stopped.
// The live database is never replaced, copied, seeded or silently recreated.
type Owner struct {
	DB    *sql.DB
	lease *os.File
}

func (o *Owner) Close() error {
	return errors.Join(o.DB.Close(), o.lease.Close())
}

func OpenOwner(path string) (*Owner, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	st, err := os.Lstat(abs)
	if err != nil || !st.Mode().IsRegular() || st.Size() == 0 {
		return nil, errors.New("expected existing viewer database")
	}
	lease, err := claimState(abs)
	if err != nil {
		return nil, err
	}
	u := url.URL{Scheme: "file", Path: filepath.ToSlash(abs), RawQuery: "mode=rw&_pragma=busy_timeout(5000)&_pragma=synchronous(NORMAL)&_txlock=immediate"}
	db, err := sql.Open("sqlite", u.String())
	if err != nil {
		lease.Close()
		return nil, err
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	owner := &Owner{db, lease}
	if err = verifyWriter(db); err != nil {
		owner.Close()
		return nil, fmt.Errorf("check viewer handover: %w", err)
	}
	return owner, nil
}

func verifyWriter(db *sql.DB) error {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := VerifyStateSchema(ctx, db); err != nil {
		return err
	}
	// Acquire a real write transaction and roll it back before enabling routes.
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	return tx.Rollback()
}

// VerifyStateSchema checks the live viewer schema without acquiring a second write lease.
func VerifyStateSchema(ctx context.Context, db *sql.DB) error {
	var mode, seed string
	if err := db.QueryRowContext(ctx, "PRAGMA journal_mode").Scan(&mode); err != nil || !strings.EqualFold(mode, "wal") {
		return errors.New("viewer requires WAL")
	}
	if err := db.QueryRowContext(ctx, "SELECT v FROM meta WHERE k='seeded'").Scan(&seed); err != nil || seed != "1" {
		return errors.New("unseeded viewer state")
	}
	for _, query := range []string{
		"SELECT alias_id,message_id,read_at FROM read_messages LIMIT 0",
		"SELECT alias_id,address,account_id,note,created_at FROM vault_aliases LIMIT 0",
		"SELECT code,alias_id,api_key_hash_hex,created_at FROM short_links LIMIT 0",
		"SELECT address,account_id,imap_host,imap_port,password_ciphertext,created_at,version,state FROM staged_maddy_relays LIMIT 0",
	} {
		rows, e := db.QueryContext(ctx, query)
		if e != nil {
			return e
		}
		if e = rows.Close(); e != nil {
			return e
		}
	}
	var schema int
	if err := db.QueryRowContext(ctx, "SELECT count(*) FROM pragma_table_info('staged_maddy_relays') WHERE name='address' AND pk=1").Scan(&schema); err != nil || schema != 1 {
		return errors.New("incomplete staged relay migration")
	}
	return nil
}

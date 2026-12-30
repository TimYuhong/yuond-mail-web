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

	_ "modernc.org/sqlite"
)

// No migration, seed, immutable snapshot or read-write fallback. mode=ro
// follows commits by the active WAL writer; query_only protects each connection.
func openState(path string) (*sql.DB, error) {
	return OpenReadState(context.Background(), path)
}

// OpenReadState opens an existing live WAL for read-only services and inspection.
func OpenReadState(ctx context.Context, path string) (*sql.DB, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	// A single-file bind mount can silently show the last checkpoint only.
	// Check before SQLite opens the file, since a writable parent directory
	// could otherwise let SQLite create unrelated sidecars there.
	for _, suffix := range []string{"", "-wal", "-shm"} {
		info, err := os.Lstat(abs + suffix)
		if err != nil {
			return nil, fmt.Errorf("mount the live SQLite state directory including WAL and SHM: %w", err)
		}
		// A truncated WAL can be empty immediately after a checkpoint.
		if !info.Mode().IsRegular() || (suffix == "" && info.Size() == 0) {
			return nil, errors.New("expected regular SQLite state, WAL and SHM files")
		}
	}
	u := url.URL{Scheme: "file", Path: filepath.ToSlash(abs), RawQuery: "mode=ro&_pragma=query_only(1)&_pragma=busy_timeout(5000)"}
	db, err := sql.Open("sqlite", u.String())
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(4)
	db.SetMaxIdleConns(4)
	if err := verifyState(ctx, db); err != nil {
		db.Close()
		return nil, fmt.Errorf("verify inbox state: %w", err)
	}
	return db, nil
}

func verifyState(ctx context.Context, db *sql.DB) error {
	var journal string
	if err := db.QueryRowContext(ctx, "PRAGMA journal_mode").Scan(&journal); err != nil {
		return err
	}
	if journal != "wal" {
		return errors.New("the inbox state database must already use WAL")
	}
	// Verify both schemas before serving any request, even for empty archives.
	rows, err := db.QueryContext(ctx, `SELECT r.alias_id, r.message_id, v.alias_id, v.account_id, v.address
        FROM read_messages r, vault_aliases v LIMIT 0`)
	if err != nil {
		return err
	}
	return rows.Close()
}

type pair struct{ aliasID, id int64 }
type selection struct {
	aliases []int64
	pairs   []pair
}

// Only complete, bounded sets may restrict the archive SQL. A 257th flag
// means the remaining deliveries must be checked as an unbounded keyset scan.
func (r *Reader) filters(ctx context.Context, q Query) (selection, bool, error) {
	var s selection
	if q.Scope == "vault" {
		ids, err := r.state.QueryContext(ctx, `SELECT alias_id FROM vault_aliases WHERE alias_id > 0 ORDER BY alias_id LIMIT ?`, smallSet+1)
		if err != nil {
			return s, false, err
		}
		defer ids.Close()
		for ids.Next() {
			var id int64
			if err := ids.Scan(&id); err != nil {
				return s, false, err
			}
			s.aliases = append(s.aliases, id)
		}
		if err := ids.Err(); err != nil {
			return s, false, err
		}
		if len(s.aliases) == 0 {
			return s, true, nil
		}
		if len(s.aliases) > smallSet {
			s.aliases = nil
		}
	}
	if q.State == "read" {
		// Apply a complete vault selection before the lookahead. Otherwise
		// unrelated flags can force a full archive walk for a sparse vault.
		query := "SELECT alias_id,message_id FROM read_messages WHERE (alias_id,message_id)>(0,0)"
		args := make([]any, 0, len(s.aliases)+1)
		if len(s.aliases) > 0 {
			query += " AND alias_id IN (" + strings.TrimSuffix(strings.Repeat("?,", len(s.aliases)), ",") + ")"
			for _, id := range s.aliases {
				args = append(args, id)
			}
		}
		pairs, err := r.state.QueryContext(ctx, query+" ORDER BY alias_id,message_id LIMIT ?", append(args, smallSet+1)...)
		if err != nil {
			return s, false, err
		}
		defer pairs.Close()
		for pairs.Next() {
			var p pair
			if err := pairs.Scan(&p.aliasID, &p.id); err != nil {
				return s, false, err
			}
			s.pairs = append(s.pairs, p)
		}
		if err := pairs.Err(); err != nil {
			return s, false, err
		}
		if len(s.pairs) > smallSet {
			s.pairs = nil
			return s, false, nil
		}
		s.aliases = nil // The complete pairs already restrict the recipients.
		if len(s.pairs) == 0 {
			return s, true, nil
		}
	}
	return s, false, nil
}

// Check the exact delivery, never the message ID alone. The explicit ordinal
// keeps each result attached to its row regardless of SQLite's join order.
func flags(ctx context.Context, state rowSource, batch []delivery) error {
	var values strings.Builder
	args := make([]any, 0, 2*len(batch))
	for i, d := range batch {
		if i > 0 {
			values.WriteByte(',')
		}
		fmt.Fprintf(&values, "(%d,?,?)", i)
		args = append(args, d.aliasID, d.id)
	}
	rows, err := state.QueryContext(ctx, `WITH target(i,alias_id,message_id) AS (VALUES `+values.String()+`)
        SELECT t.i, r.message_id IS NOT NULL,v.account_id,v.address
        FROM target t
        LEFT JOIN read_messages r ON r.alias_id=t.alias_id AND r.message_id=t.message_id
        LEFT JOIN vault_aliases v ON v.alias_id=t.alias_id`, args...)
	if err != nil {
		return err
	}
	defer rows.Close()
	n := 0
	for rows.Next() {
		var i int
		var read bool
		var account sql.NullInt64
		var address sql.NullString
		if err := rows.Scan(&i, &read, &account, &address); err != nil {
			return err
		}
		d := &batch[i]
		d.read = read
		d.vaulted = account.Valid
		d.vaultAccount = account.Int64
		d.vaultAddress = address.String
		n++
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if n != len(batch) {
		return errors.New("ambiguous inbox state")
	}
	return nil
}

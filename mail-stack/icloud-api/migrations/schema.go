// Package migrations owns the original transactional event schema.
// Existing installations are checked by the consumer, never rewritten on boot.
package migrations

import (
	"context"
	"database/sql"
	_ "embed"
	"errors"
)

//go:embed 001_mail_events.sql
var events string

func InstallEvents(ctx context.Context, db *sql.DB) error {
	tx, e := db.BeginTx(ctx, nil)
	if e != nil {
		return e
	}
	defer tx.Rollback()
	if _, e = tx.ExecContext(ctx, "SET LOCAL search_path=public; SET LOCAL lock_timeout='5s'; SELECT pg_advisory_xact_lock(1498762572,7801)"); e != nil {
		return e
	}
	var table, trigger bool
	e = tx.QueryRowContext(ctx, `SELECT to_regclass('public.mail_events') IS NOT NULL,
 EXISTS(SELECT 1 FROM pg_trigger WHERE tgrelid='public.alias_messages'::regclass AND tgname='mail_events_after_row')`).Scan(&table, &trigger)
	if e != nil {
		return e
	}
	if table != trigger {
		return errors.New("partial event schema: review migration 001 before starting")
	}
	if !table {
		if _, e = tx.ExecContext(ctx, events); e != nil {
			return e
		}
	}
	return tx.Commit()
}

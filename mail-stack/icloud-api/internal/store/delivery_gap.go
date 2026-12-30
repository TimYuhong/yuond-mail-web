package store

import (
	"context"
	"database/sql"
	"fmt"
	"strings"
	"time"

	"icloud-api/internal/domain"
)

// Additive metadata keeps V7.0.0 able to read the same archive on rollback.
// Only actually observed failures belong here. Gaps in numeric UID sequences
// alone do not imply lost mail.
const deliveryGapTable = `CREATE TABLE IF NOT EXISTS mail_delivery_gaps (
 account_id BIGINT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
 uid_validity BIGINT NOT NULL CHECK(uid_validity BETWEEN 1 AND 4294967295),
 upstream_uid BIGINT NOT NULL CHECK(upstream_uid BETWEEN 1 AND 4294967295),
 reason TEXT NOT NULL CHECK(reason IN ('invalid_header','invalid_mime','unmatched','recipient_conflict')),
 observed_at BIGINT NOT NULL,
 PRIMARY KEY(account_id,uid_validity,upstream_uid))`

func (s *Store) persistDeliveryGaps(ctx context.Context, tx *sql.Tx, result domain.MailboxSyncResult, now time.Time) error {
	state := result.State
	if result.Reset {
		if _, err := s.txExecContext(ctx, tx, `DELETE FROM mail_delivery_gaps WHERE account_id=? AND uid_validity<>?`, state.AccountID, int64(state.UIDValidity)); err != nil {
			return err
		}
	}
	// A later rescan may resolve a missed delivery. Never clear evidence for
	// unrelated UIDs simply because the cursor or account status has advanced.
	if len(result.ArchivedMessages) > 0 {
		args := []any{state.AccountID, int64(state.UIDValidity)}
		for _, m := range result.ArchivedMessages {
			args = append(args, int64(m.UID))
		}
		q := `DELETE FROM mail_delivery_gaps WHERE account_id=? AND uid_validity=? AND upstream_uid IN (?` + strings.Repeat(",?", len(args)-3) + ")"
		if _, err := s.txExecContext(ctx, tx, q, args...); err != nil {
			return err
		}
	}
	if len(result.DeliveryGaps) == 0 {
		return nil
	}
	if len(result.DeliveryGaps) > 256 {
		return fmt.Errorf("delivery gap batch exceeds fetch limit")
	}
	vals := make([]string, 0, len(result.DeliveryGaps))
	args := make([]any, 0, len(result.DeliveryGaps)*5)
	for _, gap := range result.DeliveryGaps {
		vals = append(vals, "(?,?,?,?,?)")
		args = append(args, state.AccountID, int64(state.UIDValidity), int64(gap.UID), gap.Reason, timestamp(now))
	}
	q := `INSERT INTO mail_delivery_gaps(account_id,uid_validity,upstream_uid,reason,observed_at) VALUES ` + strings.Join(vals, ",") +
		` ON CONFLICT(account_id,uid_validity,upstream_uid) DO UPDATE SET reason=excluded.reason,observed_at=excluded.observed_at`
	if _, err := s.txExecContext(ctx, tx, q, args...); err != nil {
		return err
	}
	// Bound metadata even for a public catch-all flooded by unrelated mail.
	// At most one batch can overflow the per-account limit in this transaction.
	_, err := s.txExecContext(ctx, tx, `DELETE FROM mail_delivery_gaps WHERE account_id=? AND uid_validity=? AND upstream_uid IN (
 SELECT upstream_uid FROM mail_delivery_gaps WHERE account_id=? AND uid_validity=? ORDER BY upstream_uid DESC LIMIT 256 OFFSET 2048)`,
		state.AccountID, int64(state.UIDValidity), state.AccountID, int64(state.UIDValidity))
	return err
}

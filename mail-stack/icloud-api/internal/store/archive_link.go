package store

import (
	"context"
	"database/sql"
	"fmt"
)

// The account lock already serializes publication. A new link used to take
// three round trips before the outbox trigger could fire. Keep the existing
// replay check, UID allocation, insert and trigger in one PostgreSQL command.
// An exhausted UID counter must fail the transaction, not skip a delivery.
const linkArchivePostgres = `
WITH existing AS (
	SELECT 1 FROM alias_messages WHERE alias_id=$1 AND message_id=$2
), allocated AS (
	UPDATE aliases SET mailbox_uid_next=mailbox_uid_next+1
	WHERE id=$1 AND account_id=$3 AND enabled AND mailbox_uid_next<4294967295
	  AND NOT EXISTS (SELECT 1 FROM existing)
	RETURNING mailbox_uid_next-1 AS mailbox_uid
), linked AS (
	INSERT INTO alias_messages(alias_id,message_id,mailbox_uid,otp,created_at)
	SELECT $1,$2,mailbox_uid,$4,$5 FROM allocated
	RETURNING 1
)
SELECT EXISTS(SELECT 1 FROM existing), EXISTS(SELECT 1 FROM linked)`

func (s *Store) linkArchiveAliasTx(ctx context.Context, tx *sql.Tx, accountID, aliasID, archivedID int64, otp string, received int64) (bool, error) {
	if s.dialect == dialectPostgres {
		var existing, linked bool
		err := tx.QueryRowContext(ctx, linkArchivePostgres, aliasID, archivedID, accountID, otp, received).Scan(&existing, &linked)
		if err != nil {
			return false, fmt.Errorf("link archived message to alias: %w", err)
		}
		if !existing && !linked {
			return false, fmt.Errorf("allocate alias mailbox UID: %w", sql.ErrNoRows)
		}
		return linked, nil
	}

	// SQLite has no data-modifying CTEs. Keep the same transaction boundaries.
	var exists int
	err := s.txQueryRowContext(ctx, tx, `
		SELECT 1 FROM alias_messages WHERE alias_id = ? AND message_id = ?`, aliasID, archivedID,
	).Scan(&exists)
	if err == nil {
		return false, nil
	}
	if err != sql.ErrNoRows {
		return false, fmt.Errorf("check archived alias message: %w", err)
	}
	var nextUID int64
	if err := s.txQueryRowContext(ctx, tx, `
		UPDATE aliases SET mailbox_uid_next = mailbox_uid_next + 1
		WHERE id = ? AND account_id = ? AND enabled AND mailbox_uid_next < 4294967295
		RETURNING mailbox_uid_next - 1`, aliasID, accountID,
	).Scan(&nextUID); err != nil {
		return false, fmt.Errorf("allocate alias mailbox UID: %w", err)
	}
	if _, err := s.txExecContext(ctx, tx, `
		INSERT INTO alias_messages(alias_id, message_id, mailbox_uid, otp, created_at)
		VALUES(?, ?, ?, ?, ?)`, aliasID, archivedID, nextUID, otp, received,
	); err != nil {
		return false, fmt.Errorf("link archived message to alias: %w", err)
	}
	return true, nil
}

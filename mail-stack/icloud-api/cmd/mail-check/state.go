package main

import (
	"context"
	"database/sql"
	"errors"
	"strings"

	"github.com/jackc/pgx/v5"
)

type owner struct {
	account int64
	address string
}

type stateSample struct {
	vault             map[int64]owner
	aliases, messages []int64
}

func sampleState(ctx context.Context, db *sql.DB, r *report) (s stateSample, err error) {
	tx, err := db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return s, err
	}
	defer tx.Rollback()
	s.vault = make(map[int64]owner)
	rows, err := tx.QueryContext(ctx, "SELECT alias_id,account_id,address FROM vault_aliases ORDER BY alias_id DESC LIMIT ?", r.Rows+1)
	if err != nil {
		return s, err
	}
	defer rows.Close()
	for rows.Next() {
		if r.SampledVault == r.Rows {
			r.Limited = append(r.Limited, "vault")
			break
		}
		var alias int64
		var o owner
		if err = rows.Scan(&alias, &o.account, &o.address); err != nil {
			return s, err
		}
		if _, duplicate := s.vault[alias]; duplicate {
			return s, errors.New("duplicate vault row")
		}
		s.vault[alias] = o
		r.SampledVault++
	}
	if err = rows.Err(); err != nil {
		return s, err
	}
	if err = rows.Close(); err != nil {
		return s, err
	}
	reads, err := tx.QueryContext(ctx, "SELECT alias_id,message_id FROM read_messages ORDER BY alias_id DESC,message_id DESC LIMIT ?", r.Rows+1)
	if err != nil {
		return s, err
	}
	defer reads.Close()
	for reads.Next() {
		if r.SampledReads == r.Rows {
			r.Limited = append(r.Limited, "reads")
			break
		}
		var alias, message int64
		if err = reads.Scan(&alias, &message); err != nil {
			return s, err
		}
		s.aliases = append(s.aliases, alias)
		s.messages = append(s.messages, message)
		r.SampledReads++
	}
	return s, reads.Err()
}

// Unmatched read marks can outlive removed deliveries. The reader deliberately
// ignores these. A surviving vault ID for a different owner is a hard conflict.
func (s stateSample) checkArchive(ctx context.Context, tx pgx.Tx, r *report) error {
	if len(s.vault) > 0 {
		ids := make([]int64, 0, len(s.vault))
		for id := range s.vault {
			ids = append(ids, id)
		}
		rows, err := tx.Query(ctx, "SELECT id,account_id,address::text FROM public.aliases WHERE id=ANY($1::bigint[])", ids)
		if err != nil {
			return err
		}
		defer rows.Close()
		r.HistoricalVault = len(ids)
		for rows.Next() {
			var alias int64
			var o owner
			if err = rows.Scan(&alias, &o.account, &o.address); err != nil {
				return err
			}
			v := s.vault[alias]
			r.HistoricalVault--
			if v.account != o.account || !strings.EqualFold(v.address, o.address) {
				r.VaultConflicts++
			}
		}
		if err = rows.Err(); err != nil {
			return err
		}
	}
	if len(s.aliases) > 0 {
		if err := tx.QueryRow(ctx, `SELECT count(*) FROM unnest($1::bigint[],$2::bigint[]) AS r(alias_id,message_id)
    LEFT JOIN LATERAL (
      SELECT true AS present FROM public.alias_messages m
       WHERE m.alias_id=r.alias_id AND m.message_id=r.message_id LIMIT 1
    ) d ON true WHERE d.present IS NULL`,
			s.aliases, s.messages).Scan(&r.HistoricalReads); err != nil {
			return err
		}
	}
	// Inspect the highest allocated IMAP UID per sampled alias. Gaps from
	// expunges are legitimate. Reusing an allocated UID is not.
	err := tx.QueryRow(ctx, `WITH sample AS (
   SELECT id,account_id,mailbox_uid_next FROM public.aliases ORDER BY id DESC LIMIT $1
 )
 SELECT count(*),
   count(*) FILTER (WHERE a.mailbox_uid_next<=d.mailbox_uid),
   count(*) FILTER (WHERE d.message_id IS NOT NULL AND m.account_id IS DISTINCT FROM a.account_id)
 FROM sample a
 LEFT JOIN LATERAL (
   SELECT mailbox_uid,message_id FROM public.alias_messages WHERE alias_id=a.id ORDER BY mailbox_uid DESC LIMIT 1
 ) d ON true
 LEFT JOIN LATERAL (SELECT account_id FROM public.archived_messages WHERE id=d.message_id LIMIT 1) m ON true`, r.Rows).Scan(&r.SampledAliases, &r.UIDConflicts, &r.DeliveryConflicts)
	if err != nil {
		return err
	}
	if r.SampledAliases == r.Rows {
		var more bool
		if err = tx.QueryRow(ctx, "SELECT EXISTS(SELECT 1 FROM public.aliases ORDER BY id DESC OFFSET $1 LIMIT 1)", r.Rows).Scan(&more); err != nil {
			return err
		}
		if more {
			r.Limited = append(r.Limited, "aliases")
		}
	}
	return nil
}

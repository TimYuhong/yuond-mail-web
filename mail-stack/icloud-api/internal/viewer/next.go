package viewer

import (
	"context"
	"database/sql"
	"time"

	"icloud-api/internal/domain"
)

func DisplayTime(t *time.Time) string {
	if t == nil {
		return ""
	}
	return formatTS(t.UnixNano())
}

func (r *Reader) LatestCode(ctx context.Context, aid int64) (domain.OTPRecord, bool, error) {
	var empty domain.OTPRecord
	rows, e := r.archive.QueryContext(ctx, `SELECT m.subject,m.internal_date,m.content_path,am.otp FROM alias_messages am JOIN archived_messages m ON m.id=am.message_id JOIN aliases a ON a.id=am.alias_id AND a.account_id=m.account_id WHERE am.alias_id=$1 AND am.otp<>'' ORDER BY m.internal_date DESC,m.id DESC LIMIT 10`, aid)
	if e != nil {
		return empty, false, e
	}
	defer rows.Close()
	type record struct {
		subject, path, raw string
		ts                 int64
	}
	data := make([]record, 0, 10)
	for rows.Next() {
		var a record
		if e := rows.Scan(&a.subject, &a.ts, &a.path, &a.raw); e != nil {
			return empty, false, e
		}
		data = append(data, a)
	}
	if e := rows.Err(); e != nil {
		return empty, false, e
	}
	for _, a := range data {
		code, e := r.content.ListOTP(ctx, a.path, a.raw, a.subject, false)
		if e != nil {
			return empty, false, e
		}
		if code != "" {
			return domain.OTPRecord{OTP: code, Subject: a.subject, Time: time.Unix(0, a.ts)}, true, nil
		}
	}
	return empty, false, nil
}

// Use exactly the same delivery-key intersection as the external unread counter.
func (r *Reader) VaultCounts(ctx context.Context, ids []int64) (map[int64]MailCount, error) {
	result := make(map[int64]MailCount, len(ids))
	if len(ids) == 0 {
		return result, nil
	}
	tx, e := r.archive.BeginTx(ctx, &sql.TxOptions{ReadOnly: true, Isolation: sql.LevelRepeatableRead})
	if e != nil {
		return nil, e
	}
	defer tx.Rollback()
	rows, e := tx.QueryContext(ctx, `SELECT alias_id,count(*) FROM alias_messages WHERE alias_id=ANY($1::bigint[]) GROUP BY alias_id`, ids)
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	counts := make(map[int64]*aliasCount)
	for rows.Next() {
		var id int64
		var count aliasCount
		if e := rows.Scan(&id, &count.Total); e != nil {
			return nil, e
		}
		count.Unread = count.Total
		counts[id] = &count
	}
	if e := rows.Err(); e != nil {
		return nil, e
	}
	state, e := r.state.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if e != nil {
		return nil, e
	}
	defer state.Rollback()
	if e := subtractReads(ctx, tx, state, counts, true); e != nil {
		return nil, e
	}
	for id, c := range counts {
		result[id] = c.MailCount
	}
	return result, nil
}

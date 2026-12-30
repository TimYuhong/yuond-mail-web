package viewer

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"time"
)

// EventTarget re-resolves each delivery at dispatch time. Nothing private is
// copied into the asynchronous fanout, including the archive's OTP candidate.
type EventTarget struct {
	Address     string
	Account     int64
	Vault       bool
	Item        Message
	OTPDuration time.Duration
}

func (r *Reader) EventReadable(path string) bool { return r.content.IsReadable(path) }

func (r *Reader) EventMessage(ctx context.Context, alias, id int64, precise bool) (EventTarget, error) {
	var result EventTarget
	const delivery = `
        FROM alias_messages am JOIN aliases a ON am.alias_id=a.id
        JOIN accounts ac ON ac.id=a.account_id
        JOIN archived_messages m ON am.message_id=m.id AND m.account_id=ac.id
        WHERE a.enabled=TRUE AND ac.enabled=TRUE AND a.id=$1 AND m.id=$2`
	var m mailRow
	var err error
	if precise {
		err = r.archive.QueryRowContext(ctx, `SELECT CAST(a.address AS text),a.account_id,m.id,m.internal_date,
         m.subject,m.from_json,m.content_path,m.content_state,am.otp`+delivery, alias, id).Scan(
			&result.Address, &result.Account, &m.id, &m.date, &m.subject, &m.from, &m.path, &m.state, &m.rawOTP)
	} else {
		err = r.archive.QueryRowContext(ctx, "SELECT CAST(a.address AS text),a.account_id"+delivery, alias, id).Scan(&result.Address, &result.Account)
	}
	if errors.Is(err, sql.ErrNoRows) {
		return EventTarget{}, nil
	}
	if err != nil {
		return EventTarget{}, err
	}
	result.Address = strings.ToLower(result.Address)
	if !precise {
		err = r.state.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM vault_aliases WHERE alias_id=?)", alias).Scan(&result.Vault)
		if result.Vault {
			result.Address = ""
		}
		return result, err
	}
	if m.state != "available" || !r.EventReadable(m.path) {
		return EventTarget{}, nil
	}
	start := time.Now()
	otp, err := r.content.ListOTP(ctx, m.path, m.rawOTP, m.subject, true)
	if err != nil {
		return EventTarget{}, err
	}
	result.OTPDuration = time.Since(start)
	result.Item = Message{ID: id, Subject: subject(m.subject), From: sender(m.from), ReceivedAt: formatTS(m.date), ContentState: m.state, OTP: otp, Unread: true}
	return result, nil
}

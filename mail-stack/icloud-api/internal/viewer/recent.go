package viewer

import (
	"context"
	"strconv"
	"strings"
	"time"

	"icloud-api/internal/inbox"
)

const (
	recentLimit  = 50
	recentWindow = int64(5 * time.Minute)
)

type Arrival struct {
	AliasID    int64  `json:"alias_id"`
	AccountID  int64  `json:"account_id"`
	Address    string `json:"address"`
	Vaulted    bool   `json:"is_vaulted"`
	Note       string `json:"note"`
	MessageID  int64  `json:"message_id"`
	ReceivedMS int64  `json:"received_ms"`
	ArchivedMS int64  `json:"archived_ms"`
	Sender     string `json:"sender"`
	Subject    string `json:"subject"`
	OTP        string `json:"otp"`
}

type RecentResult struct {
	Items    []Arrival `json:"items"`
	More     bool      `json:"more"`
	ServerMS int64     `json:"server_ms"`
	Retry    bool      `json:"retry,omitempty"`
}

type arrivalRow struct {
	mailRow
	aliasID, accountID, created int64
	address, label              string
}

func (r *Reader) arrivalBatch(ctx context.Context, now, aid, mid int64, before *arrivalRow) ([]arrivalRow, error) {
	query := `SELECT a.id,a.account_id,CAST(a.address AS text),a.label,
        m.id,m.created_at,m.internal_date,m.subject,m.from_json,m.content_state,m.content_path,am.otp
        FROM archived_messages m JOIN alias_messages am ON am.message_id=m.id
        JOIN aliases a ON a.id=am.alias_id AND a.account_id=m.account_id
        JOIN accounts ac ON ac.id=a.account_id
        WHERE a.enabled=TRUE AND ac.enabled=TRUE AND m.created_at>$1 AND m.created_at<=$2`
	args := []any{now - recentWindow, now}
	if aid != 0 {
		query += " AND am.alias_id=$3 AND am.message_id=$4"
		args = append(args, aid, mid)
	} else {
		query += " AND m.content_state='available' AND m.content_path<>''"
		if before != nil {
			query += " AND (m.created_at,m.id,a.id)<($3,$4,$5)"
			args = append(args, before.created, before.id, before.aliasID)
		}
		query += " ORDER BY m.created_at DESC,m.id DESC,a.id DESC LIMIT " + strconv.Itoa(recentLimit+1)
	}
	rows, err := r.archive.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var result []arrivalRow
	for rows.Next() {
		var a arrivalRow
		if err := rows.Scan(&a.aliasID, &a.accountID, &a.address, &a.label, &a.id, &a.created, &a.date, &a.subject, &a.from, &a.state, &a.path, &a.rawOTP); err != nil {
			return nil, err
		}
		result = append(result, a)
	}
	return result, rows.Err()
}

type arrivalVault struct {
	accountID, created int64
	address, note      string
}

func (r *Reader) arrivalNotes(ctx context.Context, page []arrivalRow) (map[int64]arrivalVault, error) {
	ids := make([]any, len(page))
	for i, a := range page {
		ids[i] = a.aliasID
	}
	rows, err := r.state.QueryContext(ctx, `
        SELECT alias_id,account_id,address,note,created_at FROM vault_aliases WHERE alias_id IN (`+
		strings.TrimSuffix(strings.Repeat("?,", len(ids)), ",")+")", ids...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	entries := make(map[int64]arrivalVault)
	for rows.Next() {
		var id int64
		var v arrivalVault
		if err := rows.Scan(&id, &v.accountID, &v.address, &v.note, &v.created); err != nil {
			return nil, err
		}
		entries[id] = v
	}
	return entries, rows.Err()
}

func (r *Reader) Recent(ctx context.Context, aliasID, messageID int64) (RecentResult, error) {
	return r.recentAt(ctx, aliasID, messageID, func() int64 { return time.Now().UnixNano() })
}

func (r *Reader) recentAt(ctx context.Context, aid, mid int64, clock func() int64) (RecentResult, error) {
	if (aid == 0) != (mid == 0) {
		return RecentResult{}, &inbox.Error{Status: 400, Detail: "both identifiers required"}
	}
	if aid < 0 || mid < 0 {
		return RecentResult{}, &inbox.Error{Status: 400, Detail: "expected a positive alias_id and message_id"}
	}
	out := RecentResult{Items: []Arrival{}}
	start := clock()
	// Keep iterating past missing files until there is a real 51st item.
	var ready []arrivalRow
	var before *arrivalRow
	readable := map[string]bool{}
	for {
		rows, err := r.arrivalBatch(ctx, start, aid, mid, before)
		if err != nil {
			return RecentResult{}, err
		}
		for _, a := range rows {
			ok, seen := readable[a.path]
			if !seen {
				ok = strings.EqualFold(strings.TrimSpace(a.state), "available") && r.content.IsReadable(a.path)
				readable[a.path] = ok
			}
			if ok {
				ready = append(ready, a)
			} else if aid != 0 {
				return RecentResult{}, &inbox.Error{Status: 503, Detail: "archive not ready"}
			} else {
				out.Retry = true
			}
		}
		if aid != 0 || len(ready) > recentLimit || len(rows) <= recentLimit {
			break
		}
		before = &rows[len(rows)-1]
	}
	if len(ready) == 0 {
		out.ServerMS = clock() / 1e6
		return out, nil
	}
	page := ready[:min(len(ready), recentLimit)]
	notes, err := r.arrivalNotes(ctx, page)
	if err != nil {
		return RecentResult{}, err
	}
	for _, a := range page {
		v, vaulted := notes[a.aliasID]
		note := a.label
		if vaulted {
			if v.accountID != a.accountID || !strings.EqualFold(strings.TrimSpace(v.address), strings.TrimSpace(a.address)) {
				return RecentResult{}, &inbox.Error{Status: 409, Detail: "vault membership changed"}
			}
			note = v.note
		}
		otp, err := r.content.ListOTP(ctx, a.path, a.rawOTP, a.subject, true)
		if err != nil {
			return RecentResult{}, err
		}
		out.Items = append(out.Items, Arrival{AliasID: a.aliasID, AccountID: a.accountID, Address: a.address,
			Vaulted: vaulted, Note: note, MessageID: a.id, ReceivedMS: time.Unix(0, a.date).UnixMilli(),
			ArchivedMS: a.created / 1e6, Sender: sender(a.from), Subject: subject(a.subject), OTP: otp})
	}
	// Copying a code requires rechecking its complete source and exact
	// delivery after MIME parsing. A moved alias cannot fall back to a peer.
	if aid != 0 {
		latest, err := r.arrivalBatch(ctx, clock(), aid, mid, nil)
		if err != nil {
			return RecentResult{}, err
		}
		current, err := r.arrivalNotes(ctx, page)
		if err != nil {
			return RecentResult{}, err
		}
		if len(latest) != 1 || latest[0] != page[0] || len(notes) != len(current) || notes[aid] != current[aid] {
			return RecentResult{Items: []Arrival{}, ServerMS: clock() / 1e6}, nil
		}
	}
	now := clock()
	cutoff := now - recentWindow
	for i, a := range page {
		if a.created <= cutoff {
			out.Items = out.Items[:i]
			break
		}
	}
	out.ServerMS = now / 1e6
	out.More = len(ready) > recentLimit && ready[recentLimit].created > cutoff
	return out, nil
}

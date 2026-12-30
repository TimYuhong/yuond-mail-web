package viewer

import (
	"context"
	"database/sql"
	"encoding/base64"
	"errors"
	"net/url"
	"strconv"
	"strings"

	"icloud-api/internal/domain"
	"icloud-api/internal/inbox"
)

type Message struct {
	ID           int64  `json:"id"`
	Subject      string `json:"subject"`
	From         string `json:"from"`
	ReceivedAt   string `json:"received_at"`
	OTP          string `json:"otp"`
	ContentState string `json:"content_state"`
	Unread       bool   `json:"unread"`
}

type MessageList struct {
	AliasID      int64     `json:"alias_id"`
	Address      string    `json:"address"`
	Messages     []Message `json:"messages"`
	TotalCount   int64     `json:"total_count"`
	MaxMessageID int64     `json:"max_message_id"`
	// The React client distinguishes absent (legacy), null (last page)
	// and a string token (more pages) using hasOwnProperty.
	NextCursor **string `json:"next_cursor,omitempty"`
}

type Detail struct {
	ID          int64               `json:"id"`
	AliasID     int64               `json:"alias_id"`
	Address     string              `json:"address"`
	Subject     string              `json:"subject"`
	From        string              `json:"from"`
	To          string              `json:"to"`
	ReceivedAt  string              `json:"received_at"`
	OTP         string              `json:"otp"`
	HasHTML     bool                `json:"has_html"`
	Text        string              `json:"text"`
	Attachments []domain.Attachment `json:"attachments"`
	HTMLURL     string              `json:"html_url"`
	HTML        *string             `json:"html,omitempty"`
}

type MarkRead func(ctx context.Context, aliasID, messageID int64, address string) error

type mailRow struct {
	id, date                           int64
	from, subject, path, state, rawOTP string
}

func (m mailRow) cursor() string {
	return base64.URLEncoding.EncodeToString([]byte(strconv.FormatInt(m.date, 10) + ":" + strconv.FormatInt(m.id, 10)))
}

// These are two-field legacy mail cursors, not the three-field inbox keys.
func mailCursor(token string) (mailRow, bool) {
	if len(token) > 128 || strings.ContainsAny(token, "\r\n") {
		return mailRow{}, false
	}
	raw, err := base64.URLEncoding.DecodeString(token)
	if err != nil {
		return mailRow{}, false
	}
	date, id, ok := strings.Cut(string(raw), ":")
	d, e1 := strconv.ParseInt(date, 10, 64)
	i, e2 := strconv.ParseInt(id, 10, 64)
	return mailRow{id: i, date: d}, ok && e1 == nil && e2 == nil && d >= 0 && i > 0 && strconv.FormatInt(d, 10) == date && strconv.FormatInt(i, 10) == id
}

const maxMessages = 200

func listOptions(p url.Values) (paged bool, limit int, cursor string) {
	if !p.Has("cursor") && !p.Has("limit") {
		return false, maxMessages, ""
	}
	last := func(k string) string {
		if values := p[k]; len(values) > 0 {
			return strings.TrimSpace(values[len(values)-1])
		}
		return ""
	}
	n, err := strconv.Atoi(last("limit"))
	if n == 0 || err != nil && !errors.Is(err, strconv.ErrRange) {
		n = 20
	}
	return true, min(max(n, 1), maxMessages), last("cursor")
}

// One SELECT gives the alias, whole-mailbox aggregates and visible rows a
// single statement snapshot, including when the requested page is empty.
// Keep headers and paths out of the top-N sort and fetch them only for the
// requested keys. Reuse the indexed CITEXT address and alias/message keys.
const listSelection = `
WITH recipient AS (
    SELECT id, account_id, CAST(address AS text) AS address FROM aliases WHERE address=$1
), totals AS (
    SELECT COUNT(*) AS count_all, COALESCE(MAX(message_id),0) AS max_id
    FROM alias_messages WHERE alias_id=(SELECT id FROM recipient)
), page AS (
    SELECT m.id, m.internal_date, am.otp
    FROM recipient a JOIN alias_messages am ON am.alias_id=a.id
    JOIN archived_messages m ON m.id=am.message_id AND m.account_id=a.account_id`

const listProjection = `
    ORDER BY m.internal_date DESC,m.id DESC LIMIT $2
)
SELECT a.id,a.address,t.count_all,t.max_id,
       COALESCE(p.id,0),COALESCE(p.internal_date,0),COALESCE(m.subject,''),
       COALESCE(m.from_json,''),COALESCE(m.content_path,''),COALESCE(m.content_state,''),COALESCE(p.otp,'')
FROM recipient a CROSS JOIN totals t LEFT JOIN page p ON TRUE
LEFT JOIN archived_messages m ON m.id=p.id
ORDER BY p.internal_date DESC,p.id DESC`

func (r *Reader) List(ctx context.Context, address string, params url.Values) (MessageList, error) {
	addr := domain.NormalizeEmail(address)
	if addr == "" {
		return MessageList{}, &inbox.Error{Status: 400, Detail: "missing address"}
	}
	paged, limit, token := listOptions(params)
	args := []any{addr, limit + 1}
	keyset := ""
	if token != "" {
		k, ok := mailCursor(token)
		if !ok {
			// A missing alias takes precedence over malformed cursors.
			var exists bool
			if err := r.archive.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM aliases WHERE address=$1)", addr).Scan(&exists); err != nil {
				return MessageList{}, err
			}
			if !exists {
				return MessageList{}, &inbox.Error{Status: 404, Detail: "alias not found"}
			}
			return MessageList{}, &inbox.Error{Status: 400, Detail: "invalid cursor"}
		}
		keyset = " WHERE (m.internal_date,m.id)<($3,$4)"
		args = append(args, k.date, k.id)
	}

	rows, err := r.archive.QueryContext(ctx, listSelection+keyset+listProjection, args...)
	if err != nil {
		return MessageList{}, err
	}
	defer rows.Close()
	var out MessageList
	var next *string
	if paged {
		out.NextCursor = &next
	}
	var batch []mailRow
	for rows.Next() {
		var m mailRow
		if err = rows.Scan(&out.AliasID, &out.Address, &out.TotalCount, &out.MaxMessageID, &m.id, &m.date, &m.subject, &m.from, &m.path, &m.state, &m.rawOTP); err != nil {
			return MessageList{}, err
		}
		if m.id == 0 {
			continue
		}
		if len(batch) == limit {
			cursor := batch[limit-1].cursor()
			next = &cursor
			continue
		}
		batch = append(batch, m)
	}
	if err = rows.Err(); err != nil {
		return MessageList{}, err
	}
	if out.AliasID == 0 {
		return MessageList{}, &inbox.Error{Status: 404, Detail: "alias not found"}
	}
	read, err := r.readFlags(ctx, out.AliasID, batch)
	if err != nil {
		return MessageList{}, err
	}
	out.Messages = make([]Message, len(batch))
	for i, m := range batch {
		otp, err := r.content.ListOTP(ctx, m.path, m.rawOTP, m.subject, token == "" && i == 0)
		if err != nil {
			return MessageList{}, err
		}
		out.Messages[i] = Message{ID: m.id, Subject: subject(m.subject), From: sender(m.from), ReceivedAt: formatTS(m.date), OTP: otp, ContentState: m.state, Unread: !read[m.id]}
	}
	return out, nil
}

// Only ask the live SQLite owner for flags on visible deliveries. In
// particular, don't fetch the full read history of a large mailbox.
func (r *Reader) readFlags(ctx context.Context, aid int64, batch []mailRow) (map[int64]bool, error) {
	if len(batch) == 0 {
		return nil, nil
	}
	args := make([]any, len(batch)+1)
	args[0] = aid
	for i, m := range batch {
		args[i+1] = m.id
	}
	marks := "?" + strings.Repeat(",?", len(batch)-1)
	rows, err := r.state.QueryContext(ctx, "SELECT message_id FROM read_messages WHERE alias_id=? AND message_id IN ("+marks+")", args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	found := make(map[int64]bool)
	for rows.Next() {
		var id int64
		if err = rows.Scan(&id); err != nil {
			return nil, err
		}
		found[id] = true
	}
	return found, rows.Err()
}

// openDelivery resolves the exact recipient before asking the existing
// single writer to mark it. A preview never calls the writer. Failure to
// mark a normal open must not yield a successful body with stale unread state.
func (r *Reader) openDelivery(ctx context.Context, address string, id int64, preview bool, mark MarkRead) (Detail, Body, error) {
	addr := domain.NormalizeEmail(address)
	if addr == "" {
		return Detail{}, Body{}, &inbox.Error{Status: 400, Detail: "missing address"}
	}
	var d Detail
	var m mailRow
	var to string
	err := r.archive.QueryRowContext(ctx, `
        SELECT a.id,CAST(a.address AS text),m.id,m.internal_date,m.subject,m.from_json,m.to_json,m.content_path,am.otp
        FROM aliases a JOIN alias_messages am ON am.alias_id=a.id
        JOIN archived_messages m ON m.id=am.message_id AND m.account_id=a.account_id
        WHERE a.address=$1 AND am.message_id=$2`, addr, id).Scan(
		&d.AliasID, &d.Address, &d.ID, &m.date, &m.subject, &m.from, &to, &m.path, &m.rawOTP)
	if errors.Is(err, sql.ErrNoRows) {
		return Detail{}, Body{}, &inbox.Error{Status: 404, Detail: "message not found"}
	}
	if err != nil {
		return Detail{}, Body{}, err
	}
	if !preview {
		if mark == nil {
			return Detail{}, Body{}, errors.New("mail writer unavailable")
		}
		if err = mark(ctx, d.AliasID, d.ID, d.Address); err != nil {
			return Detail{}, Body{}, err
		}
	}
	body, err := r.content.Read(ctx, m.path, m.rawOTP, m.subject)
	if err != nil {
		return Detail{}, Body{}, err
	}
	d.Subject = subject(m.subject)
	d.From = sender(m.from)
	d.To = inbox.AddressList(to)
	if d.To == "" {
		d.To = d.Address
	}
	d.ReceivedAt = formatTS(m.date)
	d.HasHTML = body.HTML != ""
	d.Text = body.Text
	d.OTP = body.OTP
	d.Attachments = body.Attachments
	if d.Attachments == nil {
		d.Attachments = []domain.Attachment{}
	}
	return d, body, nil
}

func (r *Reader) Detail(ctx context.Context, address string, id int64, prefix string, preview bool, mark MarkRead) (Detail, error) {
	d, body, err := r.openDelivery(ctx, address, id, preview, mark)
	if err != nil {
		return Detail{}, err
	}
	// Match urllib.parse.quote, including slash-safe local parts.
	encoded := strings.ReplaceAll(url.QueryEscape(domain.NormalizeEmail(address)), "%2F", "/")
	d.HTMLURL = strings.TrimSuffix(prefix, "/") + "/messages/" + strconv.FormatInt(d.ID, 10) + "/html?address=" + strings.ReplaceAll(encoded, "+", "%20")
	if preview {
		html := body.Document()
		d.HTML = &html
	}
	return d, nil
}

func (r *Reader) HTML(ctx context.Context, address string, id int64, mark MarkRead) (string, error) {
	_, body, err := r.openDelivery(ctx, address, id, false, mark)
	if err != nil {
		return "", err
	}
	return body.Document(), nil
}

// AlreadyRead probes the live exact delivery at open time, never a cached
// aggregate. The writer uses INSERT OR IGNORE, so an existing row, including
// its original read_at, survives repeated opens unchanged.
func (r *Reader) AlreadyRead(ctx context.Context, aliasID, id int64) (bool, error) {
	var exists bool
	err := r.state.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM read_messages WHERE alias_id=? AND message_id=?)", aliasID, id).Scan(&exists)
	return exists, err
}

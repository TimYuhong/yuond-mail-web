package inbox

import (
	"context"
	"database/sql"
	"strconv"
	"strings"
	"unicode/utf8"
)

const projection = `
    SELECT a.id AS alias_id,a.account_id,CAST(a.address AS text) AS address,
           m.id,m.created_at,m.internal_date,m.subject,m.from_json
    FROM archived_messages m
    JOIN alias_messages am ON am.message_id=m.id
    JOIN aliases a ON a.id=am.alias_id AND a.account_id=m.account_id
    JOIN accounts ac ON ac.id=a.account_id
    WHERE a.enabled=TRUE AND ac.enabled=TRUE`

const byDelivery = ` ORDER BY m.created_at DESC,m.id DESC,am.alias_id DESC LIMIT `

type delivery struct {
	key
	accountID, received    int64
	address, subject, from string
	read, vaulted          bool
	vaultAccount           int64
	vaultAddress           string
}

// Keep both sides in one statement snapshot. A dense first page can use
// just the newest archive window; sparse vaults still see all older rows.
func vaultHead(ids, limit string) string {
	return `WITH head AS (` + projection + ` AND a.id IN ` + ids + `
        AND (m.created_at,m.id) >= (
            SELECT created_at,id FROM (
                SELECT created_at,id FROM archived_messages
                ORDER BY created_at DESC,id DESC LIMIT ` + strconv.Itoa(batchLimit) + `
            ) newest ORDER BY created_at,id LIMIT 1
        )` + byDelivery + limit + `
    ), fallback AS (` + projection + ` AND am.alias_id IN ` + ids + `
        AND (SELECT count(*) FROM head)<` + limit + byDelivery + limit + `
    )
    SELECT * FROM head WHERE (SELECT count(*) FROM head)=` + limit + `
    UNION ALL SELECT * FROM fallback
    ORDER BY created_at DESC,id DESC,alias_id DESC`
}

// Rendering splits sender components at these boundaries. A SQL match is
// only a coarse filter; confirm the complete query on the displayed text.
func fragment(q string) string {
	var longest string
	for _, part := range strings.FieldsFunc(q, func(c rune) bool { return c == '<' || c == '>' || c == ',' }) {
		part = strings.TrimSpace(part)
		if utf8.RuneCountInString(part) > utf8.RuneCountInString(longest) {
			longest = part
		}
	}
	if strings.Contains(unknownSubject, longest) || longest == "-" {
		return ""
	}
	return longest
}

var escapeLike = strings.NewReplacer("!", "!!", "%", "!%", "_", "!_")

func statement(q Query, s selection, before, after *cursor, size int) (string, []any) {
	var args []any
	bind := func(value any) string {
		args = append(args, value)
		return "$" + strconv.Itoa(len(args))
	}
	// Two-column guard for the archive index plus the exact delivery tie-breaker.
	boundary := func(c *cursor, op string) string {
		head := bind(c.created) + "," + bind(c.id)
		return " AND (m.created_at,m.id) " + op[:1] + "= (" + head + ")" +
			" AND (m.created_at,m.id,am.alias_id) " + op + " (" + head + "," + bind(c.aliasID) + ")"
	}
	sqlText := projection
	if after != nil {
		sqlText += boundary(after, ">")
	}
	if q.AccountID != 0 {
		sqlText += " AND m.account_id=" + bind(q.AccountID)
	}
	if len(s.pairs) > 0 {
		values := make([]string, 0, len(s.pairs))
		for _, p := range s.pairs {
			values = append(values, "(CAST("+bind(p.aliasID)+" AS bigint),CAST("+bind(p.id)+" AS bigint))")
		}
		sqlText += " AND (am.alias_id,am.message_id) IN (VALUES " + strings.Join(values, ",") + ")"
	}
	if len(s.aliases) > 0 {
		values := make([]string, 0, len(s.aliases))
		for _, aid := range s.aliases {
			values = append(values, bind(aid))
		}
		ids := "(" + strings.Join(values, ",") + ")"
		if q.State == "all" && q.Q == "" && before == nil && after == nil && q.AccountID == 0 {
			limit := bind(size)
			return vaultHead(ids, limit), args
		}
		sqlText += " AND am.alias_id IN " + ids
	}
	if part := fragment(q.Q); part != "" {
		like := " LIKE " + bind("%"+escapeLike.Replace(part)+"%") + " ESCAPE '!'"
		sqlText += " AND (LOWER(CAST(a.address AS text))" + like + " OR LOWER(m.subject)" + like +
			" OR LOWER(m.from_json)" + like + " OR m.from_json LIKE " + bind(`%\%`) + " ESCAPE '!')"
	}
	if before != nil {
		op := "<"
		if before.inclusive {
			op = "<="
		}
		sqlText += boundary(before, op)
	}
	sqlText += byDelivery + bind(size)
	return sqlText, args
}

type rowSource interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}

func candidates(ctx context.Context, archive rowSource, sqlText string, args []any, size int) ([]delivery, error) {
	rows, err := archive.QueryContext(ctx, sqlText, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var batch []delivery
	for rows.Next() {
		if batch == nil {
			// Allocate only on the first hit and cap the initial buffer for sparse scans.
			batch = make([]delivery, 0, min(size, 32))
		}
		batch = append(batch, delivery{})
		d := &batch[len(batch)-1]
		if err := rows.Scan(&d.aliasID, &d.accountID, &d.address, &d.id, &d.created, &d.received, &d.subject, &d.from); err != nil {
			return nil, err
		}
	}
	return batch, rows.Err()
}

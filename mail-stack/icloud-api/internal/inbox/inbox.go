// Package inbox reads archived delivery headers and the mail viewer's live
// SQLite flags. Its query path never opens MIME files, changes read state or returns OTPs.
package inbox

import (
	"context"
	"database/sql"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"golang.org/x/text/cases"
	"golang.org/x/text/language"
)

const (
	batchLimit     = 400
	smallSet       = 256
	unknownSubject = "(无主题)"
)

// Query uses empty cursors and account ID zero for omitted parameters.
type Query struct {
	Limit           int
	Cursor, After   string
	AccountID       int64
	Scope, State, Q string
}

type Page struct {
	Items       []Item  `json:"items"`
	FirstCursor *string `json:"first_cursor"`
	NextCursor  *string `json:"next_cursor"`
}

type Item struct {
	ID         int64  `json:"id"`
	AliasID    int64  `json:"alias_id"`
	AccountID  int64  `json:"account_id"`
	Address    string `json:"address"`
	IsVaulted  bool   `json:"is_vaulted"`
	From       string `json:"from"`
	Subject    string `json:"subject"`
	ReceivedAt string `json:"received_at"`
	ArchivedMS int64  `json:"archived_ms"`
	ArchivedNS string `json:"archived_ns"`
	Unread     bool   `json:"unread"`
}

// Error only carries intentionally public errors. Do not expose driver errors.
type Error struct {
	Status int
	Detail string
}

func (e *Error) Error() string { return e.Detail }

type Reader struct {
	archive *sql.DB
	state   *sql.DB
}

// Open borrows the existing Go archive pool and owns only the read-only state pool.
func Open(pg *sql.DB, statePath string) (*Reader, error) {
	state, err := openState(statePath)
	if err != nil {
		return nil, err
	}
	return &Reader{archive: pg, state: state}, nil
}

// StateDB lends the existing read-only pool to the message viewer.
// Reader owns its lifetime.
func (r *Reader) StateDB() *sql.DB { return r.state }

func (r *Reader) Close() error { return r.state.Close() }

// Page keeps the three-column archive order even for two recipients of one
// message. Positive SQLite filters are only hints, never proof of membership.
func (r *Reader) Page(ctx context.Context, q Query) (Page, error) {
	if q.Limit == 0 {
		q.Limit = 30
	}
	if q.Scope == "" {
		q.Scope = "all"
	}
	if q.State == "" {
		q.State = "all"
	}
	if q.Limit < 1 || q.Limit > 100 || q.AccountID < 0 ||
		(q.Scope != "all" && q.Scope != "external" && q.Scope != "vault") ||
		(q.State != "all" && q.State != "read" && q.State != "unread") ||
		utf8.RuneCountInString(q.Q) > 200 {
		return Page{}, &Error{422, "invalid inbox query"}
	}
	if strings.IndexByte(q.Q, 0) >= 0 {
		return Page{}, &Error{400, "invalid search"}
	}
	lower := cases.Lower(language.Und)
	q.Q = lower.String(strings.TrimSpace(q.Q))
	before, err := parseCursor(q.Cursor)
	if err != nil {
		return Page{}, err
	}
	after, err := parseCursor(q.After)
	if err != nil {
		return Page{}, err
	}
	if after != nil && !after.inclusive {
		return Page{}, &Error{400, "after requires a first_cursor"}
	}

	page := Page{Items: make([]Item, 0, q.Limit)}
	hints, empty, err := r.filters(ctx, q)
	if err != nil {
		return Page{}, err
	}
	if empty {
		return page, nil
	}

	size := q.Limit + 1
	var last key
	// Consecutive notifications often share the exact sender JSON. Reuse only
	// the immediately preceding rendering within this request.
	matches := matcher(q)
	for {
		sqlText, args := statement(q, hints, before, after, size)
		rows, err := candidates(ctx, r.archive, sqlText, args, size)
		if err != nil {
			return Page{}, err
		}
		if len(rows) == 0 {
			return page, nil
		}
		if err := flags(ctx, r.state, rows); err != nil {
			return Page{}, err
		}
		prior := len(page.Items)
		for _, row := range rows {
			sender, ok, err := matches(&row)
			if err != nil {
				return Page{}, err
			}
			if !ok {
				continue
			}
			if len(page.Items) == q.Limit {
				page.NextCursor = last.encode(false)
				return page, nil
			}
			last = row.key
			if len(page.Items) == 0 {
				page.FirstCursor = last.encode(true)
			}
			page.Items = append(page.Items, Item{
				ID: row.id, AliasID: row.aliasID, AccountID: row.accountID,
				Address: row.address, IsVaulted: row.vaulted, From: sender, Subject: row.subject,
				ReceivedAt: time.Unix(0, row.received).UTC().Format("2006-01-02T15:04:05.000-07:00"),
				ArchivedMS: time.Unix(0, row.created).UnixMilli(),
				ArchivedNS: strconv.FormatInt(row.created, 10), Unread: !row.read,
			})
		}
		if len(rows) < size {
			return page, nil
		}
		before = &cursor{key: rows[len(rows)-1].key}
		// Grow sparse scans fast but limit overfetch on almost-full pages.
		hits := len(page.Items) - prior
		next := min(batchLimit, size*4)
		if hits != 0 {
			needed := q.Limit + 1 - len(page.Items)
			next = min(next, max(size, (2*needed*size+hits-1)/hits))
		}
		size = next
	}
}

// History rendering and bulk changes must apply identical scope, ownership
// and displayed-text checks, including archived sender JSON and empty subjects.
func matcher(q Query) func(*delivery) (string, bool, error) {
	lower := cases.Lower(language.Und)
	var previousFrom, sender string
	return func(row *delivery) (string, bool, error) {
		if q.Scope != "all" && (q.Scope == "vault") != row.vaulted {
			return "", false, nil
		}
		if q.State != "all" && (q.State == "read") != row.read {
			return "", false, nil
		}
		if row.vaulted && (row.vaultAccount != row.accountID || row.vaultAddress != lower.String(strings.TrimSpace(row.address))) {
			return "", false, &Error{409, "vault membership changed"}
		}
		if sender == "" || previousFrom != row.from {
			previousFrom, sender = row.from, senderText(row.from)
		}
		if row.subject == "" {
			row.subject = unknownSubject
		}
		if q.Q != "" && !strings.Contains(lower.String(sender), q.Q) &&
			!strings.Contains(lower.String(row.subject), q.Q) && !strings.Contains(lower.String(row.address), q.Q) {
			return "", false, nil
		}
		return sender, true, nil
	}
}

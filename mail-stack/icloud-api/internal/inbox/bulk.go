package inbox

import (
	"context"
	"database/sql"
	"strings"
	"unicode/utf8"

	"golang.org/x/text/cases"
	"golang.org/x/text/language"
)

// WalkUnread visits a pinned history selection in bounded batches. Both
// transactions belong to the caller. The archive uses repeatable read, and
// the viewer transaction holds its writer slot while checking membership.
// The first page's inclusive cursor fences later arrivals even on page N.
func WalkUnread(ctx context.Context, archive, state *sql.Tx, q Query, visit func(aliasIDs, messageIDs []int64) error) error {
	before, err := parseCursor(q.Cursor)
	if err != nil || before == nil || !before.inclusive || q.After != "" || q.State != "unread" ||
		(q.Scope != "all" && q.Scope != "external" && q.Scope != "vault") ||
		q.AccountID < 0 || utf8.RuneCountInString(q.Q) > 200 || strings.ContainsRune(q.Q, 0) {
		return &Error{422, "invalid history selection"}
	}
	q.Q = cases.Lower(language.Und).String(strings.TrimSpace(q.Q))
	matches := matcher(q)
	for {
		query, args := statement(q, selection{}, before, nil, batchLimit)
		batch, err := candidates(ctx, archive, query+" FOR SHARE OF a,am,m", args, batchLimit)
		if err != nil || len(batch) == 0 {
			return err
		}
		if err = flags(ctx, state, batch); err != nil {
			return err
		}
		aliases, messages := make([]int64, 0, len(batch)), make([]int64, 0, len(batch))
		for i := range batch {
			row := &batch[i]
			_, match, err := matches(row)
			if err != nil {
				return err
			}
			if match {
				aliases = append(aliases, row.aliasID)
				messages = append(messages, row.id)
			}
		}
		if len(aliases) > 0 {
			if err = visit(aliases, messages); err != nil {
				return err
			}
		}
		if len(batch) < batchLimit {
			return nil
		}
		before = &cursor{key: batch[len(batch)-1].key}
	}
}

package viewer

import (
	"context"
	"database/sql"
	"maps"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/stdlib"
)

type MailCount struct {
	Total  int64 `json:"total"`
	Unread int64 `json:"unread"`
}

type UnreadResult struct {
	Summary map[string]MailCount `json:"summary"`
}

func (r *Reader) Unread(ctx context.Context, addresses string) (UnreadResult, error) {
	all, err := r.unreadCounts(ctx)
	if err != nil {
		return UnreadResult{}, err
	}
	filtered := make(map[string]MailCount)
	requested := false
	for item := range strings.SplitSeq(addresses, ",") {
		address := strings.ToLower(strings.TrimSpace(item))
		if address == "" {
			continue
		}
		requested = true
		if count, ok := all[address]; ok {
			filtered[address] = count
		}
	}
	if !requested {
		filtered = maps.Clone(all)
	}
	return UnreadResult{Summary: filtered}, nil
}

func (r *Reader) unreadCounts(ctx context.Context) (map[string]MailCount, error) {
	s := &r.stats
	if err := s.unread.lock(ctx); err != nil {
		return nil, err
	}
	defer s.unread.unlock()
	version := r.snapshot(ctx)
	// PRAGMA data_version is local to one SQLite connection. Never compare
	// values from two pooled connections, even if both refer to the same WAL.
	if s.stateConn == nil {
		conn, err := r.state.Conn(ctx)
		if err != nil {
			return nil, err
		}
		s.stateConn = conn
		s.counts = nil
	}
	var stateVersion int64
	if err := s.stateConn.QueryRowContext(ctx, "PRAGMA data_version").Scan(&stateVersion); err != nil {
		s.counts = nil
		s.stateConn.Close()
		s.stateConn = nil
		return nil, err
	}
	now := time.Now()
	if version != "" && s.counts != nil && version == s.archiveVersion && stateVersion == s.stateVersion && now.Before(s.until) {
		return s.counts, nil
	}
	counts, err := r.refreshUnread(ctx, s.stateConn)
	if err != nil {
		return nil, err
	}
	s.archiveVersion, s.stateVersion, s.until = version, stateVersion, now.Add(statsLifetime)
	s.counts = counts
	return counts, nil
}

type aliasCount struct {
	address string
	MailCount
}

// Keep both PostgreSQL queries on one repeatable snapshot. A stale SQLite
// read marker must never reduce the count of a different live delivery.
func (r *Reader) refreshUnread(ctx context.Context, conn *sql.Conn) (map[string]MailCount, error) {
	tx, err := r.archive.BeginTx(ctx, &sql.TxOptions{ReadOnly: true, Isolation: sql.LevelRepeatableRead})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	rows, err := tx.QueryContext(ctx, `
        SELECT a.id,lower(CAST(a.address AS text)),g.n
        FROM (SELECT alias_id,count(*) AS n FROM alias_messages GROUP BY alias_id) g
        JOIN aliases a ON a.id=g.alias_id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	counts := make(map[int64]*aliasCount)
	for rows.Next() {
		var id int64
		var row aliasCount
		if err := rows.Scan(&id, &row.address, &row.Total); err != nil {
			return nil, err
		}
		row.Unread = row.Total
		counts[id] = &row
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	state, err := conn.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer state.Rollback()
	vaulted, err := state.QueryContext(ctx, "SELECT alias_id FROM vault_aliases")
	if err != nil {
		return nil, err
	}
	defer vaulted.Close()
	for vaulted.Next() {
		var id int64
		if err := vaulted.Scan(&id); err != nil {
			return nil, err
		}
		delete(counts, id)
	}
	if err := vaulted.Err(); err != nil {
		return nil, err
	}
	if len(counts) > 0 {
		_, pg := r.archive.Driver().(*stdlib.Driver)
		if err := subtractReads(ctx, tx, state, counts, pg); err != nil {
			return nil, err
		}
	}
	out := make(map[string]MailCount, len(counts))
	for _, stat := range counts {
		prev := out[stat.address]
		prev.Total += stat.Total
		prev.Unread += stat.Unread
		out[stat.address] = prev
	}
	return out, nil
}

func subtractReads(ctx context.Context, pg, state *sql.Tx, counts map[int64]*aliasCount, arrays bool) error {
	rows, err := state.QueryContext(ctx, "SELECT alias_id,message_id FROM read_messages")
	if err != nil {
		return err
	}
	defer rows.Close()
	const batch = 4096
	var aliases, messages []int64
	flush := func() error {
		if len(aliases) == 0 {
			return nil
		}
		var result *sql.Rows
		var err error
		if arrays {
			result, err = pg.QueryContext(ctx, `
                SELECT am.alias_id,count(*) FROM alias_messages am
                JOIN unnest($1::bigint[],$2::bigint[]) AS t(alias_id,message_id)
                USING(alias_id,message_id) GROUP BY am.alias_id`, aliases, messages)
		} else {
			// The compatibility store uses SQLite for both databases.
			args := make([]any, 0, len(aliases)*2)
			for i, id := range aliases {
				args = append(args, id, messages[i])
			}
			values := strings.TrimSuffix(strings.Repeat("(?,?),", len(aliases)), ",")
			result, err = pg.QueryContext(ctx, `WITH t(alias_id,message_id) AS (VALUES `+values+`)
                SELECT am.alias_id,count(*) FROM alias_messages am JOIN t USING(alias_id,message_id)
                GROUP BY am.alias_id`, args...)
		}
		if err != nil {
			return err
		}
		defer result.Close()
		for result.Next() {
			var id, n int64
			if err := result.Scan(&id, &n); err != nil {
				return err
			}
			counts[id].Unread -= n
		}
		aliases, messages = aliases[:0], messages[:0]
		return result.Err()
	}
	for rows.Next() {
		var a, m int64
		if err := rows.Scan(&a, &m); err != nil {
			return err
		}
		if counts[a] == nil {
			continue
		}
		aliases, messages = append(aliases, a), append(messages, m)
		if len(aliases) == batch {
			if err := flush(); err != nil {
				return err
			}
		}
	}
	if err := rows.Err(); err != nil {
		return err
	}
	return flush()
}

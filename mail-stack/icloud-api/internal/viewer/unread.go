package viewer

import (
	"context"
	"database/sql"
	"errors"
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
	now := time.Now()
	if s.counts != nil && s.archiveVersion != "" && now.Before(s.until) {
		var stateVersion int64
		if err := s.stateConn.QueryRowContext(ctx, "PRAGMA data_version").Scan(&stateVersion); err != nil {
			s.releaseStateConn()
			return nil, err
		}
		if stateVersion == s.stateVersion && r.snapshot(ctx) == s.archiveVersion {
			return s.counts, nil
		}
	}
	view, err := r.countSnapshot(ctx, s.stateConn)
	if err != nil {
		s.releaseStateConn()
		return nil, err
	}
	defer view.close()
	counts, err := view.unread(ctx)
	if err != nil {
		return nil, err
	}
	s.archiveVersion, s.stateVersion, s.until = view.archiveVersion, view.stateVersion, now.Add(statsLifetime)
	s.counts = counts
	return counts, nil
}

type countView struct {
	archive, state *sql.Tx
	pg             bool
	archiveVersion string
	stateVersion   int64
}

func (v *countView) close() {
	if v.state != nil {
		v.state.Rollback()
	}
	v.archive.Rollback()
}

var errStateMoved = errors.New("mail state changed while acquiring count snapshots")

// Pin the archive between two SQLite version probes on the same connection.
// PRAGMA data_version inside the read transaction pins its WAL snapshot.
// Matching versions mean that the two snapshots overlapped, even if a writer
// commits while the expensive aggregation is running. No writer is blocked.
func (r *Reader) countSnapshot(ctx context.Context, conn *sql.Conn) (*countView, error) {
	_, pg := r.archive.Driver().(*stdlib.Driver)
	for range 4 {
		tx, err := r.archive.BeginTx(ctx, &sql.TxOptions{ReadOnly: true, Isolation: sql.LevelRepeatableRead})
		if err != nil {
			return nil, err
		}
		v := &countView{archive: tx, pg: pg}
		err = v.pin(ctx, conn)
		if err == nil {
			return v, nil
		}
		v.close()
		if err != errStateMoved {
			return nil, err
		}
	}
	// Sustained churn must not publish or cache a mixed count.
	return nil, errStateMoved
}

func (v *countView) pin(ctx context.Context, conn *sql.Conn) error {
	var before int64
	if err := conn.QueryRowContext(ctx, "PRAGMA data_version").Scan(&before); err != nil {
		return err
	}
	if v.pg {
		if err := v.archive.QueryRowContext(ctx, "SELECT pg_current_snapshot()::text").Scan(&v.archiveVersion); err != nil {
			return err
		}
	} else {
		// SQLite compatibility archives also defer their snapshot until a read.
		var anyRows bool
		if err := v.archive.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM alias_messages)").Scan(&anyRows); err != nil {
			return err
		}
	}
	state, err := conn.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return err
	}
	v.state = state
	if err := state.QueryRowContext(ctx, "PRAGMA data_version").Scan(&v.stateVersion); err != nil {
		return err
	}
	if before != v.stateVersion {
		return errStateMoved
	}
	return nil
}

type aliasCount struct {
	address string
	MailCount
}

// Keep both PostgreSQL queries on one repeatable snapshot. A stale SQLite
// read marker must never reduce the count of a different live delivery.
func (v *countView) unread(ctx context.Context) (map[string]MailCount, error) {
	rows, err := v.archive.QueryContext(ctx, `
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
	vaulted, err := v.state.QueryContext(ctx, "SELECT alias_id FROM vault_aliases")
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
		if err := subtractReads(ctx, v.archive, v.state, counts, v.pg); err != nil {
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
	// Seek the (alias_id,message_id) key only for recipients with live
	// deliveries. Keep SQLite parameters bounded and the archive batch
	// independent so many small mailboxes share one PostgreSQL round trip.
	const recipients = 512
	read := func(ids []any) error {
		marks := strings.TrimSuffix(strings.Repeat("?,", len(ids)), ",")
		rows, err := state.QueryContext(ctx, "SELECT alias_id,message_id FROM read_messages WHERE alias_id IN ("+marks+")", ids...)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var a, m int64
			if err := rows.Scan(&a, &m); err != nil {
				return err
			}
			aliases, messages = append(aliases, a), append(messages, m)
			if len(aliases) == batch {
				if err := flush(); err != nil {
					return err
				}
			}
		}
		return rows.Err()
	}
	ids := make([]any, 0, min(len(counts), recipients))
	for id := range counts {
		ids = append(ids, id)
		if len(ids) == recipients {
			if err := read(ids); err != nil {
				return err
			}
			ids = ids[:0]
		}
	}
	if len(ids) > 0 {
		if err := read(ids); err != nil {
			return err
		}
	}
	return flush()
}

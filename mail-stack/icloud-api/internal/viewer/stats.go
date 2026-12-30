package viewer

import (
	"context"
	"database/sql"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/stdlib"
)

// The cache holds aggregates only. A snapshot change invalidates even if a
// delete and insert left identical counts or a transaction finished out of
// order. The time limit is a ceiling, never permission to skip either check.
const statsLifetime = 3 * time.Second

type statsState struct {
	unread         serialGate
	stateConn      *sql.Conn
	counts         map[string]MailCount
	archiveVersion string
	stateVersion   int64
	until          time.Time
	trend          serialGate
	window         trendWindow
}

// Wait for this resource only, respecting abandoned requests.
type serialGate struct {
	once sync.Once
	slot chan struct{}
}

func (g *serialGate) lock(ctx context.Context) error {
	g.once.Do(func() { g.slot = make(chan struct{}, 1) })
	select {
	case <-ctx.Done():
		return ctx.Err()
	case g.slot <- struct{}{}:
		return nil
	}
}

func (g *serialGate) unlock() { <-g.slot }

// Read a visibility stamp before fetching aggregates. Any change after this
// check forces a subsequent request to refresh. Never cache on a failed probe.
func (r *Reader) snapshot(ctx context.Context) string {
	if _, pg := r.archive.Driver().(*stdlib.Driver); !pg {
		return ""
	}
	var version string
	if err := r.archive.QueryRowContext(ctx, "SELECT pg_current_snapshot()::text").Scan(&version); err != nil {
		return ""
	}
	return version
}

// Only this connection is owned by the viewer. pgx and SQLite pools belong
// to the server and to the inbox reader respectively.
func (r *Reader) Close() error {
	s := &r.stats
	if err := s.unread.lock(context.Background()); err != nil {
		return err
	}
	defer s.unread.unlock()
	return s.releaseStateConn()
}

func (s *statsState) releaseStateConn() error {
	s.counts = nil
	if s.stateConn == nil {
		return nil
	}
	conn := s.stateConn
	s.stateConn = nil
	return conn.Close()
}

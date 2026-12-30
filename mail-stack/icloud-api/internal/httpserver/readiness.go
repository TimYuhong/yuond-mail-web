package httpserver

import (
	"context"
	"database/sql"
	"net/http"
	"os"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5/stdlib"
	"icloud-api/internal/inbox"
)

const probeTimeout = time.Second

// At most one database probe may be in flight. Never reuse a completed
// result across requests, especially during a shutdown or a failover.
type probeGroup struct {
	mu            sync.Mutex
	active        *probeRun
	total, failed atomic.Uint64
}

type probeRun struct {
	done chan struct{}
	ok   bool
}

func (g *probeGroup) check(ctx context.Context, probe func(context.Context) bool) bool {
	if ctx.Err() != nil {
		return false
	}
	g.mu.Lock()
	run := g.active
	if run == nil {
		run = &probeRun{done: make(chan struct{})}
		g.active = run
		g.total.Add(1)
		// Each caller has its own deadline. One disconnected caller must
		// neither cancel the other checks nor leave an unbounded work queue.
		go g.run(run, probe)
	}
	g.mu.Unlock()
	select {
	case <-run.done:
		return run.ok && ctx.Err() == nil
	case <-ctx.Done():
		return false
	}
}

func (g *probeGroup) run(run *probeRun, probe func(context.Context) bool) {
	// This worker is outside Gin's recovery middleware. Fail closed without
	// disclosing a driver panic or stranding callers on a failed probe.
	defer func() {
		if recover() != nil {
			run.ok = false
		}
		if !run.ok {
			g.failed.Add(1)
		}
		g.mu.Lock()
		g.active = nil
		close(run.done)
		g.mu.Unlock()
	}()
	work, cancel := context.WithTimeout(context.Background(), probeTimeout)
	defer cancel()
	run.ok = probe(work) && work.Err() == nil
}

func probeReply(c *gin.Context, ok bool) {
	c.Header("Cache-Control", "no-store")
	code, status := http.StatusOK, "ok"
	if !ok {
		code, status = http.StatusServiceUnavailable, "unavailable"
	}
	if c.Request.Method == http.MethodHead {
		c.Status(code)
		return
	}
	c.JSON(code, gin.H{"status": status})
}

// Liveness deliberately ignores downstreams: restarting the process cannot
// fix a database outage. Public probes never expose errors or resource data.
func liveness(c *gin.Context) { probeReply(c, true) }

func (s *Server) readinessCheck(c *gin.Context) {
	ctx, cancel := context.WithTimeout(c.Request.Context(), probeTimeout)
	defer cancel()
	probeReply(c, s.readiness.check(ctx, s.dependenciesReady))
}

func (s *Server) readStatePool() *sql.DB {
	if s.inbox != nil {
		if owner, ok := s.inbox.source.(interface{ StateDB() *sql.DB }); ok {
			return owner.StateDB()
		}
	}
	return nil
}

func (s *Server) dependenciesReady(ctx context.Context) bool {
	if s.ready != nil && !s.ready() {
		return false
	}
	archive := s.store.DB()
	query := "SELECT EXISTS (SELECT 1 FROM alias_messages), false"
	if _, pg := archive.Driver().(*stdlib.Driver); pg {
		query = "SELECT EXISTS (SELECT 1 FROM alias_messages), current_setting('transaction_read_only')::boolean"
	}
	var anyDelivery, readOnly bool
	if err := archive.QueryRowContext(ctx, query).Scan(&anyDelivery, &readOnly); err != nil || readOnly {
		return false
	}
	if s.next == nil {
		return true
	}
	e := &s.next.events
	if e.stop == nil {
		return false
	}
	select {
	case <-e.stop:
		return false
	default:
	}
	if e.worker != nil && !e.worker.Online() {
		return false
	}
	// SQLite can continue serving an unlinked file. Check the original
	// inode and both live sidecars before consulting the actual pools.
	if s.next.stateFile != nil {
		for _, suffix := range []string{"", "-wal", "-shm"} {
			fi, err := os.Lstat(s.cfg.InboxStatePath + suffix)
			if err != nil || !fi.Mode().IsRegular() || suffix == "" && (fi.Size() == 0 || !os.SameFile(s.next.stateFile, fi)) {
				return false
			}
		}
	}
	// Reuse the startup checks on the read-only pool, keeping the single
	// writer free. Never seed, checkpoint or acquire a write transaction.
	pool := s.readStatePool()
	if pool == nil {
		pool = s.next.state
	}
	if err := s.next.state.QueryRowContext(ctx, "PRAGMA query_only").Scan(&readOnly); err != nil || readOnly {
		return false
	}
	return inbox.VerifyStateSchema(ctx, pool) == nil
}

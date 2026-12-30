package httpserver

import (
	"context"
	"database/sql"
	"io"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"icloud-api/internal/events"
)

func (s *Server) eventHealth(c *gin.Context) {
	e := &s.next.events
	c.JSON(200, gin.H{"status": "ok", "engine": "go+pgx+idle", "db": true, "idle": e.idle.Stats(), "mail_events": e.worker.Online()})
}

var eventRoutes = map[string]string{
	"GET /messages": "messages_list", "DELETE /messages": "messages_clear",
	"GET /messages/:id": "message_detail", "DELETE /messages/:id": "message_delete",
	"GET /messages/:id/html": "message_html", "POST /messages/:id/read": "message_read",
	"POST /messages/:id/unread": "message_unread", "GET /unread": "unread",
	"GET /recent-arrivals": "recent_arrivals", "GET /arrival-trend": "arrival_trend",
	"GET /inbox": "inbox", "POST /mark-all-read": "mark_all_read",
	"POST /domains": "domains_create", "GET /domains": "domains_list", "POST /domains/check-mx": "domains_check_mx",
	"GET /view-link": "view_link", "POST /short-links/batch": "short_links_batch",
	"GET /vault": "vault_list", "POST /vault": "vault_create", "POST /vault/batch-delete": "vault_batch_delete",
	"PATCH /vault/:id": "vault_update", "DELETE /vault/:id": "vault_delete",
	"GET /aliases": "aliases_list", "GET /healthz": "healthz",
	"GET /json/:code": "public_short_otp", "GET /html/:code": "public_short_page",
}

func (s *Server) eventTiming(c *gin.Context) {
	start := time.Now()
	c.Next()
	// Only allowlisted constant route labels are recorded, never raw URLs.
	path := c.FullPath()
	if strings.HasSuffix(path, "/events") || path == "" {
		return
	}
	path = strings.TrimPrefix(path, s.cfg.AdminPath+"/api/v1")
	path = strings.TrimPrefix(path, "/mail-box")
	if strings.HasPrefix(path, "/performance") || strings.HasPrefix(path, "/docs") || path == "/openapi.json" {
		return
	}
	tag := ""
	if strings.HasPrefix(path, "/html/:code/") || strings.HasPrefix(path, publicTokenPrefix+"/") {
		path = strings.TrimPrefix(strings.TrimPrefix(path, "/html/:code"), publicTokenPrefix)
		tag = "public_"
	}
	if name := eventRoutes[c.Request.Method+" "+path]; name != "" {
		s.next.events.perf.Record("server."+tag+name, float64(time.Since(start))/1e6)
	}
}

func (s *Server) getPerformance(c *gin.Context) {
	n, err := strconv.Atoi(c.DefaultQuery("window", "300"))
	if err != nil || !events.ValidWindow(n) {
		c.JSON(400, gin.H{"detail": "window must be 300, 3600, or 86400"})
		return
	}
	e := &s.next.events
	global, local, dropped, liveDropped := e.hub.Stats()
	db := s.next.archive.Stats()
	r := map[string]any{
		"uptime_s": e.perf.Uptime(), "goroutines": runtime.NumGoroutine(),
		"sse_clients": global, "live_sse_clients": local, "sse_dropped_events": dropped, "live_sse_dropped": liveDropped,
		"pg_pool_size": db.OpenConnections, "pg_pool_available": db.Idle, "pg_pool_max": db.MaxOpenConnections, "mail_events_enabled": 0,
	}
	eventResources(r)
	for key, val := range e.idle.Stats() {
		if on, ok := val.(bool); ok {
			val = 0
			if on {
				val = 1
			}
		}
		r["idle_"+key] = val
	}
	if e.worker.Online() {
		r["mail_events_enabled"] = 1
		ctx, cancel := context.WithTimeout(c.Request.Context(), 250*time.Millisecond)
		var count int64
		var age sql.NullFloat64
		err = s.next.archive.QueryRowContext(ctx, `SELECT COUNT(*),
     ((extract(epoch FROM statement_timestamp())*1000000000-min(m.created_at))/1000000.0)::double precision
     FROM mail_events e LEFT JOIN archived_messages m
      ON e.kind='insert' AND m.id=e.message_id AND m.created_at>0
      AND m.created_at<=extract(epoch FROM statement_timestamp())*1000000000
     WHERE NOT e.processed`).Scan(&count, &age)
		cancel()
		if err == nil {
			r["pending_events"] = count
			if age.Valid {
				r["oldest_pending_insert_ms"] = age.Float64
			}
		}
	}
	out := e.perf.Snapshot(n)
	out["resources"] = r
	c.JSON(200, out)
}

func (s *Server) postPerformance(c *gin.Context) {
	b, err := io.ReadAll(io.LimitReader(c.Request.Body, events.MaxBody+1))
	if len(b) > events.MaxBody {
		c.JSON(413, gin.H{"detail": "metric payload too large"})
		return
	}
	if err != nil {
		c.JSON(422, gin.H{"detail": "invalid metric payload"})
		return
	}
	if err = s.next.events.perf.Ingest(b); err != nil {
		c.JSON(422, gin.H{"detail": err.Error()})
		return
	}
	c.JSON(200, gin.H{"ok": true})
}

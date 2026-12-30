package httpserver

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gin-gonic/gin"
	"icloud-api/internal/events"
	"icloud-api/internal/syncer"
	"icloud-api/internal/viewer"
)

type nextEvents struct {
	preparing                       sync.Map
	hub                             *events.Hub
	perf                            *events.Performance
	worker                          *events.Consumer
	idle                            *events.Idle
	stop                            <-chan struct{}
	heartbeat, recheck, calibration time.Duration
}

func eventEnabled(key string) bool { b, _ := strconv.ParseBool(os.Getenv(key)); return b }
func eventLimit(key string, fallback int) int {
	n, err := strconv.Atoi(os.Getenv(key))
	if err != nil || n < 1 || n > 100000 {
		return fallback
	}
	return n
}
func eventDuration(key string, fallback time.Duration) time.Duration {
	n, err := strconv.ParseFloat(os.Getenv(key), 64)
	if err == nil && n >= 0.05 && n <= 3600 {
		return time.Duration(n * float64(time.Second))
	}
	return fallback
}
func (s *Server) registerEvents(_ *gin.Engine, admin *gin.RouterGroup) {
	e := &s.next.events
	e.hub = events.NewHub(eventLimit("SSE_MAX_CLIENTS", 500), eventLimit("SSE_MAX_PER_ALIAS", 20))
	e.perf = events.NewPerformance(os.Getenv("MAIL_DELIVERY_TIMING") != "0")
	e.calibration = 30 * time.Second
	e.heartbeat = eventDuration("SSE_HEARTBEAT_S", 25*time.Second)
	e.recheck = eventDuration("SSE_AUTH_RECHECK_S", time.Minute)
	m := admin.Group("/mail-box")
	m.Use(func(c *gin.Context) {
		session, ok := s.authorizeMailbox(c)
		if !ok {
			c.Abort()
			return
		}
		c.Set(sessionKey, session)
	})
	m.GET("/events", func(c *gin.Context) {
		addr := strings.ToLower(strings.TrimSpace(c.Query("address")))
		s.eventStream(c, addr, false, func(ctx context.Context) bool {
			_, err := s.lookupAdminSession(ctx, c)
			return err == nil
		})
	})
	m.GET("/performance/clock", func(c *gin.Context) { c.JSON(http.StatusOK, gin.H{"server_ms": time.Now().UnixMilli()}) })
	m.GET("/performance", s.getPerformance)
	m.POST("/performance", s.postPerformance)
	s.registerEventDocs(m)
}

// Lifecycle is owned by the integrated viewer. This must precede ListenAndServe.
func (s *Server) StartEvents(parent context.Context) (func(), error) {
	if s.next == nil {
		return func() {}, nil
	}
	e := &s.next.events
	if e.hub == nil || e.stop != nil {
		return nil, errors.New("invalid mail event lifecycle")
	}
	ctx, cancel := context.WithCancel(parent)
	e.stop = ctx.Done()
	if eventEnabled("ICLOUD_API_IDLE_ENABLED") {
		if s.idleSync == nil {
			cancel()
			return nil, errors.New("missing IDLE sync queue")
		}
		e.idle = events.NewIdle(s.store.ListEnabledAccounts, s.cipher.Decrypt, func(id int64) bool {
			err := s.idleSync(id)
			return err == nil || errors.Is(err, syncer.ErrSyncQueued) || errors.Is(err, syncer.ErrSyncPending)
		}, e.perf)
	}
	stopConsumer, stopIdle := func() {}, func() {}
	if eventEnabled("ICLOUD_API_EVENTS_ENABLED") {
		e.worker = &events.Consumer{DB: s.next.archive, Hub: e.hub, Metrics: e.perf, Readable: s.next.box.EventReadable}
		if e.idle != nil {
			e.worker.Channel = e.idle.Channel
		}
		stop, err := e.worker.Start(ctx)
		if err != nil {
			cancel()
			return nil, err
		}
		stopConsumer = stop
	}
	if e.idle != nil {
		stopIdle = e.idle.Start(ctx)
	}
	return func() { cancel(); stopIdle(); stopConsumer() }, nil
}

func (s *Server) relayIdle(mailbox string) (bool, string) {
	if s.next == nil || s.next.events.idle == nil {
		return false, ""
	}
	return s.next.events.idle.Status(mailbox)
}
func (s *Server) relayDiscover() bool {
	if s.next == nil || s.next.events.idle == nil {
		return false
	}
	s.next.events.idle.Discover()
	return true
}
func (s *Server) eventAlias(ctx context.Context, addr string) int64 {
	var id int64
	err := s.next.archive.QueryRowContext(ctx, "SELECT a.id FROM aliases a JOIN accounts ac ON a.account_id=ac.id WHERE a.enabled AND ac.enabled AND a.address=$1", addr).Scan(&id)
	if err != nil {
		return 0
	}
	return id
}
func (s *Server) notifyNext(address string) {
	if s.next == nil || s.next.events.hub == nil {
		return
	}
	h := s.next.events.hub
	global, local, _, _ := h.Stats()
	if global+local == 0 {
		return
	}
	if address == "" {
		h.Calibrate()
		return
	}
	if local == 0 {
		h.Publish(events.Signal{Kind: "change"})
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if id := s.eventAlias(ctx, strings.ToLower(address)); id > 0 {
		h.Publish(events.Signal{Alias: id, Kind: "change"})
	} else {
		h.Calibrate()
	}
}
func (s *Server) servePublicEvents(c *gin.Context, address string, valid func(context.Context) bool) {
	addr := strings.ToLower(strings.TrimSpace(address))
	if addr == "" || valid == nil {
		c.AbortWithStatus(http.StatusNotFound)
		return
	}
	s.eventStream(c, addr, true, valid)
}
func sendFrame(c *gin.Context, name string, payload gin.H) bool {
	w := http.NewResponseController(c.Writer)
	// WriteTimeout is absolute. Bound every flush including heartbeats, and
	// release the deadline while waiting for new mail on this same stream.
	_ = w.SetWriteDeadline(time.Now().Add(8 * time.Second))
	defer w.SetWriteDeadline(time.Time{})
	frame := []byte(": keepalive\n\n")
	if name != "" {
		data, err := json.Marshal(payload)
		if err != nil {
			return false
		}
		frame = []byte("event: " + name + "\ndata: " + string(data) + "\n\n")
	}
	if _, err := c.Writer.Write(frame); err != nil {
		return false
	}
	return w.Flush() == nil
}
func (s *Server) eventStream(c *gin.Context, addr string, public bool, valid func(context.Context) bool) {
	e := &s.next.events
	ctx := c.Request.Context()
	var id int64
	if addr != "" {
		id = s.eventAlias(ctx, addr)
		if id < 1 {
			c.JSON(404, gin.H{"detail": "address not found"})
			return
		}
	}
	sub := e.hub.Subscribe(id)
	if sub == nil {
		c.JSON(429, gin.H{"detail": "too many SSE clients"})
		return
	}
	defer sub.Close()
	c.Header("Cache-Control", "no-store")
	c.Header("X-Accel-Buffering", "no")
	c.Header("Content-Type", "text/event-stream; charset=utf-8")
	if !sendFrame(c, "ready", gin.H{"ok": true}) {
		return
	}
	lastCalibration := time.Now()
	heartbeat, check := time.NewTicker(e.heartbeat), time.NewTicker(e.recheck)
	defer heartbeat.Stop()
	defer check.Stop()
	authorized := func() bool {
		started := time.Now()
		timeout, done := context.WithTimeout(ctx, 5*time.Second)
		defer done()
		ok := valid(timeout) && (id == 0 || s.eventAlias(timeout, addr) == id)
		e.perf.Record("server.sse_auth_ms", float64(time.Since(started))/1e6)
		if !ok {
			sendFrame(c, "revoked", gin.H{})
		}
		return ok
	}
	for {
		select {
		case <-ctx.Done():
			return
		case <-e.stop:
			return
		case <-heartbeat.C:
			// A disabled/out-of-service outbox must not leave a healthy-looking
			// stream permanently stale. Offset each probe by connection age.
			if !e.worker.Online() && time.Since(lastCalibration) >= e.calibration {
				name, payload := s.eventPayload(ctx, events.Signal{}, addr)
				if !authorized() || !sendFrame(c, name, payload) {
					return
				}
				lastCalibration = time.Now()
				continue
			}
			if !sendFrame(c, "", nil) {
				return
			}
		case <-check.C:
			if !authorized() {
				return
			}
		case sig := <-sub.Next():
			if id != 0 {
				e.perf.Record("server.sse_queue_ms", float64(time.Since(sig.Queued))/1e6)
			}
			step, done := context.WithTimeout(ctx, 5*time.Second)
			name, payload := s.eventPayload(step, sig, addr)
			done()
			// Revalidate after disk reads, including a raced vault move/revocation.
			if !authorized() {
				return
			}
			started := time.Now()
			if !public && id != 0 && name == "new_mail" {
				payload["server_emit_ms"] = started.UnixMilli()
				if !sig.Started.IsZero() {
					pipeline := float64(started.Sub(sig.Started)) / 1e6
					payload["server_pipeline_ms"] = pipeline
					e.perf.Record("server.event_pipeline_ms", pipeline)
				}
			}
			if !sendFrame(c, name, payload) {
				return
			}
			e.perf.Record("server.sse_send_ms", float64(time.Since(started))/1e6)
		}
	}
}
func (s *Server) eventPayload(ctx context.Context, sig events.Signal, addr string) (string, gin.H) {
	if sig.Kind == "insert" {
		target, err := s.prepareEvent(ctx, sig, addr != "")
		if err == nil {
			if addr == "" {
				if target.Vault {
					return "vault_changed", gin.H{}
				}
				if _, domain, ok := strings.Cut(target.Address, "@"); ok {
					return "new_mail", gin.H{"type": "new_mail", "domains": []string{domain}, "addresses": []string{target.Address}, "synced_accounts": []int64{target.Account}, "exact": true, "ts": time.Now().Unix()}
				}
			} else if target.Address == addr && target.Item.ID > 0 {
				return "new_mail", gin.H{"type": "new_mail", "message": target.Item}
			}
		}
	}
	if addr != "" {
		return "mailbox_changed", gin.H{"type": "mailbox_changed"}
	}
	return "resync_required", gin.H{}
}

// Merge simultaneous reads for one immutable delivery key and audience only.
// Never cache this result after preparation or share a permission decision.
// Each stream independently verifies its own identity after the read.
func (s *Server) prepareEvent(ctx context.Context, sig events.Signal, precise bool) (viewer.EventTarget, error) {
	e := &s.next.events
	key := struct {
		event, alias, message int64
		precise               bool
	}{sig.Event, sig.Alias, sig.Message, precise}
	read := sync.OnceValues(func() (viewer.EventTarget, error) {
		begin := time.Now()
		target, err := s.next.box.EventMessage(ctx, sig.Alias, sig.Message, precise)
		if precise {
			if target.OTPDuration > 0 {
				e.perf.Record("server.otp_ms", float64(target.OTPDuration)/1e6)
			}
			e.perf.Record("server.event_prepare_ms", float64(time.Since(begin))/1e6)
		}
		return target, err
	})
	fn, loaded := e.preparing.LoadOrStore(key, read)
	if !loaded {
		defer e.preparing.Delete(key)
	}
	return fn.(func() (viewer.EventTarget, error))()
}

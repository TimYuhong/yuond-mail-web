package httpserver

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gin-gonic/gin"

	"icloud-api/internal/domain"
	"icloud-api/internal/inbox"
	"icloud-api/internal/store"
)

type inboxSource interface {
	Page(context.Context, inbox.Query) (inbox.Page, error)
}

type inboxKey struct {
	admin, version int64
	query          inbox.Query
}

type inboxBatch struct {
	done    chan struct{}
	body    []byte
	err     error
	cancel  context.CancelFunc
	waiters int
}

type inboxService struct {
	source      inboxSource
	auth, reads chan struct{}
	verifying   atomic.Int64
	mu          sync.Mutex
	pending     map[inboxKey]*inboxBatch
	// Optional probes for the loopback integration test. Never collect mail data.
	afterAuth, onRead func()
}

// SetInboxReader must be called before Router. Leaving it unset registers no route.
func (s *Server) SetInboxReader(reader inboxSource) {
	s.inbox = &inboxService{source: reader, auth: make(chan struct{}, 4),
		reads: make(chan struct{}, 4), pending: make(map[inboxKey]*inboxBatch)}
}

func (s *Server) verifyInbox(c *gin.Context) (domain.Session, error) {
	ctx, cancel := context.WithTimeout(c.Request.Context(), 3*time.Second)
	defer cancel()
	b := s.inbox
	b.verifying.Add(1)
	defer b.verifying.Add(-1)
	select {
	case b.auth <- struct{}{}:
		defer func() { <-b.auth }()
		return s.lookupAdminSession(ctx, c)
	case <-ctx.Done():
		return domain.Session{}, ctx.Err()
	}
}

func (s *Server) historyInbox(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	fail := func(status int, detail any) { c.JSON(status, gin.H{"detail": detail}) }
	r := c.Request
	if site := r.Header.Get("Sec-Fetch-Site"); site != "" && !strings.EqualFold(site, "same-origin") && !strings.EqualFold(site, "none") {
		fail(403, "cross-site request blocked")
		return
	}
	if !sameOrigin(r) {
		fail(403, "cross-origin request blocked")
		return
	}
	session, err := s.verifyInbox(c)
	if errors.Is(err, http.ErrNoCookie) || errors.Is(err, store.ErrNotFound) {
		fail(401, "unauthorized")
		return
	}
	if err != nil {
		fail(502, "session verification failed")
		return
	}
	b := s.inbox
	if b.afterAuth != nil {
		b.afterAuth()
	}
	values := r.URL.Query()
	q, issues := parseInboxQuery(values)
	if len(issues) > 0 {
		fail(422, issues)
		return
	}
	if (values.Has("cursor") && q.Cursor == "") || (values.Has("after") && q.After == "") {
		fail(400, "invalid cursor")
		return
	}
	body, err := b.page(r.Context(), inboxKey{session.AdminID, session.PasswordVersion, q})
	var problem *inbox.Error
	switch {
	case errors.As(err, &problem):
		fail(problem.Status, problem.Detail)
	case err != nil:
		fail(503, "inbox unavailable")
	default:
		c.Data(http.StatusOK, "application/json", body)
	}
}

// Only queued reads can be shared. Once a read has started, even an identical
// request needs its own fresh snapshot (a flag might already have changed).
func (b *inboxService) page(ctx context.Context, key inboxKey) ([]byte, error) {
	b.mu.Lock()
	batch := b.pending[key]
	if batch == nil {
		work, cancel := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
		batch = &inboxBatch{done: make(chan struct{}), cancel: cancel}
		b.pending[key] = batch
		go b.run(work, key, batch)
	}
	batch.waiters++
	b.mu.Unlock()
	select {
	case <-batch.done:
		return batch.body, batch.err
	case <-ctx.Done():
		b.mu.Lock()
		batch.waiters--
		if batch.waiters == 0 {
			if b.pending[key] == batch {
				delete(b.pending, key)
			}
			batch.cancel()
		}
		b.mu.Unlock()
		return nil, ctx.Err()
	}
}

func (b *inboxService) run(ctx context.Context, key inboxKey, batch *inboxBatch) {
	defer close(batch.done)
	defer batch.cancel()
	defer func() {
		if recover() != nil {
			batch.err = errors.New("inbox reader failed")
		}
	}()
	// Give independently authenticated callers a short window only in a burst.
	if b.verifying.Load() >= int64(2*cap(b.auth)) && key.query.After == "" && key.query.Q == "" {
		select {
		case <-time.After(4 * time.Millisecond):
		case <-ctx.Done():
		}
	}
	select {
	case b.reads <- struct{}{}:
		defer func() { <-b.reads }()
	case <-ctx.Done():
	}
	b.mu.Lock()
	if b.pending[key] == batch {
		delete(b.pending, key)
	}
	b.mu.Unlock()
	if batch.err = ctx.Err(); batch.err != nil {
		return
	}
	if b.onRead != nil {
		b.onRead()
	}
	page, err := b.source.Page(ctx, key.query)
	if err != nil {
		batch.err = err
		return
	}
	batch.body, batch.err = json.Marshal(page)
}

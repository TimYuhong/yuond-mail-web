package httpserver

import (
	"context"
	"errors"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"icloud-api/internal/inbox"
	"icloud-api/internal/secure"
)

type inboxStub func(context.Context, inbox.Query) (inbox.Page, error)

func (f inboxStub) Page(ctx context.Context, q inbox.Query) (inbox.Page, error) { return f(ctx, q) }

func TestInboxRouteBoundaries(t *testing.T) {
	env := newAdminAPITestEnv(t)
	cookie, _, _ := env.createSession(t, "inbox-admin", "inbox-password")
	const suffix = "/api/v1/mail-box/inbox"
	env.server.cfg.AdminPath = "/0123456789abcdef0123456789abcdef/admin"
	path := env.server.cfg.AdminPath + suffix
	disabled, err := env.server.Router()
	if err != nil {
		t.Fatal(err)
	}
	env.router = disabled
	check := func(method, target string, status int, session bool, site, origin string) {
		t.Helper()
		w := httptest.NewRecorder()
		r := httptest.NewRequest(method, "https://admin.example.org"+target, nil)
		if session {
			r.AddCookie(cookie)
		}
		if site != "" {
			r.Header.Set("Sec-Fetch-Site", site)
		}
		if origin != "" {
			r.Header.Set("Origin", origin)
		}
		env.router.ServeHTTP(w, r)
		if w.Code != status || w.Header().Get("Cache-Control") != "no-store" || strings.Contains(w.Body.String(), "internal failure") {
			t.Fatalf("%s %s: got %d %q %s", method, target, w.Code, w.Header().Get("Cache-Control"), w.Body.String())
		}
	}
	check("GET", path, 404, true, "", "")
	var calls atomic.Int32
	env.server.SetInboxReader(inboxStub(func(_ context.Context, q inbox.Query) (inbox.Page, error) {
		calls.Add(1)
		switch q.Q {
		case "fault":
			return inbox.Page{}, errors.New("sensitive internal failure")
		case "vault":
			return inbox.Page{}, &inbox.Error{Status: 409, Detail: "vault membership changed"}
		}
		return inbox.Page{Items: []inbox.Item{}}, nil
	}))
	router, err := env.server.Router()
	if err != nil {
		t.Fatal(err)
	}
	env.router = router
	check("GET", "/admin"+suffix, 404, true, "", "")
	check("POST", path, 404, true, "", "")
	check("GET", path+"?limit=0", 401, false, "", "")
	icon := env.server.cfg.AdminPath + "/api/v1/mail-box/sender-icon?domain=example.invalid"
	check("GET", icon, 401, false, "", "")
	check("GET", icon, 403, true, "cross-site", "")
	check("GET", icon, 404, true, "same-origin", "")
	check("GET", path, 403, true, "same-site", "")
	check("GET", path, 403, true, "", "https://other.example.org")
	check("GET", path+"?cursor=", 400, true, "", "")
	check("GET", path+"?after=", 400, true, "", "")
	check("GET", path+"?account_id=0", 422, true, "", "")
	check("GET", path, 200, true, "same-origin", "https://admin.example.org")
	check("GET", path+"?q=vault", 409, true, "", "")
	check("GET", path+"?q=fault", 503, true, "", "")
	if err := env.store.DeleteSession(context.Background(), secure.HashToken(cookie.Value)); err != nil {
		t.Fatal(err)
	}
	check("GET", path, 401, true, "", "")
	if calls.Load() != 3 {
		t.Fatal("unauthorized or invalid request reached the reader")
	}
}

func TestInboxQueryScalars(t *testing.T) {
	p := url.Values{"limit": {"0", "20.0"}, "q": {"旧", "收件箱"}, "account_id": {"1_024"}}
	q, issues := parseInboxQuery(p)
	want := inbox.Query{Limit: 20, Scope: "all", State: "all", AccountID: 1024, Q: "收件箱"}
	if q != want || len(issues) > 0 {
		t.Fatalf("unexpected filters: %+v %v", q, issues)
	}
	p = url.Values{"limit": {"-2"}, "q": {strings.Repeat("收", 201)}, "account_id": {"9223372036854775808"}, "scope": {""}}
	_, issues = parseInboxQuery(p)
	if len(issues) != 4 {
		t.Fatal(issues)
	}
	for i, name := range []string{"limit", "account_id", "scope", "q"} {
		if issues[i]["loc"].([]string)[1] != name {
			t.Fatal(issues)
		}
	}
}

// Hold every read permit until the required waiters have joined. No sleeps
// or assumed timing of a production burst are needed to trigger coalescing.
func TestInboxQueuedSharingAndCancellation(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	var calls atomic.Int32
	var s Server
	s.SetInboxReader(inboxStub(func(context.Context, inbox.Query) (inbox.Page, error) {
		calls.Add(1)
		return inbox.Page{Items: []inbox.Item{}}, nil
	}))
	b := s.inbox
	for range cap(b.reads) {
		b.reads <- struct{}{}
	}
	key := inboxKey{admin: 1, version: 1}
	other := key
	other.admin++
	rotated := key
	rotated.version++
	changed := key
	changed.query.Q = "other"
	start := func(c context.Context, k inboxKey) <-chan error {
		res := make(chan error, 1)
		go func() { _, err := b.page(c, k); res <- err }()
		return res
	}
	abort, stop := context.WithCancel(ctx)
	defer stop()
	abandoned := start(abort, key)
	keep := start(ctx, key)
	second := start(ctx, key)
	rest := []<-chan error{start(ctx, other), start(ctx, rotated), start(ctx, changed)}
	for {
		b.mu.Lock()
		ready := len(b.pending) == 4 && b.pending[key] != nil && b.pending[key].waiters == 3
		b.mu.Unlock()
		if ready {
			break
		}
		select {
		case <-ctx.Done():
			t.Fatal("queries did not share only the exact key")
		case <-time.After(time.Millisecond):
		}
	}
	stop()
	if !errors.Is(<-abandoned, context.Canceled) {
		t.Fatal("expected cancellation")
	}
	for range cap(b.reads) {
		<-b.reads
	}
	for _, res := range append(rest, keep, second) {
		if err := <-res; err != nil {
			t.Fatal(err)
		}
	}
	if calls.Load() != 4 {
		t.Fatal("expected one snapshot per authenticated key")
	}
}

func TestInboxStartedReadNeverShared(t *testing.T) {
	ctx, done := context.WithTimeout(t.Context(), 5*time.Second)
	defer done()
	var s Server
	var calls atomic.Int32
	started, stopped := make(chan struct{}), make(chan struct{})
	s.SetInboxReader(inboxStub(func(ctx context.Context, _ inbox.Query) (inbox.Page, error) {
		if calls.Add(1) == 1 {
			close(started)
			<-ctx.Done()
			close(stopped)
			return inbox.Page{}, ctx.Err()
		}
		return inbox.Page{Items: []inbox.Item{}}, nil
	}))
	first, cancel := context.WithCancel(ctx)
	defer cancel()
	go func() { _, _ = s.inbox.page(first, inboxKey{}) }()
	select {
	case <-started:
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	if _, err := s.inbox.page(ctx, inboxKey{}); err != nil {
		t.Fatal(err)
	}
	cancel()
	select {
	case <-stopped:
	case <-ctx.Done():
		t.Fatal("last waiter did not cancel the reader")
	}
	if calls.Load() != 2 {
		t.Fatal("started snapshot reused")
	}
}

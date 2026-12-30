package httpserver

import (
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"runtime"
	"sync/atomic"
	"testing"
	"time"
)

// Incremental least squares over the duration of the run. Live heap means
// bytes marked during the last GC, not the sum of all objects ever allocated.
type slope81 struct {
	n, x, y, xx, xy float64
}

func (s *slope81) add(hours, value float64) float64 {
	s.n++
	dx := hours - s.x
	s.x += dx / s.n
	s.y += (value - s.y) / s.n
	s.xx += dx * (hours - s.x)
	s.xy += dx * (value - s.y)
	if s.xx == 0 {
		return 0
	}
	return s.xy / s.xx
}

func TestSlope81(t *testing.T) {
	for _, want := range []float64{-2.1, 0, 5.6} {
		var s slope81
		for _, x := range []float64{0, .3, .7, 1.8, 24} {
			if v := s.add(x, 42+x*want); x > 0 && math.Abs(v-want) > 1e-10 {
				t.Fatal(x, v, want)
			}
		}
	}
}

const width81 = 128

// Model 128 independent browser sources exclusively in the test backend.
// Only the test scheduler assigns a source and only during serialized login.
// No caller-supplied address, header or change to trusted proxies / limits.
func clients81(t *testing.T, l *lab79) *atomic.Int32 {
	var slot atomic.Int32
	router := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == l.api+"/auth/login" {
			r.RemoteAddr = fmt.Sprintf("192.0.2.%d:12345", slot.Load()+1)
		}
		l.handler.ServeHTTP(w, r)
	}))
	t.Cleanup(router.Close)
	l.base = router.URL
	l.base = l.edge(t)
	return &slot
}

func checkSessions81(t *testing.T, l *lab79, clients []*http.Client, tokens []string) {
	t.Helper()
	cookies, csrf := map[string]bool{}, map[string]bool{}
	for i, c := range clients {
		cookie := perf79Cookie(t, c, l.base+l.mail+"/inbox")
		if cookies[cookie] || tokens[i] == "" || csrf[tokens[i]] {
			t.Fatalf("shared session or CSRF at slot %d", i)
		}
		cookies[cookie], csrf[tokens[i]] = true, true
	}
	var sessions, distinct int
	labMust79(t, l.db.QueryRowContext(t.Context(), "SELECT count(*),count(distinct csrf) FROM admin_sessions").Scan(&sessions, &distinct))
	if sessions != len(clients) || distinct != len(clients) {
		t.Fatalf("session count %d, unique tokens %d, expected %d", sessions, distinct, len(clients))
	}
}

func logout81(t *testing.T, l lab79, c *http.Client, csrf string) {
	t.Helper()
	l.client, l.csrf = c, csrf
	old := l.replay(t)
	l.request(t, "POST", l.api+"/auth/logout", nil, 204)
	old.request(t, "GET", l.api+"/auth/session", nil, 401)
	old.request(t, "GET", l.mail+"/inbox", nil, 401)
	c.CloseIdleConnections()
}

func TestSustained81(t *testing.T) {
	if os.Getenv("YUOND_RC_SECONDS") == "" {
		t.Skip("isolated Nginx + PostgreSQL release-candidate run")
	}
	if os.Getenv("YUOND_LAB") != "true" || os.Getenv("YUOND_NGINX") != "true" || os.Getenv("YUOND_DIAGNOSTICS") == "true" || os.Getenv("YUOND_SAMPLES") == "true" {
		t.Fatal("requires YUOND_LAB=true, YUOND_NGINX=true, and no per-request traces")
	}
	duration := time.Duration(perf79Int(t, "YUOND_RC_SECONDS", 0, 1, 72*3600)) * time.Second
	t.Setenv("YUOND_STRESS_SECONDS", os.Getenv("YUOND_RC_SECONDS")) // aggregate logs only
	l := newLab79(t, 60000)
	slot := clients81(t, l)
	paths, expected := perf79PGReference(t, l)
	distinct, control := perf79Distinct(t, l)
	logout81(t, *l, l.client, l.csrf)
	clients := make([]*http.Client, width81)
	tokens := make([]string, width81)
	for i := range clients {
		slot.Store(int32(i))
		clients[i], tokens[i] = l.login(t)
		if (i+1)%32 == 0 {
			t.Logf("logged_in=%d", i+1)
		}
	}
	checkSessions81(t, l, clients, tokens)

	// Replace one browser at a time so no synchronized login storm interrupts
	// the run. Scope the V7.9 helper's cleanup callbacks to each rotation.
	rotate := func(i int) {
		slot.Store(int32(i))
		prev := perf79Cookie(t, clients[i], l.base+paths[0])
		if !t.Run("replace", func(t *testing.T) {
			next, csrf := l.login(t)
			if prev == perf79Cookie(t, next, l.base+paths[0]) || csrf == tokens[i] {
				t.Fatal("session reused")
			}
			logout81(t, *l, clients[i], tokens[i])
			clients[i], tokens[i] = next, csrf
		}) {
			t.FailNow()
		}
		checkSessions81(t, l, clients, tokens)
	}
	rotate(0)
	// Cross-session CSRF must be rejected before any session is revoked.
	wrong := *l
	wrong.client, wrong.csrf = clients[0], tokens[1]
	wrong.request(t, "POST", l.api+"/auth/logout", nil, 403)
	checkSessions81(t, l, clients, tokens)
	t.Logf("ready sessions=%d unique_cookies=%d unique_csrf=%d csrf_isolation=ok replay=401", len(clients), width81, width81)

	var total, window, mixed, unique soak80
	var heap, rss slope81
	var batches, rotations int
	checks, pages := l.checks.Load(), l.pages.Load()
	start := time.Now()
	nextSample := start.Add(30 * time.Second)
	rotateEvery := l.srv.cfg.SessionTTL / 2 / width81
	nextRotation := start.Add(rotateEvery)
	worst := 0
	sample := func() {
		res := map[string]any{}
		l.srv.systemResources(res)
		live, ok := res["heap_live_bytes"].(uint64)
		if !ok {
			t.Fatal("GC live bytes unavailable")
		}
		mb := float64(live) / (1024 * 1024)
		elapsed := time.Since(start)
		stats := l.db.Stats()
		r, ok := res["rss_mb"].(float64)
		if !ok {
			t.Fatal("Linux RSS unavailable")
		}
		hs, rs := 0., 0.
		if elapsed >= 5*time.Minute {
			hs, rs = heap.add(elapsed.Hours(), mb), rss.add(elapsed.Hours(), r)
		}
		p := window.quantile(99)
		worst = max(worst, p)
		t.Logf("elapsed_s=%.2f measured=%d authenticated=%d window_n=%d window_p99_ms=%d p50_ms=%d p95_ms=%d p99_ms=%d max_ms=%.2f rotations=%d "+
			"heap_bytes=%v live_mib=%.3f rss_mib=%.2f live_mib_per_h=%.3f rss_mib_per_h=%.3f slope_n=%.0f gc=%v goroutines=%d fds=%v wal_bytes=%v "+
			"pool_open=%d pool_busy=%d waits=%d wait_ms=%d pool_closed_idle=%d pool_closed_lifetime=%d",
			elapsed.Seconds(), total.n, l.checks.Load()-checks, window.n, p, total.quantile(50), total.quantile(95), total.quantile(99), total.maxMS, rotations,
			res["heap_alloc_bytes"], mb, r, hs, rs, heap.n, res["gc_cycles"], runtime.NumGoroutine(), res["open_fds"], res["state_wal_bytes"],
			stats.OpenConnections, stats.InUse, stats.WaitCount, stats.WaitDuration.Milliseconds(), stats.MaxIdleClosed, stats.MaxLifetimeClosed)
		window = soak80{}
		nextSample = time.Now().Add(30 * time.Second)
	}
	for time.Since(start) < duration {
		if time.Now().After(nextRotation) {
			rotations++
			rotate(rotations % width81)
			nextRotation = nextRotation.Add(rotateEvery)
		}
		p, expectedBytes, group := paths, expected, &mixed
		if batches%4 == 3 {
			p, expectedBytes, group = distinct, control, &unique
		}
		result := perf79GoWaves(t, l, clients, p, expectedBytes, width81, 64, false)
		if t.Failed() {
			t.FailNow()
		}
		for _, ms := range result.Times {
			total.add(ms)
			window.add(ms)
			group.add(ms)
		}
		batches++
		if time.Now().After(nextSample) {
			sample()
		}
	}
	elapsed := time.Since(start)
	if window.n > 0 {
		sample()
	}
	auth := l.checks.Load() - checks
	if auth != int64(total.n)+int64(batches*width81) || total.n == 0 {
		t.Fatalf("auth mismatch %d / %d", auth, total.n)
	}
	checkSessions81(t, l, clients, tokens)
	t.Logf("total_s=%.3f width=%d sessions=%d rotations=%d measured=%d authenticated=%d page_runs=%d rps_including_warmup=%.2f p50_ms=%d p95_ms=%d p99_ms=%d worst_window_p99_ms=%d mixed_n=%d mixed_p99_ms=%d distinct_n=%d distinct_p99_ms=%d max_ms=%.2f", elapsed.Seconds(), width81, width81, rotations, total.n, auth, l.pages.Load()-pages, float64(auth)/elapsed.Seconds(), total.quantile(50), total.quantile(95), total.quantile(99), worst, mixed.n, mixed.quantile(99), unique.n, unique.quantile(99), total.maxMS)
	for i, c := range clients {
		logout81(t, *l, c, tokens[i])
	}
	checkSessions81(t, l, nil, nil)
	t.Log("all 128 cookies revoked; replay denied; PostgreSQL sessions=0")
}

// Only successful logins against the throwaway synthetic account. One
// simulated source must still observe the real production rate limiter.
func TestSingleSource81(t *testing.T) {
	if os.Getenv("YUOND_NGINX") != "true" {
		t.Skip("set YUOND_NGINX=true and YUOND_LAB=true")
	}
	l := newLab79(t, 0)
	slot := clients81(t, l)
	logout81(t, *l, l.client, l.csrf)
	for range 8 {
		c, token := l.login(t)
		logout81(t, *l, c, token)
	}
	var data struct {
		Data struct {
			Token string `json:"csrf_token"`
		}
	}
	labMust79(t, json.Unmarshal(l.request(t, "GET", l.api+"/auth/csrf", nil, 200), &data))
	l.csrf = data.Data.Token
	l.request(t, "POST", l.api+"/auth/login", map[string]string{"username": l.username, "password": l.password}, 429)
	checkSessions81(t, l, nil, nil)
	slot.Store(1)
	c, token := l.login(t)
	logout81(t, *l, c, token)
}

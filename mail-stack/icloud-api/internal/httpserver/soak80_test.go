package httpserver

import (
	"math"
	"net/http"
	"os"
	"runtime"
	"testing"
	"time"
)

// A fixed-size histogram keeps the same memory cost for a smoke test or a
// multi-day run. Durations are rounded up to the next millisecond.
type soak80 struct {
	buckets [15002]uint64
	n       uint64
	maxMS   float64
}

func (h *soak80) add(x float64) {
	h.buckets[min(len(h.buckets)-1, int(math.Ceil(x)))]++
	h.n++
	h.maxMS = max(h.maxMS, x)
}
func (h *soak80) quantile(p uint64) int {
	target := (h.n*p + 99) / 100
	var sum uint64
	for i, n := range h.buckets {
		sum += n
		if sum >= target {
			return i
		}
	}
	panic("invalid histogram")
}

// Reserve one login for the revoked-session negative control.
func loginBudget80(d, interval, window time.Duration, sessions int) int {
	return 1 + sessions*int(1+(min(d, window)-1)/interval)
}

func TestSoak80LoginBudget(t *testing.T) {
	if loginBudget80(3*time.Minute, time.Minute, 10*time.Minute, 4) != 13 ||
		loginBudget80(72*time.Hour, 25*time.Minute, 10*time.Minute, 4) != 5 ||
		loginBudget80(210*time.Second, 80*time.Second, 10*time.Minute, 2) != 7 {
		t.Fatal("unexpected login count")
	}
}

func TestSoak80Quantiles(t *testing.T) {
	var h soak80
	for i := 0; i < 100; i++ {
		h.add(float64(i) + 0.3)
	}
	if h.quantile(50) != 50 || h.quantile(95) != 95 || h.quantile(99) != 99 {
		t.Fatal("bad rank")
	}
	h.add(16500)
	if h.quantile(100) != 15001 || h.maxMS != 16500 {
		t.Fatal("overflow hidden")
	}
}

// Keep the reference responses, PostgreSQL, Nginx and the same Go service
// alive between waves. Rotate credentials before the one-hour lab expiry.
func TestSustained80(t *testing.T) {
	if os.Getenv("YUOND_STRESS_SECONDS") == "" {
		t.Skip("set YUOND_STRESS_SECONDS and YUOND_LAB for the isolated soak")
	}
	seconds := perf79Int(t, "YUOND_STRESS_SECONDS", 0, 1, 72*3600)
	width := perf79Int(t, "YUOND_WIDTH", 128, 1, 128)
	sessions := perf79Int(t, "YUOND_SESSIONS", 4, 1, 8)
	bursts := perf79Int(t, "YUOND_STRESS_WAVES", 64, 1, 256)
	if os.Getenv("YUOND_DIAGNOSTICS") == "true" || os.Getenv("YUOND_SAMPLES") == "true" {
		t.Fatal("per-wave traces are only for short runs")
	}
	l := newLab79(t, 60000)
	interval := time.Duration(perf79Int(t, "YUOND_RENEW_SECONDS", 1500, 10, 1800)) * time.Second
	limiter := l.srv.loginLimiter
	if n := loginBudget80(time.Duration(seconds)*time.Second, interval, limiter.window, sessions); n > limiter.limit {
		t.Fatalf("schedule needs %d logins per %s (limit %d), reduce YUOND_SESSIONS or increase YUOND_RENEW_SECONDS", n, limiter.window, limiter.limit)
	}
	if os.Getenv("YUOND_NGINX") == "true" {
		l.base = l.edge(t)
	}
	paths, expected := perf79PGReference(t, l)
	distinct, control := perf79Distinct(t, l)
	clients := make([]*http.Client, sessions)
	tokens := make([]string, sessions)
	clients[0], tokens[0] = l.client, l.csrf
	for i := 1; i < sessions; i++ {
		clients[i], tokens[i] = l.login(t)
	}
	// Long runs must not retain an unbounded history of per-wave samples.
	var total, window soak80
	start := time.Now()
	next := start
	renew := start.Add(interval)
	checks := l.checks.Load()
	pages := l.pages.Load()
	sample := func() {
		resources := map[string]any{}
		l.srv.systemResources(resources)
		t.Logf("heap_bytes=%v wal_bytes=%v gc_cycles=%v process_cpu_s=%v", resources["heap_alloc_bytes"], resources["state_wal_bytes"], resources["gc_cycles"], resources["process_cpu_s"])
		stats := l.db.Stats()
		t.Logf("elapsed_s=%.2f measured=%d window_p99_ms=%d goroutines=%d rss_mb=%v fds=%v pool_open=%d pool_busy=%d waits=%d", time.Since(start).Seconds(), total.n, window.quantile(99), runtime.NumGoroutine(), resources["rss_mb"], resources["open_fds"], stats.OpenConnections, stats.InUse, stats.WaitCount)
		window = soak80{}
	}
	sample()
	next = next.Add(30 * time.Second)
	bench := *l
	batches := 0
	for time.Since(start) < time.Duration(seconds)*time.Second {
		if time.Now().After(renew) {
			for i := range clients {
				bench.client, bench.csrf = clients[i], tokens[i]
				bench.request(t, "POST", l.api+"/auth/logout", nil, 204)
				clients[i].CloseIdleConnections()
				clients[i], tokens[i] = l.login(t)
			}
			renew = time.Now().Add(interval)
			t.Logf("rotated %d sessions at %.2f s", sessions, time.Since(start).Seconds())
		}
		p, b := paths, expected
		if batches%4 == 3 {
			p, b = distinct[:width], control[:width]
		}
		result := perf79GoWaves(t, l, clients, p, b, width, bursts, false)
		for _, ms := range result.Times {
			total.add(ms)
			window.add(ms)
		}
		batches++
		if time.Now().After(next) {
			sample()
			next = time.Now().Add(30 * time.Second)
		}
	}
	elapsed := time.Since(start)
	if window.n > 0 {
		sample()
	}
	auth := l.checks.Load() - checks
	if total.n == 0 || auth != int64(total.n)+int64(batches*width) {
		t.Fatal("missing authenticated responses")
	}
	t.Logf("total_s=%.3f batches=%d width=%d measured=%d authenticated=%d page_runs=%d rps_including_warmup=%.2f p50_ms=%d p95_ms=%d p99_ms=%d max_ms=%.2f", elapsed.Seconds(), batches, width, total.n, auth, l.pages.Load()-pages, float64(auth)/elapsed.Seconds(), total.quantile(50), total.quantile(95), total.quantile(99), total.maxMS)
	for i := range clients {
		bench.client, bench.csrf = clients[i], tokens[i]
		bench.request(t, "POST", l.api+"/auth/logout", nil, 204)
		bench.request(t, "GET", paths[0], nil, 401)
	}
}

package httpserver

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"runtime/metrics"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"icloud-api/internal/inbox"
)

// The independent Node driver remains useful for distinguishing stalls in
// the server and its client. Both drivers send exactly one unmeasured wave.
type perf79Run struct {
	Reports   [][]float64
	ElapsedMS float64
	Markers   []int64
	Gaps      [][2]int64
	Times     []float64
	Pages     int64
}

func perf79Int(t *testing.T, name string, def, low, high int) int {
	t.Helper()
	if raw := os.Getenv(name); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil || n < low || n > high {
			t.Fatalf("%s must be in [%d,%d]", name, low, high)
		}
		return n
	}
	return def
}

func perf79Percentiles(values []float64) [3]float64 {
	x := slices.Clone(values)
	slices.Sort(x)
	if len(x) == 0 {
		return [3]float64{}
	}
	pick := func(p int) float64 { return math.Round(100*x[(len(x)*p+99)/100-1]) / 100 }
	return [3]float64{pick(50), pick(95), pick(99)}
}

func (r *perf79Run) log(t *testing.T, label string) {
	t.Helper()
	if r.ElapsedMS <= 0 || len(r.Times) == 0 {
		t.Fatal("empty load run")
	}
	t.Logf("%s n=%d rps=%.1f p50/95/99_ms=%v", label, len(r.Times), 1e3*float64(len(r.Times))/r.ElapsedMS, perf79Percentiles(r.Times))
}

func perf79Cookie(t *testing.T, c *http.Client, target string) string {
	t.Helper()
	req, err := http.NewRequest("GET", target, nil)
	if err != nil || req.URL.Hostname() != "127.0.0.1" || req.URL.Scheme != "http" || req.URL.User != nil || req.URL.Port() == "" || c.Jar == nil {
		t.Fatal("expected isolated session")
	}
	for _, cookie := range c.Jar.Cookies(req.URL) {
		if cookie.Name == sessionCookie {
			req.AddCookie(cookie)
		}
	}
	if req.Header.Get("Cookie") == "" {
		t.Fatal("no authenticated cookie")
	}
	return req.Header.Get("Cookie")
}

// A digest of canonical JSON per case, then a digest over those binary
// digests in order. These references were captured from the old independent
// reader (f7f6a75 harness, 81f8040 implementation), not from this Go router.
func perf79Frozen(t *testing.T, cases [][]byte, want string) {
	t.Helper()
	sum := sha256.New()
	for _, raw := range cases {
		if !json.Valid(raw) {
			t.Fatal("invalid response JSON")
		}
		dec := json.NewDecoder(bytes.NewReader(raw))
		dec.UseNumber()
		var doc any
		if err := dec.Decode(&doc); err != nil {
			t.Fatal(err)
		}
		var buf bytes.Buffer
		enc := json.NewEncoder(&buf)
		enc.SetEscapeHTML(false)
		if err := enc.Encode(doc); err != nil {
			t.Fatal(err)
		}
		part := sha256.Sum256(bytes.TrimSuffix(buf.Bytes(), []byte("\n")))
		sum.Write(part[:])
	}
	if got := fmt.Sprintf("%x", sum.Sum(nil)); got != want {
		t.Fatalf("%d-case reference changed (%s != %s)", len(cases), got, want)
	}
}

type perf79PageTiming struct {
	start int64
	ms    float64
}
type perf79Probe struct {
	inboxSource
	active, peak atomic.Int64
	mu           sync.Mutex
	pages        []perf79PageTiming
}

func (p *perf79Probe) Page(ctx context.Context, q inbox.Query) (inbox.Page, error) {
	n := p.active.Add(1)
	defer p.active.Add(-1)
	for old := p.peak.Load(); n > old; old = p.peak.Load() {
		if p.peak.CompareAndSwap(old, n) {
			break
		}
	}
	begin := time.Now()
	result, err := p.inboxSource.Page(ctx, q)
	if os.Getenv("YUOND_DIAGNOSTICS") == "true" {
		sample := perf79PageTiming{begin.UnixMilli(), float64(time.Since(begin)) / 1e6}
		p.mu.Lock()
		p.pages = append(p.pages, sample)
		p.mu.Unlock()
	}
	return result, err
}

func perf79CPU() float64 {
	// Go runtime CPU classes, including GC but not time idle. Not additive
	// with request timings. Only meaningful as a bottleneck diagnostic.
	m := []metrics.Sample{{Name: "/cpu/classes/total:cpu-seconds"}, {Name: "/cpu/classes/idle:cpu-seconds"}}
	metrics.Read(m)
	return (m[0].Value.Float64() - m[1].Value.Float64()) * 1e3
}

func perf79Trace(t *testing.T, lab *lab79) func(*perf79Run) {
	if os.Getenv("YUOND_DIAGNOSTICS") != "true" {
		return func(*perf79Run) {}
	}
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	cpu := perf79CPU()
	done := make(chan struct{})
	stop := make(chan struct{})
	var gaps [][2]int64
	go func() {
		defer close(done)
		timer := time.NewTicker(8 * time.Millisecond)
		defer timer.Stop()
		last := time.Now()
		for {
			select {
			case <-stop:
				return
			case <-timer.C:
				now := time.Now()
				if elapsed := now.Sub(last).Milliseconds(); elapsed > 25 {
					gaps = append(gaps, [2]int64{last.UnixMilli(), elapsed})
				}
				last = now
			}
		}
	}()
	var once sync.Once
	finish := func() { once.Do(func() { close(stop); <-done }) }
	t.Cleanup(finish)
	return func(run *perf79Run) {
		finish()
		runtime.ReadMemStats(&after)
		t.Logf("go_cpu_estimate_ms=%.2f gc_cycles=%d gc_pause_ms=%.3f", perf79CPU()-cpu, after.NumGC-before.NumGC, float64(after.PauseTotalNs-before.PauseTotalNs)/1e6)
		if len(run.Markers) != len(run.Reports)+2 {
			t.Fatal("wave markers missing")
		}
		p, ok := lab.srv.inbox.source.(*perf79Probe)
		if ok {
			p.mu.Lock()
			defer p.mu.Unlock()
		}
		for i, wave := range run.Reports {
			begin, end := run.Markers[i+1], run.Markers[i+2]
			inside := func(when int64) bool { return when >= begin && when < end }
			stall := func(data [][2]int64) int64 {
				var highest int64
				for _, v := range data {
					if inside(v[0]) {
						highest = max(highest, v[1])
					}
				}
				return highest
			}
			var pauses []float64
			for j := after.NumGC - min(after.NumGC-before.NumGC, 256); j < after.NumGC; j++ {
				idx := j % 256
				if ns := after.PauseNs[idx]; ns > 5e6 && inside(int64(after.PauseEnd[idx]-ns)/1e6) {
					pauses = append(pauses, float64(ns)/1e6)
				}
			}
			count, slow := 0, 0.0
			if ok {
				for _, s := range p.pages {
					if inside(s.start) {
						count++
						slow = max(slow, s.ms)
					}
				}
			}
			t.Logf("wave=%d p50/95/99_ms=%v page_reads=%d max_page_ms=%.2f max_go_gap_ms=%d max_driver_gap_ms=%d gc_gt5ms=%v", i+1, perf79Percentiles(wave), count, slow, stall(gaps), stall(run.Gaps), pauses)
		}
	}
}

func perf79Waves(t *testing.T, lab *lab79, base string, clients []*http.Client, paths []string, expected [][]byte, volatile []string, unique bool, width, bursts int) perf79Run {
	t.Helper()
	if len(clients) == 0 || len(paths) == 0 || len(paths) != len(expected) || width < 1 || width > 128 || bursts < 1 || unique && len(paths) != (bursts+1)*width {
		t.Fatal("invalid load driver configuration")
	}
	var cookies, hashes []string
	for _, client := range clients {
		cookies = append(cookies, perf79Cookie(t, client, lab.base+paths[0]))
	}
	for _, raw := range expected {
		hashes = append(hashes, fmt.Sprintf("%x", sha256.Sum256(raw)))
	}
	payload, err := json.Marshal(map[string]any{
		"url": base, "cookies": cookies, "width": width, "paths": paths, "bursts": bursts, "headers": map[string]string{"X-Forwarded-For": "127.0.0.1", "X-Real-IP": "127.0.0.1", "X-Forwarded-Proto": "https"},
		"trace": os.Getenv("YUOND_DIAGNOSTICS") == "true", "unique": unique, "expected": hashes, "volatile": volatile,
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), time.Duration(bursts+1)*15*time.Second)
	defer cancel()
	argv := []string{"node", filepath.Join("..", "..", "..", "..", "tests", "console-pg-client.mjs")}
	if core := perf79Int(t, "YUOND_CLIENT_CPU", -1, -1, 65535); core >= 0 {
		argv = append([]string{"taskset", "-c", strconv.Itoa(core)}, argv...)
	}
	cmd := exec.CommandContext(ctx, argv[0], argv[1:]...)
	cmd.Stdin = bytes.NewReader(payload)
	cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "HOME=" + os.Getenv("HOME")}
	checks, pages := lab.checks.Load(), lab.pages.Load()
	report := perf79Trace(t, lab)
	raw, err := cmd.Output()
	if err != nil {
		// Do not print the input containing private session cookies.
		if e, ok := err.(*exec.ExitError); ok {
			t.Logf("node: %.450s", e.Stderr)
		}
		t.Fatal(err)
	}
	var run perf79Run
	if err = json.Unmarshal(raw, &run); err != nil {
		t.Fatal(err)
	}
	report(&run)
	run.verify(t, lab, checks, pages, width, bursts)
	return run
}

// One goroutine per sender, one shared barrier per wave. Do not use testing.T
// fatal methods from worker goroutines. Every request must match the entire
// pre-verified response body. The same engine drives direct and TCP requests.
func perf79GoWaves(t *testing.T, lab *lab79, clients []*http.Client, paths []string, expected [][]byte, width, bursts int, direct bool) perf79Run {
	t.Helper()
	workers := make([]*http.Client, width)
	for i := range workers {
		transport := &http.Transport{MaxConnsPerHost: 1, MaxIdleConnsPerHost: 1}
		defer transport.CloseIdleConnections()
		workers[i] = &http.Client{Timeout: 15 * time.Second, Jar: clients[i%len(clients)].Jar, Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	}
	checks, pages := lab.checks.Load(), lab.pages.Load()
	report := perf79Trace(t, lab)
	var result perf79Run
	var measured time.Time
	for batch := -1; batch < bursts; batch++ {
		var wg sync.WaitGroup
		barrier := make(chan struct{})
		wave := make([]float64, width)
		var start time.Time
		for i, w := range workers {
			wg.Go(func() {
				k := (i + max(0, batch)) % len(paths)
				req, err := http.NewRequestWithContext(t.Context(), "GET", lab.base+paths[k], nil)
				if err != nil {
					t.Error(err)
					return
				}
				<-barrier
				var res *http.Response
				if direct {
					for _, c := range w.Jar.Cookies(req.URL) {
						req.AddCookie(c)
					}
					rec := httptest.NewRecorder()
					lab.handler.ServeHTTP(rec, req)
					res = rec.Result()
				} else {
					res, err = w.Do(req)
					if err != nil {
						t.Error(err)
						return
					}
				}
				data, err := io.ReadAll(res.Body)
				res.Body.Close()
				wave[i] = float64(time.Since(start)) / 1e6
				if err != nil || res.StatusCode != 200 || res.Header.Get("Cache-Control") != "no-store" || !bytes.Equal(data, expected[k]) {
					t.Errorf("case %d mismatch: status %d", k, res.StatusCode)
				}
			})
		}
		start = time.Now()
		if batch == 0 {
			measured = start
		}
		result.Markers = append(result.Markers, start.UnixMilli())
		close(barrier)
		wg.Wait()
		if t.Failed() {
			t.FailNow()
		}
		if batch >= 0 {
			result.Reports = append(result.Reports, wave)
		}
	}
	result.ElapsedMS = float64(time.Since(measured)) / 1e6
	result.Markers = append(result.Markers, time.Now().UnixMilli())
	report(&result)
	result.verify(t, lab, checks, pages, width, bursts)
	return result
}

func (r *perf79Run) verify(t *testing.T, lab *lab79, checks, pages int64, width, bursts int) {
	t.Helper()
	checks = lab.checks.Load() - checks
	r.Pages = lab.pages.Load() - pages
	if len(r.Reports) != bursts || checks != int64((bursts+1)*width) {
		t.Fatalf("waves=%d checks=%d want=%d", len(r.Reports), checks, (bursts+1)*width)
	}
	var p99 []float64
	for _, wave := range r.Reports {
		if len(wave) != width {
			t.Fatal("truncated report")
		}
		r.Times = append(r.Times, wave...)
		p99 = append(p99, perf79Percentiles(wave)[2])
	}
	b := lab.srv.inbox
	b.mu.Lock()
	pending := len(b.pending)
	b.mu.Unlock()
	if pending != 0 || len(b.reads) != 0 || b.verifying.Load() != 0 {
		t.Fatal("inbox not drained")
	}
	if p, ok := b.source.(*perf79Probe); ok {
		if p.active.Load() != 0 || p.peak.Load() > 4 || r.Pages < 1 || r.Pages > checks {
			t.Fatalf("invalid peak=%d active=%d pages=%d", p.peak.Load(), p.active.Load(), r.Pages)
		}
		t.Logf("peak_page_reads=%d", p.peak.Load())
	}
	if os.Getenv("YUOND_SAMPLES") == "true" {
		t.Logf("samples_ms=%v", r.Reports)
	}
	if os.Getenv("YUOND_STRESS_SECONDS") == "" {
		t.Logf("authenticated=%d warmup=%d page_runs=%d wave_p99_ms=%v", checks, width, r.Pages, p99)
	}
}

func perf79List(t *testing.T, client *http.Client, base, path string, headers http.Header, status int) []byte {
	t.Helper()
	r, err := http.NewRequestWithContext(t.Context(), "GET", base+path, nil)
	if err != nil {
		t.Fatal(err)
	}
	for k, v := range headers {
		r.Header[k] = v
	}
	res, err := client.Do(r)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	raw, err := io.ReadAll(res.Body)
	if err != nil || res.StatusCode != status || !strings.HasPrefix(res.Header.Get("Content-Type"), "application/json") || status == 200 && res.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("inbox status %d want %d", res.StatusCode, status)
	}
	return raw
}
func perf79Page(t *testing.T, raw []byte) inbox.Page {
	t.Helper()
	var p inbox.Page
	if err := json.Unmarshal(raw, &p); err != nil || len(p.Items) == 0 {
		t.Fatalf("invalid or empty page: %v", err)
	}
	return p
}
func perf79Path(lab *lab79, q string) string {
	return lab.mail + "/inbox?" + q
}
func perf79Cursors(t *testing.T, lab *lab79) (string, string, string) {
	t.Helper()
	get := func(q string) inbox.Page {
		return perf79Page(t, perf79List(t, lab.client, lab.base, perf79Path(lab, q), nil, 200))
	}
	one := get("")
	if one.FirstCursor == nil || one.NextCursor == nil {
		t.Fatal("missing first page cursors")
	}
	next := "cursor=" + url.QueryEscape(*one.NextCursor)
	second := get(next)
	if second.FirstCursor == nil {
		t.Fatal("missing second cursor")
	}
	return next, url.QueryEscape(*one.FirstCursor), url.QueryEscape(*second.FirstCursor)
}

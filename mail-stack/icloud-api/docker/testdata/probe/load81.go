package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net"
	"net/http/cookiejar"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

const width81 = 128

// One sealed test installation, one generated admin, separate browser jars.
// Bind only to loopback in this container. No proxy headers, test-only bypass,
// configuration changes or external destination.
func login81(api string, i int) *browser {
	b := newBrowser(&net.TCPAddr{IP: net.IPv4(127, 81, 0, byte(i+1))})
	b.login(api)
	return b
}

func session81(b *browser, u *url.URL) string {
	for _, cookie := range b.client.Jar.Cookies(u) {
		if cookie.Name == "icloud_admin_session" && cookie.Value != "" {
			return cookie.Value
		}
	}
	panic("missing admin cookie")
}

func leave81(b *browser, api string, u *url.URL) {
	saved := b.client.Jar.Cookies(u)
	b.call(api+"/auth/logout", struct{}{}, 204)
	// Restore the actual old cookie to test server-side revocation.
	jar, e := cookiejar.New(nil)
	must(e)
	jar.SetCookies(u, saved)
	b.client.Jar = jar
	b.call(api+"/mail-box/inbox", nil, 401)
	b.client.CloseIdleConnections()
}

// A bounded distribution for a single Docker process. Record observed latency
// from barrier release until receipt of the complete validated response.
type latency81 struct {
	bins  [15002]uint64
	count uint64
	max   time.Duration
}

func (h *latency81) record(d time.Duration) {
	h.count++
	h.bins[min(int((d+time.Millisecond-1)/time.Millisecond), len(h.bins)-1)]++
	h.max = max(h.max, d)
}
func (h *latency81) quantile(p uint64) int {
	var acc uint64
	for i, n := range h.bins {
		acc += n
		if acc*100 >= h.count*p {
			return i
		}
	}
	panic("histogram underflow")
}

// Read the API's process counters, not the Go load generator's memory.
func snapshot81(b *browser, box string) map[string]float64 {
	var data struct{ Resources map[string]float64 }
	must(json.Unmarshal(b.call(box+"/performance?window=300", nil, 200), &data))
	return data.Resources
}

func resources81(b *browser, box string) string {
	r := snapshot81(b, box)
	var line strings.Builder
	for _, k := range []string{"uptime_s", "rss_mb", "heap_live_bytes", "gc_cycles", "open_fds", "goroutines", "pg_pool_size", "pg_pool_wait_count", "pg_pool_wait_ms", "pg_pool_closed_idle", "pg_pool_closed_lifetime", "readiness_failures", "state_wal_bytes", "process_cpu_s", "disk_free_mb"} {
		v, ok := r[k]
		if !ok || v < 0 {
			panic("missing sample: " + k)
		}
		fmt.Fprintf(&line, " %s=%g", k, v)
	}
	return line.String()
}

func validate81(group []*browser, u *url.URL) {
	cookies, csrf := map[string]bool{}, map[string]bool{}
	for _, b := range group {
		id := session81(b, u)
		if cookies[id] || b.csrf == "" || csrf[b.csrf] {
			panic("session collision")
		}
		cookies[id], csrf[b.csrf] = true, true
	}
}

func load81(arg string) {
	seconds, e := strconv.Atoi(arg)
	if e != nil || seconds < 1 || seconds > 86400 {
		panic("bad duration")
	}
	api := strings.TrimSuffix(read("admin-path"), "/") + "/api/v1"
	box := api + "/mail-box"
	u, e := url.Parse(origin + box + "/inbox")
	must(e)
	group := make([]*browser, width81)
	// Do not turn login setup into a burst of 128 simultaneous bcrypt calls.
	for offset := 0; offset < width81; offset += 4 {
		var wg sync.WaitGroup
		for j := range 4 {
			i := offset + j
			wg.Go(func() { group[i] = login81(api, i) })
		}
		wg.Wait()
	}
	validate81(group, u)
	other := *group[0]
	other.csrf = group[1].csrf
	other.call(api+"/auth/logout", struct{}{}, 403)
	rotate := func(i int) {
		prev := group[i]
		next := login81(api, i)
		if session81(next, u) == session81(prev, u) || next.csrf == prev.csrf {
			panic("session not rotated")
		}
		leave81(prev, api, u)
		group[i] = next
		validate81(group, u)
	}
	rotate(0)
	fmt.Println("sessions=128 unique_cookies=128 unique_csrf=128 csrf_isolation=403 replay=401")
	routes := []string{"/inbox", "/inbox?scope=vault", "/inbox?state=read", "/inbox?state=unread", "/inbox?account_id=1", "/inbox?scope=external", "/inbox?limit=1", "/inbox?q=Container"}
	refs := make([][]byte, len(routes))
	for i, path := range routes {
		refs[i] = group[0].call(box+path, nil, 200)
	}
	var baseline struct{ Items []message }
	must(json.Unmarshal(refs[0], &baseline))
	if len(baseline.Items) != 1 || baseline.Items[0].Subject != "Container A" || baseline.Items[0].Unread || !baseline.Items[0].Vault || slices.Equal(refs[2], refs[3]) {
		panic("bad input set")
	}
	var total, window latency81
	var elapsed [width81]time.Duration
	wave := func(n int) {
		var wg sync.WaitGroup
		gate := make(chan struct{})
		var start time.Time
		for i, b := range group {
			wg.Go(func() {
				j := (n + i) % len(routes)
				<-gate
				data := b.call(box+routes[j], nil, 200)
				if !bytes.Equal(data, refs[j]) {
					panic("unexpected inbox response")
				}
				elapsed[i] = time.Since(start)
			})
		}
		start = time.Now()
		close(gate)
		wg.Wait()
	}
	wave(0)
	fmt.Println("api_before" + resources81(group[0], box))
	start := time.Now()
	previous := start
	period := time.Duration(seconds) * time.Second
	interval := 30 * time.Minute / width81
	next := start.Add(interval)
	rotations := 0
	worst := 0
	var duration time.Duration
	for n := 0; ; n++ {
		if time.Now().After(next) {
			rotations++
			rotate(rotations % width81)
			next = next.Add(interval)
		}
		wave(n)
		for _, d := range elapsed {
			total.record(d)
			window.record(d)
		}
		// Always account for the final partial window. Only completed,
		// byte-checked waves count toward the duration or the request total.
		now := time.Now()
		duration = now.Sub(start)
		if now.Sub(previous) >= 30*time.Second || duration >= period {
			p99 := window.quantile(99)
			worst = max(worst, p99)
			fmt.Printf("load_ms=%d window_n=%d window_p99_ms=%d requests=%d rotations=%d at_ms=%d%s\n",
				duration.Milliseconds(), window.count, p99, total.count, rotations, now.UnixMilli(), resources81(group[0], box))
			previous = now
			window = latency81{}
			if duration >= period {
				break
			}
		}
	}
	fmt.Printf("docker_s=%.3f rotations=%d requests=%d worst_window_p99_ms=%d rps=%.2f p50_ms=%d p95_ms=%d p99_ms=%d max_ms=%.2f\n", duration.Seconds(), rotations, total.count, worst, float64(total.count)/duration.Seconds(), total.quantile(50), total.quantile(95), total.quantile(99), float64(total.max)/1e6)
	for _, b := range group {
		leave81(b, api, u)
	}
	// Close the pressure clients before observing idle connection retention.
	time.Sleep(time.Second)
	monitor := login81(api, 0)
	fmt.Println("api_after" + resources81(monitor, box))
	leave81(monitor, api, u)
	fmt.Println("all 128 sessions revoked")
}

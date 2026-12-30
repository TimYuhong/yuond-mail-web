package docker

import (
	"bufio"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"icloud-api/docker/internal/light"
)

// A partial log must stay useful after a host or terminal failure, but must
// never be reused to complete another run. Keep it outside the build context.
func progress82(path string) (*os.File, error) {
	if path == "" {
		return nil, nil
	}
	if !filepath.IsAbs(path) {
		return nil, fmt.Errorf("YUOND_DOCKER_PROGRESS must be an absolute new file")
	}
	return os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
}

// Validate complete records before logging or publishing the evidence. Scanf
// accepts trailing text, which might otherwise include accidental debug data.
func metrics82(line, keys string) bool {
	for key := range strings.FieldsSeq(keys) {
		field, rest, _ := strings.Cut(line, " ")
		raw, ok := strings.CutPrefix(field, key+"=")
		v, err := strconv.ParseFloat(raw, 64)
		if !ok || err != nil || v < 0 || math.IsNaN(v) || math.IsInf(v, 0) {
			return false
		}
		line = rest
	}
	return line == ""
}

func scanProbe(t *testing.T, cmd *exec.Cmd, file *os.File, accept func(string) bool) {
	t.Helper()
	stdout, err := cmd.StdoutPipe()
	check80(t, err)
	cmd.Stderr = os.Stderr
	check80(t, cmd.Start())
	defer func() {
		if cmd.ProcessState == nil {
			_ = cmd.Process.Kill()
			_ = cmd.Wait()
		}
	}()
	scanner := bufio.NewScanner(stdout)
	for scanner.Scan() {
		line := scanner.Text()
		if !accept(line) {
			t.Fatal("invalid or interrupted probe stream")
		}
		if file != nil {
			_, err := fmt.Fprintln(file, line)
			check80(t, err)
			check80(t, file.Sync())
		}
		t.Log(line)
	}
	check80(t, scanner.Err())
	check80(t, cmd.Wait())
}

func TestProgress82(t *testing.T) {
	name := filepath.Join(t.TempDir(), "progress")
	f, err := progress82(name)
	check80(t, err)
	check80(t, f.Close())
	for _, path := range []string{name, "relative.log"} {
		if g, err := progress82(path); err == nil {
			g.Close()
			t.Fatal("accepted unsafe progress file")
		}
	}
}

// Reject partial, reordered or spliced traces. The host computes percentiles
// from each delivery, rather than trusting a claimed summary from the client.
type trace83 struct {
	plan                                                     light.Plan
	next                                                     string
	at                                                       int64
	firstUptime, cpu                                         float64
	initialRenewals, initialReconnects, renewals, reconnects float64
	initialCalls, calls                                      float64
	idleStart                                                int64
	idleCPU                                                  float64
	quiet                                                    [2]float64
	latencies                                                []int64
}

func (r *trace83) accept(line string) bool {
	if r.next == "" {
		if line != light.Ready {
			return false
		}
		r.next = "start"
		return true
	}
	if r.next == "logout" {
		if line != light.Done {
			return false
		}
		r.next = "done"
		return true
	}
	if r.next == "done" {
		return false
	}
	if r.next == "mail" {
		var n int
		var sent, smtp, visible int64
		_, e := fmt.Sscanf(line, "mail=%d sent_ms=%d smtp_us=%d visible_us=%d", &n, &sent, &smtp, &visible)
		if e != nil || !metrics82(line, "mail sent_ms smtp_us visible_us") || n != len(r.latencies)+1 ||
			sent < r.at || sent > r.at+1000 || smtp < 1 || visible < smtp || visible > 15000000 {
			return false
		}
		r.at = sent + visible/1000
		r.latencies = append(r.latencies, visible)
		r.next = "before"
		if n == r.plan.Count {
			r.next = "settle"
		}
		return true
	}
	phase, data, ok := strings.Cut(line, " ")
	if !ok || phase != r.next || !metrics82(data, "elapsed_ms "+light.Counters) {
		return false
	}
	v := map[string]float64{}
	for field := range strings.FieldsSeq(data) {
		k, s, _ := strings.Cut(field, "=")
		v[k], _ = strconv.ParseFloat(s, 64)
	}
	at := int64(v["elapsed_ms"])
	if float64(at) != v["elapsed_ms"] || v["idle_sync_calls"] < r.calls {
		return false
	}
	if v["idle_renewals"] < r.renewals || v["idle_reconnects"] < r.reconnects || v["idle_reconnects"] > v["idle_renewals"] || v["pg_pool_in_use"] > v["pg_pool_size"] || v["sqlite_size_bytes"] == 0 {
		return false
	}
	cpu := v["process_cpu_s"]
	if at < r.at || v["uptime_s"] <= 0 || v["rss_mb"] <= 0 || v["open_fds"] <= 0 || cpu < r.cpu || v["idle_sync_failures"] != 0 || v["readiness_failures"] != 0 {
		return false
	}
	if phase != "start" && math.Abs((v["uptime_s"]-r.firstUptime)*1000-float64(at)) > 2000 {
		return false
	}
	switch phase {
	case "start":
		if at > 1000 || v["idle_connected_mailboxes"] != 1 {
			return false
		}
		r.firstUptime = v["uptime_s"]
		r.initialCalls = v["idle_sync_calls"]
		r.initialRenewals, r.initialReconnects = v["idle_renewals"], v["idle_reconnects"]
		r.idleStart, r.idleCPU = at, cpu
		r.next = "before"
	case "before":
		due := r.plan.Due(len(r.latencies) + 1).Milliseconds()
		if at < due || at > due+2000 {
			return false
		}
		if len(r.latencies) == 0 {
			r.quiet[0] = (cpu - r.idleCPU) * 100000 / float64(at-r.idleStart)
		}
		r.next = "mail"
	case "settle":
		r.idleStart, r.idleCPU = at, cpu
		r.next = "finish"
	case "finish":
		if r.plan.Duration >= 30*time.Minute && (v["idle_renewals"] <= r.initialRenewals || v["idle_reconnects"] <= r.initialReconnects || v["idle_renewals"] != v["idle_reconnects"]) {
			return false
		}
		target := r.plan.Duration.Milliseconds()
		if at < target || at > target+2000 || at-r.idleStart < 3000 || v["idle_connected_mailboxes"] != 1 ||
			v["pending_events"] != 0 || v["idle_sync_calls"]-r.initialCalls < float64(r.plan.Count) {
			return false
		}
		r.quiet[1] = (cpu - r.idleCPU) * 100000 / float64(at-r.idleStart)
		r.next = "logout"
	default:
		return false
	}
	r.renewals, r.reconnects = v["idle_renewals"], v["idle_reconnects"]
	r.at, r.cpu, r.calls = at, cpu, v["idle_sync_calls"]
	return true
}

func runLight83(t *testing.T, cmd *exec.Cmd, file *os.File, plan light.Plan, stack *stack85) {
	t.Helper()
	r := trace83{plan: plan}
	start := time.Now()
	scanProbe(t, cmd, file, func(line string) bool {
		if !r.accept(line) {
			return false
		}
		phase, _, _ := strings.Cut(line, " ")
		switch phase {
		case "start", "before", "settle", "finish":
			stack.sample(t, t.Context(), phase)
		}
		return true
	})
	if time.Since(start) < plan.Duration || r.next != "done" || len(r.latencies) != plan.Count || stack.samples != plan.Count+3 {
		t.Fatal("short or incomplete light test")
	}
	t.Logf("full stack verified services=4 samples=%d edge=nginx renewals=%.0f reconnects=%.0f", stack.samples, r.renewals-r.initialRenewals, r.reconnects-r.initialReconnects)
	slices.Sort(r.latencies)
	q := func(p int) float64 { return float64(r.latencies[(p*plan.Count+99)/100-1]) / 1000 }
	slow := 0
	for _, us := range r.latencies {
		if us > 2000000 {
			slow++
		}
	}
	t.Logf("idle_sync_delta=%.0f over_2s=%d", r.calls-r.initialCalls, slow)
	t.Logf("light_ms=%d delivered=%d p50_ms=%.3f p95_ms=%.3f max_ms=%.3f idle_head_cpu_pct=%.4f idle_tail_cpu_pct=%.4f", r.at, plan.Count, q(50), q(95), q(100), r.quiet[0], r.quiet[1])
}

// Synthetic records test the evidence parser only. They never count as a run.
func TestLightContinuity83(t *testing.T) {
	for _, arg := range []string{"", "0", "44", "46", "120", "1799", "1801", "86400"} {
		if _, ok := light.Schedule(arg); ok {
			t.Fatal("unexpected schedule", arg)
		}
	}
	for _, arg := range []string{"45", "1800"} {
		t.Run(arg, func(t *testing.T) {
			p, ok := light.Schedule(arg)
			if !ok || p.Count+1 > 30 || (arg == "1800" && p.Due(p.Count) <= 27*time.Minute) {
				t.Fatal(p)
			}
			r := trace83{plan: p}
			check := func(line string) {
				t.Helper()
				if !r.accept(line) {
					t.Fatal("rejected", line)
				}
			}
			reject := func(line string) {
				t.Helper()
				copy := r
				if copy.accept(line) {
					t.Fatal("accepted", line)
				}
			}
			sample := func(phase string, at time.Duration, n int) string {
				rotation := 0
				if at > 27*time.Minute {
					rotation = 1
				}
				return fmt.Sprintf("%s elapsed_ms=%d uptime_s=%g process_cpu_s=%g rss_mb=24 heap_live_bytes=1234567 open_fds=30 goroutines=25 idle_push_count=%d idle_sync_calls=%d idle_sync_failures=0 idle_connected_mailboxes=1 idle_retrying_accounts=0 pg_pool_wait_count=0 readiness_failures=0 pending_events=0 sqlite_size_bytes=4096 state_wal_bytes=8192 pg_pool_size=2 pg_pool_in_use=1 pg_pool_max=10 state_pool_wait_count=0 state_read_pool_wait_count=0 idle_renewals=%d idle_reconnects=%d archive_bytes=500 archive_files=1", phase, at.Milliseconds(), at.Seconds()+5, at.Seconds()/1000, n+1, n+1, rotation, rotation)
			}
			check(light.Ready)
			reject(light.Done)
			start := sample("start", 0, 0)
			reject(start + " extra=0")
			reject(strings.Replace(start, "rss_mb=24", "rss_mb=NaN", 1))
			check(start)
			for i := 1; i <= p.Count; i++ {
				at := p.Due(i)
				line := sample("before", at, i-1)
				reject(sample("before", at-time.Second, i-1))
				reject(strings.Replace(line, "sync_failures=0", "sync_failures=1", 1))
				if i == 27 {
					line = strings.NewReplacer("connected_mailboxes=1", "connected_mailboxes=0", "retrying_accounts=0", "retrying_accounts=1").Replace(line)
				}
				check(line)
				reject(line)
				mail := fmt.Sprintf("mail=%d sent_ms=%d smtp_us=4000 visible_us=211000", i, at.Milliseconds())
				reject(strings.Replace(mail, "211000", "2000", 1))
				reject(strings.Replace(mail, "mail=", "mail=9", 1))
				check(mail)
				reject(mail)
			}
			check(sample("settle", p.Due(p.Count)+time.Second, p.Count-1))
			end := sample("finish", p.Duration, p.Count)
			if arg == "1800" {
				reject(strings.Replace(end, "idle_reconnects=1", "idle_reconnects=0", 1))
				reject(strings.Replace(end, "idle_renewals=1", "idle_renewals=0", 1))
			}
			reject(sample("finish", p.Duration-time.Millisecond, p.Count))
			reject(sample("finish", p.Duration, p.Count-1))
			reject(strings.Replace(end, "pending_events=0", "pending_events=1", 1))
			reject(strings.Replace(end, fmt.Sprintf("uptime_s=%g", p.Duration.Seconds()+5), "uptime_s=10", 1))
			reject(light.Done)
			check(end)
			check(light.Done)
			reject(light.Done)
			if r.next != "done" || math.Abs(r.quiet[0]-0.1) > 1e-6 || math.Abs(r.quiet[1]-0.1) > 1e-6 {
				t.Fatal("bad idle accounting", r.quiet)
			}
		})
	}
}

package docker

import (
	"fmt"
	"math"
	"os"
	"os/exec"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"icloud-api/docker/internal/light"
)

// Reject partial, reordered or spliced traces. The host computes percentiles
// from each delivery, rather than trusting a claimed summary from the client.
type trace83 struct {
	plan             light.Plan
	next             string
	at               int64
	firstUptime, cpu float64
	idleStart        int64
	idleCPU          float64
	quiet            [2]float64
	latencies        []int64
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
		target := r.plan.Duration.Milliseconds()
		if at < target || at > target+2000 || at-r.idleStart < 3000 || v["idle_connected_mailboxes"] != 1 ||
			v["pending_events"] != 0 || v["idle_sync_calls"] < 1 {
			return false
		}
		r.quiet[1] = (cpu - r.idleCPU) * 100000 / float64(at-r.idleStart)
		r.next = "logout"
	default:
		return false
	}
	r.at, r.cpu = at, cpu
	return true
}

func runLight83(t *testing.T, cmd *exec.Cmd, file *os.File, plan light.Plan) {
	t.Helper()
	r := trace83{plan: plan}
	start := time.Now()
	scanProbe(t, cmd, file, r.accept)
	if time.Since(start) < plan.Duration || r.next != "done" || len(r.latencies) != plan.Count {
		t.Fatal("short or incomplete light test")
	}
	slices.Sort(r.latencies)
	q := func(p int) float64 { return float64(r.latencies[(p*plan.Count+99)/100-1]) / 1000 }
	t.Logf("light_ms=%d delivered=%d p50_ms=%.3f p95_ms=%.3f max_ms=%.3f idle_head_cpu_pct=%.4f idle_tail_cpu_pct=%.4f", r.at, plan.Count, q(50), q(95), q(100), r.quiet[0], r.quiet[1])
}

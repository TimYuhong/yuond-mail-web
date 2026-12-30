package docker

import (
	"bufio"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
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

// Cross-check the in-container probe's monotonic clock, per-window counts,
// rotations, uptime and final summary on the host before any fault injection.
type trace82 struct {
	target, elapsed, wall         int64
	requests, rotations, worst    int64
	uptime                        float64
	ready, summary, idle, revoked bool
}

const sessions82 = "sessions=128 unique_cookies=128 unique_csrf=128 csrf_isolation=403 replay=401"

func (r *trace82) accept(line string) bool {
	switch {
	case !r.ready:
		r.ready = line == sessions82
		return r.ready
	case r.uptime == 0:
		_, err := fmt.Sscanf(line, "api_before uptime_s=%f", &r.uptime)
		return err == nil && r.uptime > 0
	case r.elapsed < r.target:
		var elapsed, n, p99, requests, rotations, wall int64
		var uptime, rss, live float64
		_, err := fmt.Sscanf(line, "load_ms=%d window_n=%d window_p99_ms=%d requests=%d rotations=%d at_ms=%d uptime_s=%f rss_mb=%f heap_live_bytes=%f",
			&elapsed, &n, &p99, &requests, &rotations, &wall, &uptime, &rss, &live)
		// One wave is 128 validated responses. Require a read sample every
		// 30 seconds plus at most one client timeout. The last can be shorter.
		delta := elapsed - r.elapsed
		if err != nil || delta <= 0 || delta > 45000 || (delta < 30000 && elapsed < r.target) ||
			n <= 0 || n%128 != 0 || r.requests+n != requests || p99 < 1 ||
			!(uptime > r.uptime && rss > 0 && live > 0) || wall <= r.wall ||
			(r.wall != 0 && wall-r.wall > 45000) {
			return false
		}
		// One slot is renewed every 1800/128 s, between waves. A rotation
		// falling inside the final in-flight wave need not have run yet.
		due := elapsed * 128 / 1800000
		if rotations < r.rotations || rotations < due-1 || rotations > due+1 {
			return false
		}
		r.elapsed, r.wall, r.uptime = elapsed, wall, uptime
		r.requests, r.rotations, r.worst = requests, rotations, max(r.worst, p99)
		return true
	case !r.summary:
		var seconds float64
		var rotations, requests, worst int64
		_, err := fmt.Sscanf(line, "docker_s=%f rotations=%d requests=%d worst_window_p99_ms=%d", &seconds, &rotations, &requests, &worst)
		r.summary = err == nil && math.Abs(seconds*1000-float64(r.elapsed)) < 1.1 &&
			requests == r.requests && rotations == r.rotations && worst == r.worst
		return r.summary
	case !r.idle:
		var uptime float64
		_, err := fmt.Sscanf(line, "api_after uptime_s=%f", &uptime)
		r.idle = err == nil && uptime > r.uptime
		return r.idle
	case !r.revoked:
		r.revoked = line == "all 128 sessions revoked"
		return r.revoked
	default:
		return false
	}
}

func runLoad82(t *testing.T, cmd *exec.Cmd, file *os.File, duration time.Duration) {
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
	r := trace82{target: duration.Milliseconds()}
	scanner := bufio.NewScanner(stdout)
	for scanner.Scan() {
		line := scanner.Text()
		if !r.accept(line) {
			t.Fatalf("invalid or interrupted load stream after %d ms", r.elapsed)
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
	if !r.revoked {
		t.Fatal("incomplete session test")
	}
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

func TestLoadContinuity82(t *testing.T) {
	// Simulate a full day of telemetry, including the last incomplete
	// 30-second window. This validates accounting only, never throughput.
	r := trace82{target: 86400000}
	check := func(line string) {
		t.Helper()
		if !r.accept(line) {
			t.Fatal(line)
		}
	}
	reject := func(line string) {
		t.Helper()
		c := r
		if c.accept(line) {
			t.Fatal("unexpected acceptance", line)
		}
	}
	check(sessions82)
	check("api_before uptime_s=2")
	for i := int64(1); r.elapsed < r.target; i++ {
		ms := min(i*30001, r.target)
		line := fmt.Sprintf("load_ms=%d window_n=128 window_p99_ms=22 requests=%d rotations=%d at_ms=%d uptime_s=%g rss_mb=50 heap_live_bytes=8000000",
			ms, i*128, ms*128/1800000, 1000000+ms, 2+float64(ms)/1000)
		if i == 1 {
			reject(strings.Replace(line, "n=128", "n=127", 1))
			reject(strings.Replace(line, "requests=128", "requests=256", 1))
			reject(strings.Replace(line, "rotations=2", "rotations=0", 1))
			reject(strings.Replace(line, "30001", "65000", 1))
			reject(strings.Replace(line, "uptime_s=32", "uptime_s=1", 1))
		}
		check(line)
		reject(line)
	}
	reject("all 128 sessions revoked")
	last := "docker_s=86400.000 rotations=6144 requests=368640 worst_window_p99_ms=22"
	reject(strings.Replace(last, "86400", "86399", 1))
	reject(strings.Replace(last, "368640", "368512", 1))
	check(last)
	check("api_after uptime_s=86410")
	check("all 128 sessions revoked")
	reject(sessions82)
}

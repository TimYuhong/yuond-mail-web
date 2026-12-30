package httpserver

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"testing/synctest"
	"time"

	"icloud-api/internal/inbox"
	"icloud-api/internal/viewer"
)

// Make the outage, simultaneous probe arrivals and timeout deterministic.
func TestReadinessCoalescing(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var g probeGroup
		release := make(chan struct{})
		probe := func(ctx context.Context) bool {
			select {
			case <-release:
				return true
			case <-ctx.Done():
				return false
			}
		}
		caller, cancel := context.WithCancel(t.Context())
		first := make(chan bool, 1)
		go func() { first <- g.check(caller, probe) }()
		synctest.Wait()
		results := make(chan bool, 128)
		for range cap(results) {
			go func() { results <- g.check(t.Context(), probe) }()
		}
		synctest.Wait()
		cancel()
		if <-first {
			t.Fatal("cancelled caller was marked ready")
		}
		close(release)
		for range cap(results) {
			if !<-results {
				t.Fatal("one caller cancelled a shared check")
			}
		}
		if g.total.Load() != 1 || g.failed.Load() != 0 {
			t.Fatal("concurrent probes were not combined")
		}
		stalled := func(ctx context.Context) bool { <-ctx.Done(); return true }
		if g.check(t.Context(), stalled) || g.failed.Load() != 1 {
			t.Fatal("deadline reported as success")
		}
		if !g.check(t.Context(), probe) || g.total.Load() != 3 {
			t.Fatal("stale result after recovery")
		}
		if g.check(t.Context(), func(context.Context) bool { panic("driver failure") }) || !g.check(t.Context(), probe) {
			t.Fatal("failed probe broke later checks")
		}
	})
}

func checkProbe(t *testing.T, router http.Handler, path string, want int) {
	t.Helper()
	expected := `{"status":"ok"}`
	if want == 503 {
		expected = `{"status":"unavailable"}`
	}
	for _, method := range []string{"GET", "HEAD"} {
		w := httptest.NewRecorder()
		router.ServeHTTP(w, httptest.NewRequestWithContext(t.Context(), method, path, nil))
		if w.Code != want || w.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("%s %s status=%d, want %d", method, path, w.Code, want)
		}
		if method == "GET" && w.Body.String() != expected || method == "HEAD" && w.Body.Len() != 0 {
			t.Fatalf("unexpected probe details on %s %s", method, path)
		}
	}
}

func TestReadinessDependencies(t *testing.T) {
	env := newAdminAPITestEnv(t)
	s := env.server
	listening := true
	s.SetReadinessChecker(func() bool { return listening })
	t.Setenv("ICLOUD_API_EVENTS_ENABLED", "false")
	t.Setenv("ICLOUD_API_IDLE_ENABLED", "false")
	t.Setenv("PUBLIC_SHORT_ORIGIN", "")
	path := filepath.Join(t.TempDir(), "private-state.db")
	s.cfg.InboxStatePath = path
	db := env.store.DB()
	labMust79(t, inbox.PrepareEmpty(t.Context(), db, path))
	owner, err := inbox.OpenOwner(path)
	labMust79(t, err)
	defer owner.Close()
	reader, err := inbox.Open(db, path)
	labMust79(t, err)
	defer reader.Close()
	s.SetInboxReader(reader)
	box := viewer.New(db, reader.StateDB(), t.TempDir())
	defer box.Close()
	labMust79(t, s.SetNext(box, owner.DB))
	router, err := s.Router()
	labMust79(t, err)
	checkProbe(t, router, "/readyz", 503)
	stop, err := s.StartEvents(t.Context())
	labMust79(t, err)
	defer stop()
	checkProbe(t, router, "/readyz", 200)
	listening = false
	checkProbe(t, router, "/readyz", 503)
	checkProbe(t, router, "/livez", 200)
	listening = true
	viewer79SQL(t, owner.DB, "PRAGMA query_only=ON")
	checkProbe(t, router, "/readyz", 503)
	viewer79SQL(t, owner.DB, "PRAGMA query_only=OFF")
	viewer79SQL(t, owner.DB, `UPDATE meta SET v='0' WHERE k='seeded'`)
	checkProbe(t, router, "/readyz", 503)
	viewer79SQL(t, owner.DB, `UPDATE meta SET v='1' WHERE k='seeded'`)
	checkProbe(t, router, "/readyz", 200)
	resources := map[string]any{}
	s.systemResources(resources)
	if resources["state_pool_max"] != 1 || resources["state_read_pool_max"] != 4 || resources["state_wal_bytes"] == nil || resources["sqlite_size_bytes"] == nil {
		t.Fatal("state resources missing")
	}
	// SQLite can keep serving its open descriptors even if the mounted file
	// disappears or is swapped for a same-sized file. Never modify the live DB.
	original := s.cfg.InboxStatePath
	s.cfg.InboxStatePath = filepath.Join(t.TempDir(), "replacement")
	checkProbe(t, router, "/readyz", 503)
	for _, suffix := range []string{"", "-wal", "-shm"} {
		labMust79(t, os.WriteFile(s.cfg.InboxStatePath+suffix, []byte("wrong"), 0600))
	}
	checkProbe(t, router, "/readyz", 503)
	s.cfg.InboxStatePath = original
	checkProbe(t, router, "/readyz", 200)
	labMust79(t, reader.Close())
	checkProbe(t, router, "/readyz", 503)
	checkProbe(t, router, "/livez", 200)
}

func TestReadinessMetrics(t *testing.T) {
	env, cookie := eventFixture(t)
	path := eventBase + "/performance"
	if w := env.request(t, "GET", path, nil, "", nil, ""); w.Code != 401 || bytes.Contains(w.Body.Bytes(), []byte("resources")) {
		t.Fatal("anonymous metrics")
	}
	w := env.request(t, "GET", path, nil, "", []*http.Cookie{cookie}, "")
	if w.Code != 200 || w.Header().Get("Cache-Control") != "no-store" {
		t.Fatal("missing authenticated performance snapshot")
	}
	var body struct{ Resources map[string]float64 }
	labMust79(t, json.Unmarshal(w.Body.Bytes(), &body))
	keys := []string{"pg_pool_max", "pg_pool_closed_idle", "pg_pool_closed_idle_time", "pg_pool_closed_lifetime", "heap_live_bytes", "pg_pool_wait_count", "pg_pool_wait_ms", "pg_pool_in_use", "state_pool_in_use", "heap_alloc_bytes", "heap_goal_bytes", "gc_cycles", "readiness_checks", "readiness_failures"}
	if runtime.GOOS == "linux" {
		keys = append(keys, "process_cpu_s", "rss_mb", "open_fds")
	}
	for _, k := range keys {
		if n, ok := body.Resources[k]; !ok || n < 0 {
			t.Fatalf("missing resource %s", k)
		}
	}
	for _, s := range []string{"private subject", `"123456"`, "notify@example.test", cookie.Value} {
		if bytes.Contains(w.Body.Bytes(), []byte(s)) {
			t.Fatal("private resource value")
		}
	}
}

// Only exercise the disposable cluster created by testpg.StartWithRestart.
func TestReadinessPostgresRestart(t *testing.T) {
	l := newLab79(t, 0)
	checkProbe(t, l.handler, "/readyz", 200)
	// The listener holds one pool slot. Limit to one further session and
	// simulate a readable standby on that transaction path, without writes.
	maxOpen := l.db.Stats().MaxOpenConnections
	l.db.SetMaxOpenConns(2)
	viewer79SQL(t, l.db, "SET default_transaction_read_only = on")
	checkProbe(t, l.handler, "/readyz", 503)
	viewer79SQL(t, l.db, "SET default_transaction_read_only = off")
	l.db.SetMaxOpenConns(maxOpen)
	checkProbe(t, l.handler, "/readyz", 200)
	var started time.Time
	l.restartPG(func() {
		checkProbe(t, l.handler, "/livez", 200)
		checkProbe(t, l.handler, "/readyz", 503)
		l.request(t, "GET", "/healthz", nil, 503)
		started = time.Now()
	})
	for {
		w := httptest.NewRecorder()
		l.handler.ServeHTTP(w, httptest.NewRequestWithContext(t.Context(), "GET", "/readyz", nil))
		if w.Code == 200 {
			break
		}
		if w.Code != 503 || time.Since(started) > 12*time.Second {
			t.Fatal("readiness did not recover")
		}
		time.Sleep(25 * time.Millisecond)
	}
	recovered := time.Since(started)
	l.request(t, "GET", l.mail+"/inbox", nil, 200)
	var p struct{ Resources map[string]float64 }
	labMust79(t, json.Unmarshal(l.request(t, "GET", l.mail+"/performance", nil, 200), &p))
	if p.Resources["readiness_failures"] < 2 || p.Resources["event_backlog_probe_ok"] != 1 || p.Resources["mail_events_enabled"] != 1 {
		t.Fatal("event consumer or failure telemetry not recovered")
	}
	t.Logf("PostgreSQL restart to readiness (incl. LISTEN reacquisition): %s; original authenticated session still valid", recovered)
}

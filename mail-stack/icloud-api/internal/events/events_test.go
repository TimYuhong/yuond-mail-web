package events

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/quick"
	"time"

	"icloud-api/internal/domain"
)

func TestBulkFlagsFanout(t *testing.T) {
	h := NewHub(4, 1)
	global, first, second, other := h.Subscribe(0), h.Subscribe(1), h.Subscribe(2), h.Subscribe(3)
	h.PublishFlags(map[int64]struct{}{1: {}, 2: {}})
	for i, sub := range []*Subscription{global, first, second, other} {
		defer sub.Close()
		if i == 3 {
			if len(sub.queue) != 0 {
				t.Fatal("unrelated mailbox received an event")
			}
			continue
		}
		if len(sub.queue) != 1 {
			t.Fatal("expected one refresh per stream")
		}
		if e := <-sub.Next(); e.Kind != "change" || e.Alias != int64(i) || e.Message != 0 {
			t.Fatalf("unexpected change: %+v", e)
		}
	}
}

func TestHubIsolationOverflowReplay(t *testing.T) {
	h := NewHub(3, 1)
	g, a, b := h.Subscribe(0), h.Subscribe(11), h.Subscribe(12)
	if g == nil || a == nil || b == nil || h.Subscribe(0) != nil || h.Subscribe(11) != nil {
		t.Fatal("subscription cap")
	}
	for n := int64(1); n <= 33; n++ {
		sig := Signal{Alias: 11, Kind: "insert", Event: n, Message: n}
		if !h.Publish(sig) || h.Publish(sig) {
			t.Fatal("ID dedup")
		}
		if got := <-a.Next(); got.Message != n {
			t.Fatalf("wrong message %d", got.Message)
		}
	}
	if got := <-g.Next(); got.Kind != "change" || got.Message != 0 || got.Alias != 0 {
		t.Fatalf("leak on overflow %+v", got)
	}
	if len(b.queue) != 0 {
		t.Fatal("cross-mailbox fanout")
	}
	_, _, n, _ := h.Stats()
	if n != 32 {
		t.Fatalf("lost=%d", n)
	}
	for _, s := range []*Subscription{a, b, g} {
		s.Close()
		s.Close()
	}
	if n, m, _, _ := h.Stats(); n+m != 0 {
		t.Fatal("leak on repeated close")
	}
}
func TestFanoutDuringUnsubscribe(t *testing.T) {
	h := NewHub(200, 100)
	var wg sync.WaitGroup
	for n := range 80 {
		wg.Go(func() {
			for j := range 100 {
				s := h.Subscribe(int64(n % 4))
				h.Publish(Signal{Alias: 1, Event: int64(n*100 + j + 1)})
				if j%13 == 0 {
					h.Calibrate()
				}
				s.Close()
			}
		})
	}
	wg.Wait()
	if n, m, _, _ := h.Stats(); n+m != 0 {
		t.Fatal("subscription leak")
	}
}
func TestPerformancePrivacyAndBoundedSnapshots(t *testing.T) {
	p := NewPerformance(true)
	if err := p.Ingest([]byte(`{"samples":[{"name":"list_ms","ms":4.1},{"name":"failed@private.invalid","ms":5}]}`)); err == nil {
		t.Fatal("invalid name")
	}
	if len(p.series) > 0 {
		t.Fatal("partial batch recorded")
	}
	for _, b := range []string{`[]`, `{"name":"list_ms","ms":null}`, `{"name":"list_ms","ms":false}`, `{"name":"list_ms","ms":1e500}`, `{"name":"list_ms","ms":-1}`, `{"samples":[]}`} {
		if err := p.Ingest([]byte(b)); err == nil {
			t.Fatal("accepted invalid sample")
		}
	}
	for j := range 500 {
		p.Delivery("server.archive_lag_ms", float64(1000+j), "private@example.invalid")
		if err := p.Ingest([]byte(`{"samples":[{"name":"list_ms","ms":3},{"name":"list_ms","ms":7}]}`)); err != nil {
			t.Fatal(err)
		}
	}
	for _, window := range []int{300, 3600, 86400} {
		snap := p.Snapshot(window)
		rendered, _ := json.Marshal(snap)
		if strings.Contains(string(rendered), "private") || len(p.slow) > 200 {
			t.Fatal("unbounded diagnostic or invalid dimension")
		}
		metrics := snap["metrics"].(map[string]latency)
		if metrics["client.list_ms"].Count != 1000 || metrics["server.archive_lag_ms"].Count != 500 {
			t.Fatal("incorrect metric counts")
		}
	}
	if p.Snapshot(13) != nil {
		t.Fatal("unsupported window")
	}
}
func TestIdleConnectionAndCatchUp(t *testing.T) {
	account := domain.Account{ID: 1, IMAPUsername: "notify@example.invalid", IMAPHost: "imap.example.invalid", IMAPPort: 993, Enabled: true, PasswordCiphertext: "encrypted"}
	var discovered atomic.Bool
	disconnect := make(chan struct{})
	ids := make(chan int64, 16)
	count := atomic.Int32{}
	fixture := func(ctx context.Context, ep endpoint) (net.Conn, error) {
		n := count.Add(1)
		client, peer := net.Pipe()
		go func() {
			defer peer.Close()
			peer.SetDeadline(time.Now().Add(3 * time.Second))
			fmt.Fprint(peer, "* OK [CAPABILITY IMAP4rev1 IDLE] ready\r\n")
			r := bufio.NewReader(peer)
			for {
				line, err := r.ReadString('\n')
				if err != nil {
					return
				}
				parts := strings.Fields(line)
				if len(parts) < 2 {
					return
				}
				tag := parts[0]
				switch parts[1] {
				case "CAPABILITY":
					fmt.Fprint(peer, "* CAPABILITY IMAP4rev1 IDLE\r\n")
				case "LOGIN":
				case "EXAMINE":
					fmt.Fprint(peer, "* 1 EXISTS\r\n")
				case "IDLE":
					fmt.Fprint(peer, "+ idling\r\n")
					if n == 1 {
						for i := range 18 {
							fmt.Fprintf(peer, "* %d EXISTS\r\n", i+2)
						}
						select {
						case <-disconnect:
						case <-time.After(3 * time.Second):
						}
						return
					}
					_, _ = r.ReadString('\n')
					return
				default:
					return
				}
				fmt.Fprintf(peer, "%s OK complete\r\n", tag)
			}
		}()
		return client, nil
	}
	i := NewIdle(func(context.Context) ([]domain.Account, error) {
		if discovered.Load() {
			return nil, nil
		}
		b := account
		b.ID = 2
		return []domain.Account{account, b}, nil
	}, func(string) (string, error) { return "synthetic", nil }, func(id int64, _ time.Time) bool { ids <- id; return true }, NewPerformance(true))
	i.adaptive = false
	i.dial = fixture
	i.backoff = 5 * time.Millisecond
	i.debounce = 25 * time.Millisecond
	stop := i.Start(t.Context())
	defer stop()
	for n, want := range []int64{1, 2, 1, 2} {
		if n == 2 {
			close(disconnect)
		}
		select {
		case id := <-ids:
			if id != want {
				t.Fatalf("queued id=%d", id)
			}
		case <-time.After(2 * time.Second):
			t.Fatalf("missing catchup, state=%v", i.Stats())
		}
	}
	if count.Load() != 2 || i.Stats()["coalesced_events"].(uint64) == 0 {
		t.Fatalf("duplicate mailbox watchers or burst not merged: %v # %d", i.Stats(), count.Load())
	}
	if ok, err := i.Status(account.IMAPUsername); !ok || err != "" {
		t.Fatalf("not connected: %v", i.Stats())
	}
	discovered.Store(true)
	i.Discover()
	waitFor(t, func() bool { return i.Stats()["total_mailboxes"] == 0 })
}
func waitFor(t *testing.T, f func() bool) {
	t.Helper()
	deadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) {
		if f() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("timed out waiting for condition")
}

func TestAdaptiveDelayBound(t *testing.T) {
	var b idleBurst
	now := time.Now()
	for n := range 1000 {
		d := b.delay(now.Add(time.Duration(n) * time.Millisecond))
		if n == 0 && d != 0 || n > 0 && (d < 50*time.Millisecond || d > 150*time.Millisecond) {
			t.Fatalf("delay %v at %d", d, n)
		}
	}
	if got := b.delay(now.Add(2 * time.Second)); got != 0 {
		t.Fatal("quiet period must reset")
	}
}

func TestIdleNeverForwardsLocalFallback(t *testing.T) {
	t.Setenv("MADDY_IMAP_USER", "same@example.invalid")
	t.Setenv("MADDY_IMAP_SNI", "local.invalid")
	t.Setenv("MADDY_IMAP_PORT", "993")
	t.Setenv("MADDY_IMAP_HOST", "127.0.0.1")
	t.Setenv("MADDY_IMAP_PASSWORD", "synthetic")
	i := NewIdle(nil, func(string) (string, error) { return "", context.Canceled }, nil, nil)
	i.dial = func(context.Context, endpoint) (net.Conn, error) {
		t.Fatal("must not dial using a mismatched local credential")
		return nil, context.Canceled
	}
	for _, ep := range []endpoint{
		{"other.invalid", "other.invalid", "same@example.invalid", 993},
		{"127.0.0.1", "local.invalid", "same@example.invalid", 1993},
		{"127.0.0.1", "local.invalid", "other@example.invalid", 993},
	} {
		if i.session(t.Context(), &mailbox{endpoint: ep}) != idleHandshakeFailed {
			t.Fatal("unexpected session")
		}
	}
}

func TestDeliveryIsolationProperty(t *testing.T) {
	property := func(ids []byte, target byte) bool {
		h := NewHub(3, 1)
		address := int64(target%5) + 1
		private := h.Subscribe(address)
		all := h.Subscribe(0)
		seen := map[int64]bool{}
		for _, raw := range ids {
			alias := int64(raw%5) + 1
			event := int64(raw) + 1
			ok := h.Publish(Signal{Kind: "insert", Event: event, Alias: alias})
			if ok == seen[event] {
				return false
			}
			seen[event] = true
			if ok {
				if len(all.queue) != 1 || (<-all.Next()).Event != event {
					return false
				}
				if alias == address && (len(private.queue) != 1 || (<-private.Next()).Event != event) {
					return false
				}
			}
			if len(all.queue) != 0 || len(private.queue) != 0 {
				return false
			}
		}
		return true
	}
	if err := quick.Check(property, &quick.Config{MaxCount: 512}); err != nil {
		t.Error(err)
	}
}

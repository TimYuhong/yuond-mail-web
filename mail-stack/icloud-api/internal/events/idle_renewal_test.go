package events

import (
	"bufio"
	"context"
	"fmt"
	"net"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"icloud-api/internal/domain"
)

// Use the actual IMAP client on a pipe and a virtual clock. The peer
// advertises no new mail, so re-entry must explicitly queue the gap check.
func acceptIdle(t *testing.T, peer net.Conn) *bufio.Reader {
	t.Helper()
	r := bufio.NewReader(peer)
	fmt.Fprint(peer, "* OK [CAPABILITY IMAP4rev1 IDLE] ready\r\n")
	for _, want := range []string{"LOGIN", "EXAMINE", "IDLE"} {
		line, err := r.ReadString('\n')
		fields := strings.Fields(line)
		if err != nil || len(fields) < 2 || fields[1] != want {
			t.Fatalf("expected %s, got %q (%v)", want, line, err)
		}
		switch want {
		case "LOGIN":
			fmt.Fprintf(peer, "%s OK [CAPABILITY IMAP4rev1 IDLE] logged in\r\n", fields[0])
		case "EXAMINE":
			fmt.Fprintf(peer, "* 0 EXISTS\r\n%s OK [READ-ONLY] complete\r\n", fields[0])
		case "IDLE":
			fmt.Fprint(peer, "+ idling\r\n")
		}
	}
	synctest.Wait()
	return r
}

func TestIdleRenewal(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		a := domain.Account{ID: 1, IMAPUsername: "mailbox@example.invalid", IMAPHost: "imap.example.invalid", IMAPPort: 993, Enabled: true, PasswordCiphertext: "synthetic"}
		b := a
		b.ID = 2
		ids := make(chan int64, 8)
		idle := NewIdle(
			func(context.Context) ([]domain.Account, error) { return []domain.Account{a, b}, nil },
			func(string) (string, error) { return "test", nil },
			func(id int64, _ time.Time) bool { ids <- id; return true }, nil,
		)
		idle.interval = time.Hour
		idle.adaptive = false
		idle.debounce = 0
		idle.slots = make(chan struct{}, 1)
		var attempts atomic.Int32
		peers := make(chan net.Conn, 2)
		idle.dial = func(context.Context, endpoint) (net.Conn, error) {
			if attempts.Add(1) > 2 {
				return nil, net.ErrClosed
			}
			client, peer := net.Pipe()
			peers <- peer
			return client, nil
		}
		stop := idle.Start(t.Context())
		defer stop()
		check := func(n int32) {
			t.Helper()
			synctest.Wait()
			if attempts.Load() != n {
				t.Fatalf("dials=%d want=%d, status=%v", attempts.Load(), n, idle.Stats())
			}
		}
		counters := func(renewals, reconnects uint64) {
			t.Helper()
			stats := idle.Stats()
			if stats["renewals"] != renewals || stats["reconnects"] != reconnects {
				t.Fatalf("want renewals=%d reconnects=%d, got %v", renewals, reconnects, stats)
			}
		}
		catchUp := func() {
			t.Helper()
			if len(ids) != 2 || <-ids != 1 || <-ids != 2 || idle.Stats()["connected_mailboxes"] != 1 || len(idle.slots) != 0 {
				t.Fatal("missing catch-up or leaked handshake slot", idle.Stats())
			}
		}
		check(1)
		first := <-peers
		defer first.Close()
		r := acceptIdle(t, first)
		catchUp()
		counters(0, 0)
		start := time.Now()
		time.Sleep(27*time.Minute - time.Nanosecond)
		check(1)
		time.Sleep(time.Nanosecond)
		if line, err := r.ReadString('\n'); err != nil || line != "DONE\r\n" {
			t.Fatalf("missing DONE, got %q (%v)", line, err)
		}
		check(2)
		counters(1, 0)
		if gap := time.Since(start) - 27*time.Minute; gap != 0 {
			t.Fatalf("delayed scheduled renewal by %v", gap)
		}
		second := <-peers
		acceptIdle(t, second)
		catchUp()
		counters(1, 1)
		fmt.Fprint(second, "* 1 EXISTS\r\n")
		synctest.Wait()
		catchUp()
		counters(1, 1)

		// A real server drop must still incur jittered backoff, with later
		// handshake failures increasing that delay. Cancellation stops retries.
		second.Close()
		check(2)
		if idle.Stats()["retrying_accounts"] != 2 {
			t.Fatal(idle.Stats())
		}
		time.Sleep(time.Second - time.Nanosecond)
		check(2)
		time.Sleep(300 * time.Millisecond)
		check(3)
		time.Sleep(1600 * time.Millisecond)
		check(3)
		time.Sleep(time.Second)
		check(4)
		stop()
		time.Sleep(time.Minute)
		check(4)
		counters(1, 1)
	})
}

// A peer that never reads DONE is not a healthy rotation. The existing
// teardown guard must close the connection and preserve failure backoff.
func TestIdleRenewalStalledPeer(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		client, peer := net.Pipe()
		defer peer.Close()
		idle := NewIdle(nil, func(string) (string, error) { return "test", nil }, func(int64, time.Time) bool { return true }, nil)
		idle.dial = func(context.Context, endpoint) (net.Conn, error) { return client, nil }
		idle.adaptive = false
		idle.debounce = 0
		result := make(chan idleExit, 1)
		go func() {
			result <- idle.session(t.Context(), &mailbox{endpoint: endpoint{user: "mailbox@example.invalid"}, ids: []int64{1}})
		}()
		acceptIdle(t, peer)
		start := time.Now()
		select {
		case exit := <-result:
			if elapsed := time.Since(start); exit != idleDisconnected || elapsed != 27*time.Minute+2*time.Second {
				t.Fatalf("exit=%v after %v", exit, elapsed)
			}
		case <-time.After(28 * time.Minute):
			t.Fatal("teardown timed out")
		}
	})
}

func TestIdleRenewalReconnectRetries(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		a := domain.Account{ID: 1, IMAPUsername: "test@example.invalid", IMAPHost: "imap.example.invalid", IMAPPort: 993, Enabled: true, PasswordCiphertext: "synthetic"}
		var calls, dials atomic.Int32
		idle := NewIdle(
			func(context.Context) ([]domain.Account, error) { return []domain.Account{a}, nil },
			func(string) (string, error) { return "test", nil },
			func(int64, time.Time) bool { return calls.Add(1) != 2 }, nil,
		)
		idle.adaptive = false
		idle.debounce = 0
		idle.interval = time.Hour
		peers := make(chan net.Conn, 1)
		idle.dial = func(context.Context, endpoint) (net.Conn, error) {
			if dials.Add(1) == 2 {
				return nil, net.ErrClosed
			}
			client, peer := net.Pipe()
			peers <- peer
			return client, nil
		}
		stop := idle.Start(t.Context())
		defer stop()
		accept := func() *bufio.Reader {
			t.Helper()
			select {
			case peer := <-peers:
				t.Cleanup(func() { peer.Close() })
				return acceptIdle(t, peer)
			case <-time.After(3 * time.Second):
				t.Fatal("no dial after retry")
				return nil
			}
		}
		done := func(r *bufio.Reader) {
			t.Helper()
			if line, err := r.ReadString('\n'); err != nil || line != "DONE\r\n" {
				t.Fatalf("missing DONE, got %q (%v)", line, err)
			}
			synctest.Wait()
		}
		r := accept()
		time.Sleep(27 * time.Minute)
		done(r)
		if dials.Load() != 2 || idle.Stats()["renewals"] != uint64(1) || idle.Stats()["reconnects"] != uint64(0) {
			t.Fatal("counted a failed handshake", idle.Stats())
		}
		done(accept())
		if idle.Stats()["sync_failures"] != uint64(1) || idle.Stats()["reconnects"] != uint64(0) {
			t.Fatal("counted a rejected catch-up", idle.Stats())
		}
		accept()
		if dials.Load() != 4 || calls.Load() != 3 || idle.Stats()["renewals"] != uint64(1) || idle.Stats()["reconnects"] != uint64(1) {
			t.Fatal("missing successful retry", idle.Stats())
		}
	})
}

func TestIdleWakeDistinguishesCatchupAndExists(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		client, peer := net.Pipe()
		defer peer.Close()
		var wakes []time.Time
		idle := NewIdle(nil, func(string) (string, error) { return "test", nil }, func(_ int64, at time.Time) bool { wakes = append(wakes, at); return true }, nil)
		idle.adaptive = true
		idle.dial = func(context.Context, endpoint) (net.Conn, error) { return client, nil }
		exited := make(chan idleExit, 1)
		go func() {
			exited <- idle.session(t.Context(), &mailbox{endpoint: endpoint{user: "inbox@example.invalid"}, ids: []int64{1}})
		}()
		acceptIdle(t, peer)
		if len(wakes) != 1 || !wakes[0].IsZero() {
			t.Fatal("catch-up marked as real mail")
		}
		first := time.Now()
		fmt.Fprint(peer, "* 1 EXISTS\r\n")
		synctest.Wait()
		if len(wakes) != 2 || !wakes[1].Equal(first) {
			t.Fatal("first real EXISTS was debounced or not recorded")
		}
		time.Sleep(time.Millisecond)
		second := time.Now()
		fmt.Fprint(peer, "* 2 EXISTS\r\n* 3 EXISTS\r\n")
		synctest.Wait()
		time.Sleep(150 * time.Millisecond)
		synctest.Wait()
		if len(wakes) != 3 || !wakes[2].Equal(second) {
			t.Fatal("debounce changed the timestamp or lost coalescing")
		}
		peer.Close()
		<-exited
	})
}

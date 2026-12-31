package publicimap

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/emersion/go-imap/v2/imapserver"

	"icloud-api/internal/domain"
	"icloud-api/internal/events"
)

type idleSource struct {
	*events.Hub
	offline atomic.Bool
	armed   chan struct{}
}

func (s *idleSource) MailboxEventsOnline() bool {
	select {
	case s.armed <- struct{}{}:
	default:
	}
	return !s.offline.Load()
}

type idleRepo struct {
	mutableCredentialModeBoundaryRepo
	snapshots atomic.Int64
}

func (r *idleRepo) ListArchivedMailboxMessages(context.Context, int64) ([]domain.ArchivedMailboxMessage, error) {
	r.snapshots.Add(1)
	return nil, nil
}

func startIdle(t *testing.T, source MailboxEvents) (*idleRepo, chan struct{}, <-chan error) {
	t.Helper()
	repo := &idleRepo{}
	repo.binding = domain.MailboxBinding{
		Account: domain.Account{ID: 10, Enabled: true},
		Alias: domain.Alias{ID: 42, Address: "test@example.org", AccountID: 10,
			CredentialMode: domain.AliasCredentialModeV2, CredentialVersion: 1, Enabled: true},
	}
	s := NewSession(repo, nil)
	s.events = source
	if err := s.Login(repo.binding.Alias.Address, "test"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Select("INBOX", nil); err != nil {
		t.Fatal(err)
	}
	repo.snapshots.Store(0)
	stop, done := make(chan struct{}), make(chan error, 1)
	go func() { done <- s.Idle(nil, stop) }()
	synctest.Wait()
	return repo, stop, done
}

func TestMailboxIdleReconciliation(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		src := &idleSource{Hub: events.NewHub(1, 1)}
		sub := src.Subscribe(42) // exhaust SSE capacity
		defer sub.Close()
		active, stop, done := startIdle(t, src)
		defer close(stop)
		legacy, stopLegacy, _ := startIdle(t, nil)
		defer close(stopLegacy)
		check := func(want int64) {
			t.Helper()
			synctest.Wait()
			if got := active.snapshots.Load(); got != want {
				t.Fatalf("got %d snapshots, want %d", got, want)
			}
		}
		check(1) // SELECT -> IDLE gap, after subscription
		active.snapshots.Store(0)
		time.Sleep(time.Minute)
		check(4)
		if got := legacy.snapshots.Load(); got != 60 {
			t.Fatalf("standalone fallback: %d snapshots", got)
		}
		t.Logf("idle minute: polling=%d snapshots, event-driven=%d", legacy.snapshots.Load(), active.snapshots.Load())
		src.Publish(events.Signal{Alias: 43, Kind: "insert"})
		time.Sleep(time.Second)
		check(4)
		for range 100 {
			src.Publish(events.Signal{Alias: 42, Kind: "insert"})
		}
		time.Sleep(30 * time.Millisecond)
		check(5)
		sub.Close() // IMAP must still receive calibration with no SSE viewers
		src.offline.Store(true)
		src.Calibrate()
		time.Sleep(2100 * time.Millisecond)
		check(8) // one wake, then two one-second probes
		src.offline.Store(false)
		src.Calibrate()
		time.Sleep(2 * time.Second)
		check(9)
		active.binding.Alias.CredentialVersion++
		src.PublishFlags(map[int64]struct{}{42: {}})
		if err := <-done; !errors.Is(err, imapserver.ErrAuthFailed) {
			t.Fatalf("credential rotation: %v", err)
		}
		check(9) // no metadata read after revocation
		if src.HasMailboxWatchers() {
			t.Fatal("watcher survived IDLE")
		}
	})
}

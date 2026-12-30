package syncer

import (
	"context"
	"errors"
	"log/slog"
	"sync"
	"testing"
	"time"

	"icloud-api/internal/applog"
	"icloud-api/internal/domain"
)

func waitForIdleQueueCondition(t *testing.T, what string, condition func() bool) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if condition() {
			return
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

func idleQueueManualJobActive(manager *Manager, accountID int64) bool {
	manager.manualMu.Lock()
	defer manager.manualMu.Unlock()
	_, ok := manager.manualJobs[accountID]
	return ok
}

func waitForIdleQueueShutdown(t *testing.T, manager *Manager) {
	t.Helper()
	done := make(chan struct{})
	go func() {
		manager.waitForManualJobs()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("manual jobs did not finish during shutdown")
	}
}

func TestQueueIdleAccountSyncCoalescesSignalsDuringFirstRun(t *testing.T) {
	account := domain.Account{ID: 1, Email: "a@example.test", Enabled: true, PasswordCiphertext: "encrypted"}
	repo := newFakeRepo(account)
	var callsMu sync.Mutex
	calls := 0
	firstStarted := make(chan struct{})
	secondStarted := make(chan struct{})
	releaseFirst := make(chan struct{})
	var releaseOnce sync.Once
	defer releaseOnce.Do(func() { close(releaseFirst) })
	fetcher := fetcherFunc(func(context.Context, domain.Account, string, []domain.Alias, *domain.IMAPSyncState) (domain.MailboxSyncResult, error) {
		callsMu.Lock()
		calls++
		call := calls
		callsMu.Unlock()
		switch call {
		case 1:
			close(firstStarted)
			<-releaseFirst
		case 2:
			close(secondStarted)
		}
		return domain.MailboxSyncResult{
			State: domain.IMAPSyncState{AccountID: account.ID, UIDValidity: 1, LastUID: uint32(call)},
		}, nil
	})
	manager := New(repo, cipherFunc(fixedCipher), fetcher, discardLogger(), time.Minute, 1)

	if err := manager.QueueIdleAccountSync(context.Background(), account.ID); !errors.Is(err, ErrSyncQueued) {
		t.Fatalf("first idle queue = %v, want ErrSyncQueued", err)
	}
	select {
	case <-firstStarted:
	case <-time.After(time.Second):
		t.Fatal("first idle sync did not start")
	}
	for i := 0; i < 8; i++ {
		if err := manager.QueueIdleAccountSync(context.Background(), account.ID); !errors.Is(err, ErrSyncQueued) {
			t.Fatalf("idle signal %d = %v, want ErrSyncQueued", i, err)
		}
	}
	releaseOnce.Do(func() { close(releaseFirst) })
	select {
	case <-secondStarted:
	case <-time.After(time.Second):
		t.Fatal("catch-up sync did not start")
	}
	waitForIdleQueueCondition(t, "idle catch-up completion", func() bool {
		return !idleQueueManualJobActive(manager, account.ID)
	})

	callsMu.Lock()
	gotCalls := calls
	callsMu.Unlock()
	if gotCalls != 2 {
		t.Fatalf("fetch calls = %d, want first sync plus one catch-up", gotCalls)
	}
	if applies := len(repo.applyCalls()); applies != 2 {
		t.Fatalf("apply calls = %d, want 2", applies)
	}
	manager.BeginShutdown()
	waitForIdleQueueShutdown(t, manager)
}

func TestQueueIdleAccountSyncCatchupDuringCatchupUsesIndependentRunIDs(t *testing.T) {
	account := domain.Account{ID: 1, Email: "a@example.test", Enabled: true, PasswordCiphertext: "encrypted"}
	repo := newFakeRepo(account)
	var callsMu sync.Mutex
	calls := 0
	firstStarted := make(chan struct{})
	secondStarted := make(chan struct{})
	thirdStarted := make(chan struct{})
	releaseFirst := make(chan struct{})
	releaseSecond := make(chan struct{})
	var releaseFirstOnce sync.Once
	var releaseSecondOnce sync.Once
	defer releaseFirstOnce.Do(func() { close(releaseFirst) })
	defer releaseSecondOnce.Do(func() { close(releaseSecond) })
	fetcher := fetcherFunc(func(context.Context, domain.Account, string, []domain.Alias, *domain.IMAPSyncState) (domain.MailboxSyncResult, error) {
		callsMu.Lock()
		calls++
		call := calls
		callsMu.Unlock()
		switch call {
		case 1:
			close(firstStarted)
			<-releaseFirst
		case 2:
			close(secondStarted)
			<-releaseSecond
		case 3:
			close(thirdStarted)
		}
		return domain.MailboxSyncResult{
			State: domain.IMAPSyncState{AccountID: account.ID, UIDValidity: 1, LastUID: uint32(call)},
		}, nil
	})
	logs := applog.New(200)
	manager := New(repo, cipherFunc(fixedCipher), fetcher, slog.New(logs), time.Minute, 1)

	if err := manager.QueueAccountSync(context.Background(), account.ID); !errors.Is(err, ErrSyncQueued) {
		t.Fatalf("manual queue = %v, want ErrSyncQueued", err)
	}
	select {
	case <-firstStarted:
	case <-time.After(time.Second):
		t.Fatal("manual sync did not start")
	}
	for i := 0; i < 3; i++ {
		if err := manager.QueueIdleAccountSync(context.Background(), account.ID); !errors.Is(err, ErrSyncQueued) {
			t.Fatalf("idle signal during first fetch = %v, want ErrSyncQueued", err)
		}
	}
	releaseFirstOnce.Do(func() { close(releaseFirst) })
	select {
	case <-secondStarted:
	case <-time.After(time.Second):
		t.Fatal("first catch-up sync did not start")
	}
	for i := 0; i < 2; i++ {
		if err := manager.QueueIdleAccountSync(context.Background(), account.ID); !errors.Is(err, ErrSyncQueued) {
			t.Fatalf("idle signal during catch-up fetch = %v, want ErrSyncQueued", err)
		}
	}
	releaseSecondOnce.Do(func() { close(releaseSecond) })
	select {
	case <-thirdStarted:
	case <-time.After(time.Second):
		t.Fatal("second catch-up sync did not start")
	}
	waitForIdleQueueCondition(t, "idle catch-up rounds completion", func() bool {
		return !idleQueueManualJobActive(manager, account.ID)
	})

	callsMu.Lock()
	gotCalls := calls
	callsMu.Unlock()
	if gotCalls != 3 {
		t.Fatalf("fetch calls = %d, want initial sync plus two catch-up rounds", gotCalls)
	}

	page := logs.List(applog.Filter{AccountID: &account.ID, Limit: 500})
	entries := chronologicalLogEntries(page.Items)
	runIDs := make(map[string]struct{})
	completedRunIDs := make(map[string]struct{})
	for _, entry := range entries {
		switch entry.Fields["sync_event"] {
		case "run_started":
			if entry.Fields["sync_batch"] != "1" {
				t.Fatalf("new round started with batch %q, want 1", entry.Fields["sync_batch"])
			}
			runIDs[entry.Fields["sync_run_id"]] = struct{}{}
		case "run_completed":
			completedRunIDs[entry.Fields["sync_run_id"]] = struct{}{}
		}
	}
	if len(runIDs) != 3 {
		t.Fatalf("run_started run IDs = %#v, want 3 independent rounds", runIDs)
	}
	if len(completedRunIDs) != 3 {
		t.Fatalf("run_completed run IDs = %#v, want 3 independent rounds", completedRunIDs)
	}
	for runID := range runIDs {
		if _, ok := completedRunIDs[runID]; !ok {
			t.Fatalf("run %q started without an independent completion", runID)
		}
	}
	manager.BeginShutdown()
	waitForIdleQueueShutdown(t, manager)
}

func TestQueueIdleAccountSyncIsolatesAccountsAndRunsInParallel(t *testing.T) {
	firstAccount := domain.Account{ID: 1, Email: "one@example.test", Enabled: true, PasswordCiphertext: "encrypted-1"}
	secondAccount := domain.Account{ID: 2, Email: "two@example.test", Enabled: true, PasswordCiphertext: "encrypted-2"}
	repo := newFakeRepo(firstAccount, secondAccount)
	var callsMu sync.Mutex
	calls := make(map[int64]int)
	firstStarted := make(chan struct{})
	secondStarted := make(chan struct{})
	releaseFirst := make(chan struct{})
	var secondStartedOnce sync.Once
	var releaseFirstOnce sync.Once
	defer releaseFirstOnce.Do(func() { close(releaseFirst) })
	fetcher := fetcherFunc(func(_ context.Context, account domain.Account, _ string, _ []domain.Alias, _ *domain.IMAPSyncState) (domain.MailboxSyncResult, error) {
		callsMu.Lock()
		calls[account.ID]++
		call := calls[account.ID]
		callsMu.Unlock()
		if account.ID == firstAccount.ID && call == 1 {
			close(firstStarted)
			<-releaseFirst
		}
		if account.ID == secondAccount.ID {
			secondStartedOnce.Do(func() { close(secondStarted) })
		}
		return domain.MailboxSyncResult{
			State: domain.IMAPSyncState{AccountID: account.ID, UIDValidity: 1, LastUID: uint32(call)},
		}, nil
	})
	manager := New(repo, cipherFunc(fixedCipher), fetcher, discardLogger(), time.Minute, 2)

	if err := manager.QueueIdleAccountSync(context.Background(), firstAccount.ID); !errors.Is(err, ErrSyncQueued) {
		t.Fatalf("first account idle queue = %v, want ErrSyncQueued", err)
	}
	select {
	case <-firstStarted:
	case <-time.After(time.Second):
		t.Fatal("first account sync did not start")
	}
	if err := manager.QueueIdleAccountSync(context.Background(), secondAccount.ID); !errors.Is(err, ErrSyncQueued) {
		t.Fatalf("second account idle queue = %v, want ErrSyncQueued", err)
	}
	select {
	case <-secondStarted:
	case <-time.After(time.Second):
		t.Fatal("second account sync was blocked by the first account")
	}
	waitForIdleQueueCondition(t, "second account completion", func() bool {
		return !idleQueueManualJobActive(manager, secondAccount.ID)
	})

	for i := 0; i < 4; i++ {
		if err := manager.QueueIdleAccountSync(context.Background(), firstAccount.ID); !errors.Is(err, ErrSyncQueued) {
			t.Fatalf("first account idle signal %d = %v, want ErrSyncQueued", i, err)
		}
	}
	releaseFirstOnce.Do(func() { close(releaseFirst) })
	waitForIdleQueueCondition(t, "first account catch-up completion", func() bool {
		return !idleQueueManualJobActive(manager, firstAccount.ID)
	})

	callsMu.Lock()
	firstCalls := calls[firstAccount.ID]
	secondCalls := calls[secondAccount.ID]
	callsMu.Unlock()
	if firstCalls != 2 {
		t.Fatalf("first account fetch calls = %d, want 2", firstCalls)
	}
	if secondCalls != 1 {
		t.Fatalf("second account fetch calls = %d, want 1", secondCalls)
	}
	manager.BeginShutdown()
	waitForIdleQueueShutdown(t, manager)
}

func TestQueueIdleAccountSyncShutdownSkipsPendingFollowup(t *testing.T) {
	account := domain.Account{ID: 1, Email: "a@example.test", Enabled: true, PasswordCiphertext: "encrypted"}
	repo := newFakeRepo(account)
	var callsMu sync.Mutex
	calls := 0
	started := make(chan struct{})
	release := make(chan struct{})
	var releaseOnce sync.Once
	defer releaseOnce.Do(func() { close(release) })
	fetcher := fetcherFunc(func(context.Context, domain.Account, string, []domain.Alias, *domain.IMAPSyncState) (domain.MailboxSyncResult, error) {
		callsMu.Lock()
		calls++
		call := calls
		callsMu.Unlock()
		if call == 1 {
			close(started)
			<-release
		}
		return domain.MailboxSyncResult{
			State: domain.IMAPSyncState{AccountID: account.ID, UIDValidity: 1, LastUID: uint32(call)},
		}, nil
	})
	manager := New(repo, cipherFunc(fixedCipher), fetcher, discardLogger(), time.Minute, 1)

	if err := manager.QueueIdleAccountSync(context.Background(), account.ID); !errors.Is(err, ErrSyncQueued) {
		t.Fatalf("idle queue = %v, want ErrSyncQueued", err)
	}
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("idle sync did not start")
	}
	if err := manager.QueueIdleAccountSync(context.Background(), account.ID); !errors.Is(err, ErrSyncQueued) {
		t.Fatalf("idle signal = %v, want ErrSyncQueued", err)
	}
	manager.BeginShutdown()
	releaseOnce.Do(func() { close(release) })
	waitForIdleQueueShutdown(t, manager)

	callsMu.Lock()
	gotCalls := calls
	callsMu.Unlock()
	if gotCalls != 1 {
		t.Fatalf("fetch calls after shutdown = %d, want 1", gotCalls)
	}
	if _, ok := manager.AccountProgress(account.ID); ok {
		t.Fatal("manual progress remained after shutdown")
	}
	if err := manager.QueueIdleAccountSync(context.Background(), account.ID); !errors.Is(err, context.Canceled) {
		t.Fatalf("idle queue during shutdown = %v, want context.Canceled", err)
	}
	manager.locksMu.Lock()
	remainingLocks := len(manager.locks)
	manager.locksMu.Unlock()
	if remainingLocks != 0 {
		t.Fatalf("remaining account locks = %d, want 0", remainingLocks)
	}
}

func TestQueueIdleAccountSyncCanceledWorkerSkipsPendingFollowup(t *testing.T) {
	account := domain.Account{ID: 1, Email: "a@example.test", Enabled: true, PasswordCiphertext: "encrypted"}
	repo := newFakeRepo(account)
	var callsMu sync.Mutex
	calls := 0
	started := make(chan struct{})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	fetcher := fetcherFunc(func(fetchCtx context.Context, _ domain.Account, _ string, _ []domain.Alias, _ *domain.IMAPSyncState) (domain.MailboxSyncResult, error) {
		callsMu.Lock()
		calls++
		call := calls
		callsMu.Unlock()
		if call == 1 {
			close(started)
			<-fetchCtx.Done()
			return domain.MailboxSyncResult{}, fetchCtx.Err()
		}
		return domain.MailboxSyncResult{
			State: domain.IMAPSyncState{AccountID: account.ID, UIDValidity: 1},
		}, nil
	})
	manager := New(repo, cipherFunc(fixedCipher), fetcher, discardLogger(), time.Minute, 1)

	if err := manager.QueueIdleAccountSync(ctx, account.ID); !errors.Is(err, ErrSyncQueued) {
		t.Fatalf("idle queue = %v, want ErrSyncQueued", err)
	}
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("idle sync did not start")
	}
	if err := manager.QueueIdleAccountSync(ctx, account.ID); !errors.Is(err, ErrSyncQueued) {
		t.Fatalf("idle signal = %v, want ErrSyncQueued", err)
	}
	cancel()
	waitForIdleQueueCondition(t, "canceled idle worker completion", func() bool {
		return !idleQueueManualJobActive(manager, account.ID)
	})

	callsMu.Lock()
	gotCalls := calls
	callsMu.Unlock()
	if gotCalls != 1 {
		t.Fatalf("fetch calls after cancel = %d, want 1", gotCalls)
	}
	manager.BeginShutdown()
	waitForIdleQueueShutdown(t, manager)
}

func TestQueueIdleAccountSyncCatchupDoesNotStarveWaitingAccount(t *testing.T) {
	firstAccount := domain.Account{ID: 1, Email: "one@example.test", Enabled: true, PasswordCiphertext: "encrypted-1"}
	secondAccount := domain.Account{ID: 2, Email: "two@example.test", Enabled: true, PasswordCiphertext: "encrypted-2"}
	repo := newFakeRepo(firstAccount, secondAccount)
	var manager *Manager
	var callsMu sync.Mutex
	firstCalls := 0
	secondCalls := 0
	keepCatchup := true
	firstStarted := make(chan struct{})
	secondStarted := make(chan struct{})
	releaseFirst := make(chan struct{})
	releaseSecond := make(chan struct{})
	var firstStartedOnce sync.Once
	var secondStartedOnce sync.Once
	var releaseFirstOnce sync.Once
	var releaseSecondOnce sync.Once
	var keepCatchupOnce sync.Once
	stopCatchup := func() {
		keepCatchupOnce.Do(func() {
			callsMu.Lock()
			keepCatchup = false
			callsMu.Unlock()
		})
	}
	defer func() {
		stopCatchup()
		releaseFirstOnce.Do(func() { close(releaseFirst) })
		releaseSecondOnce.Do(func() { close(releaseSecond) })
		manager.BeginShutdown()
		waitForIdleQueueShutdown(t, manager)
	}()
	fetcher := fetcherFunc(func(_ context.Context, account domain.Account, _ string, _ []domain.Alias, _ *domain.IMAPSyncState) (domain.MailboxSyncResult, error) {
		if account.ID == firstAccount.ID {
			callsMu.Lock()
			firstCalls++
			call := firstCalls
			keep := keepCatchup
			callsMu.Unlock()
			if call == 1 {
				firstStartedOnce.Do(func() { close(firstStarted) })
				<-releaseFirst
			}
			if keep {
				_ = manager.QueueIdleAccountSync(context.Background(), firstAccount.ID)
			}
			return domain.MailboxSyncResult{
				State: domain.IMAPSyncState{AccountID: account.ID, UIDValidity: 1, LastUID: uint32(call)},
			}, nil
		}
		callsMu.Lock()
		secondCalls++
		call := secondCalls
		callsMu.Unlock()
		secondStartedOnce.Do(func() { close(secondStarted) })
		<-releaseSecond
		return domain.MailboxSyncResult{
			State: domain.IMAPSyncState{AccountID: account.ID, UIDValidity: 1, LastUID: uint32(call)},
		}, nil
	})
	manager = New(repo, cipherFunc(fixedCipher), fetcher, discardLogger(), time.Minute, 1)

	if err := manager.QueueIdleAccountSync(context.Background(), firstAccount.ID); !errors.Is(err, ErrSyncQueued) {
		t.Fatalf("first account idle queue = %v, want ErrSyncQueued", err)
	}
	select {
	case <-firstStarted:
	case <-time.After(time.Second):
		t.Fatal("first account sync did not start")
	}
	if err := manager.QueueIdleAccountSync(context.Background(), secondAccount.ID); !errors.Is(err, ErrSyncQueued) {
		t.Fatalf("second account idle queue = %v, want ErrSyncQueued", err)
	}
	waitForIdleQueueCondition(t, "second account waiting on global slot", func() bool {
		manager.locksMu.Lock()
		defer manager.locksMu.Unlock()
		lock := manager.locks[secondAccount.ID]
		return lock != nil && lock.refs >= 1
	})
	select {
	case <-secondStarted:
		t.Fatal("second account ran while the single slot was held")
	default:
	}
	if err := manager.QueueIdleAccountSync(context.Background(), firstAccount.ID); !errors.Is(err, ErrSyncQueued) {
		t.Fatalf("first account idle signal = %v, want ErrSyncQueued", err)
	}
	releaseFirstOnce.Do(func() { close(releaseFirst) })
	select {
	case <-secondStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("waiting second account was starved by first account catch-up")
	}
	stopCatchup()
	releaseSecondOnce.Do(func() { close(releaseSecond) })
	waitForIdleQueueCondition(t, "both accounts completion", func() bool {
		return !idleQueueManualJobActive(manager, firstAccount.ID) &&
			!idleQueueManualJobActive(manager, secondAccount.ID)
	})

	callsMu.Lock()
	gotFirstCalls := firstCalls
	gotSecondCalls := secondCalls
	callsMu.Unlock()
	if gotFirstCalls < 2 {
		t.Fatalf("first account fetch calls = %d, want catch-up rounds", gotFirstCalls)
	}
	if gotSecondCalls != 1 {
		t.Fatalf("second account fetch calls = %d, want 1", gotSecondCalls)
	}
}

func TestQueueAccountSyncDuplicateDoesNotRequestIdleCatchup(t *testing.T) {
	account := domain.Account{ID: 1, Email: "a@example.test", Enabled: true, PasswordCiphertext: "encrypted"}
	repo := newFakeRepo(account)
	var callsMu sync.Mutex
	calls := 0
	started := make(chan struct{})
	release := make(chan struct{})
	var releaseOnce sync.Once
	defer releaseOnce.Do(func() { close(release) })
	fetcher := fetcherFunc(func(context.Context, domain.Account, string, []domain.Alias, *domain.IMAPSyncState) (domain.MailboxSyncResult, error) {
		callsMu.Lock()
		calls++
		call := calls
		callsMu.Unlock()
		if call == 1 {
			close(started)
			<-release
		}
		return domain.MailboxSyncResult{
			State: domain.IMAPSyncState{AccountID: account.ID, UIDValidity: 1, LastUID: uint32(call)},
		}, nil
	})
	manager := New(repo, cipherFunc(fixedCipher), fetcher, discardLogger(), time.Minute, 1)

	if err := manager.QueueAccountSync(context.Background(), account.ID); !errors.Is(err, ErrSyncQueued) {
		t.Fatalf("manual queue = %v, want ErrSyncQueued", err)
	}
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("manual sync did not start")
	}
	if err := manager.QueueAccountSync(context.Background(), account.ID); !errors.Is(err, ErrSyncQueued) {
		t.Fatalf("duplicate manual queue = %v, want ErrSyncQueued", err)
	}
	manager.manualMu.Lock()
	job := manager.manualJobs[account.ID]
	idlePending := job != nil && job.idlePending
	manager.manualMu.Unlock()
	if idlePending {
		t.Fatal("plain manual duplicate set the idle catch-up flag")
	}
	releaseOnce.Do(func() { close(release) })
	waitForIdleQueueCondition(t, "deduplicated manual completion", func() bool {
		return !idleQueueManualJobActive(manager, account.ID)
	})

	callsMu.Lock()
	gotCalls := calls
	callsMu.Unlock()
	if gotCalls != 1 {
		t.Fatalf("fetch calls = %d, want 1 for deduplicated manual sync", gotCalls)
	}
	if applies := len(repo.applyCalls()); applies != 1 {
		t.Fatalf("apply calls = %d, want 1", applies)
	}
	manager.BeginShutdown()
	waitForIdleQueueShutdown(t, manager)
}

func TestIdleBatchTimestampsSurviveCoalescing(t *testing.T) {
	a := domain.Account{ID: 1, Enabled: true, PasswordCiphertext: "fixture"}
	repo := newFakeRepo(a)
	first := time.Now().UTC()
	second := first.Add(time.Millisecond)
	inFlight := make(chan struct{})
	release := make(chan struct{})
	uid := uint32(0)
	fetch := fetcherFunc(func(context.Context, domain.Account, string, []domain.Alias, *domain.IMAPSyncState) (domain.MailboxSyncResult, error) {
		uid++
		if uid == 1 {
			close(inFlight)
			<-release
		}
		return domain.MailboxSyncResult{State: domain.IMAPSyncState{AccountID: a.ID, UIDValidity: 1, LastUID: uid}, ArchivedMessages: []domain.ArchivedMessage{{UID: uid}}}, nil
	})
	m := New(repo, cipherFunc(fixedCipher), fetch, discardLogger(), time.Minute, 1)
	queue := func(at time.Time) {
		if !errors.Is(m.QueueIdleAccountSyncAt(t.Context(), a.ID, at), ErrSyncQueued) {
			t.Fatal("enqueue failed")
		}
	}
	queue(first)
	select {
	case <-inFlight:
	case <-time.After(time.Second):
		t.Fatal("first fetch not running")
	}
	queue(time.Time{})
	queue(second)
	queue(second.Add(time.Second))
	close(release)
	waitForIdleQueueCondition(t, "catch-up", func() bool { return !idleQueueManualJobActive(m, a.ID) })
	queue(time.Time{})
	waitForIdleQueueCondition(t, "synthetic wake", func() bool { return !idleQueueManualJobActive(m, a.ID) })
	applies := repo.applyCalls()
	if len(applies) != 3 {
		t.Fatalf("expected 3 runs, got %d", len(applies))
	}
	for j, want := range []time.Time{first, second, {}} {
		if got := applies[j].result.ArchivedMessages[0].IMAPWakeAt; !got.Equal(want) {
			t.Fatalf("run %d: wake=%v want %v", j, got, want)
		}
	}
	m.BeginShutdown()
	waitForIdleQueueShutdown(t, m)
}

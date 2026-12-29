package autocreate

import (
	"context"
	"errors"
	"icloud-api/internal/apple"
	"icloud-api/internal/domain"
	"testing"
	"time"
)

type backoffRepo struct {
	*fakeRepository
	count  int
	broken bool
}

func (r *backoffRepo) RecordAliasRateLimit(context.Context, int64, time.Time) (int, error) {
	if r.broken {
		return 0, errors.New("storage")
	}
	r.count++
	return r.count, nil
}
func (r *backoffRepo) ResetAliasRateLimit(context.Context, int64) error { r.count = 0; return nil }

func TestAdaptiveWaitPersistsEscalatesAndHonorsUpstream(t *testing.T) {
	repo := &backoffRepo{fakeRepository: newFakeRepository()}
	m, err := New(repo, func(context.Context, int64) (domain.Alias, error) { return domain.Alias{}, nil }, nil)
	if err != nil {
		t.Fatal(err)
	}
	throttle := &apple.Error{Kind: apple.ErrService, StatusCode: 200, ServiceCode: "-41015"}
	for _, want := range []time.Duration{10, 20, 40, 61, 61} {
		if got := m.rateLimitWait(context.Background(), 45, throttle); got != want*time.Minute {
			t.Fatalf("got %v want %vm", got, want)
		}
	}
	repo.ResetAliasRateLimit(context.Background(), 45)
	throttle.RetryAfter = 90 * time.Minute
	if got := m.rateLimitWait(context.Background(), 45, throttle); got != 90*time.Minute {
		t.Fatal("ignored upstream Retry-After")
	}
	repo.broken = true
	throttle.RetryAfter = 0
	if got := m.rateLimitWait(context.Background(), 45, throttle); got != 61*time.Minute {
		t.Fatal("storage failure caused fast retry")
	}
}

func TestSuccessfulProbeResetsBackoffThroughScheduler(t *testing.T) {
	clock := newTestClock(time.Date(2026, 9, 13, 0, 0, 0, 0, time.UTC))
	repo := &backoffRepo{fakeRepository: newFakeRepository()}
	calls := 0
	m, err := New(repo, func(context.Context, int64) (domain.Alias, error) {
		calls++
		if calls == 1 {
			return domain.Alias{}, &apple.Error{Kind: apple.ErrService, StatusCode: 429}
		}
		return domain.Alias{ID: 1, Address: "confirmed@icloud.com"}, nil
	}, nil, WithClock(clock.Now))
	if err != nil {
		t.Fatal(err)
	}
	s, err := m.SetEnabled(context.Background(), 45, true)
	if err != nil {
		t.Fatal(err)
	}
	clock.Set(*s.NextRunAt)
	m.processDue(context.Background(), s)
	if repo.count != 1 || len(repo.successes) != 0 {
		t.Fatal("first throttle state incorrect")
	}
	s = repo.schedules[45]
	clock.Set(*s.NextRunAt)
	m.processDue(context.Background(), s)
	if repo.count != 0 || len(repo.successes) != 1 {
		t.Fatal("successful probe did not reset backoff")
	}
}

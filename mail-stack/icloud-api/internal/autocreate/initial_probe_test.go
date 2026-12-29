package autocreate

import (
	"context"
	"icloud-api/internal/apple"
	"icloud-api/internal/domain"
	"testing"
	"time"
)

func TestInitialRateLimitProbeUsesTenMinutes(t *testing.T) {
	clock := newTestClock(time.Date(2026, 9, 13, 0, 0, 0, 0, time.UTC))
	repo := newFakeRepository()
	manager := newManagerForTest(t, repo, clock, func(context.Context, int64) (domain.Alias, error) {
		return domain.Alias{}, &apple.Error{Kind: apple.ErrService, StatusCode: 429}
	})
	schedule := enableForTest(t, manager, 45)
	clock.Set(*schedule.NextRunAt)
	attempted := clock.Now()
	manager.processDue(context.Background(), schedule)
	current := repo.schedules[45]
	if current.NextRunAt == nil || !current.NextRunAt.Equal(attempted.Add(10*time.Minute)) {
		t.Fatalf("next=%v want=%v", current.NextRunAt, attempted.Add(10*time.Minute))
	}
	if len(repo.successes) != 0 {
		t.Fatal("throttle counted as success")
	}
}

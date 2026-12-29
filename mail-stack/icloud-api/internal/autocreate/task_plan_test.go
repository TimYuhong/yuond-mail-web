package autocreate

import (
	"testing"
	"time"
)

func TestFiveRandomDeadlinesPerHour(t *testing.T) {
	anchor := time.Date(2026, 9, 13, 1, 0, 0, 0, time.UTC)
	for seed := 0; seed < 50; seed++ {
		calls := seed
		plan, err := generatePlan(anchor, randomFunc(func(n int) int { calls++; return (calls*calls + 7) % n }))
		if err != nil {
			t.Fatal(err)
		}
		if len(plan) != 5 {
			t.Fatalf("deadlines=%d want 5", len(plan))
		}
		previous := anchor
		for _, at := range plan {
			if at.Sub(previous) < time.Minute {
				t.Fatal("interval below one minute")
			}
			previous = at
		}
		if !plan[4].Equal(anchor.Add(time.Hour)) {
			t.Fatal("plan does not cover exactly one hour")
		}
	}
}

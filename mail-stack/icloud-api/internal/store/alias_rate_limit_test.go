package store_test

import (
	"context"
	"testing"
	"time"
)

func TestRateLimitCounterSurvivesMigrationAndResetsOnSuccess(t *testing.T) {
	ctx := context.Background()
	db := openTestStore(t)
	a := createAccount(t, ctx, db, "backoff", "backoff@icloud.com")
	for i, want := range []int{1, 2, 3, 4, 4} {
		got, err := db.RecordAliasRateLimit(ctx, a.ID, time.Now())
		if err != nil || got != want {
			t.Fatalf("step %d got=%d err=%v", i, got, err)
		}
	}
	if err := db.Migrate(ctx); err != nil {
		t.Fatal(err)
	}
	if got, err := db.RecordAliasRateLimit(ctx, a.ID, time.Now()); err != nil || got != 4 {
		t.Fatal("restart reset backoff")
	}
	if err := db.ResetAliasRateLimit(ctx, a.ID); err != nil {
		t.Fatal(err)
	}
	if got, err := db.RecordAliasRateLimit(ctx, a.ID, time.Now()); err != nil || got != 1 {
		t.Fatal("success did not reset backoff")
	}
}

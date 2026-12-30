package store_test

import (
	"bytes"
	"os"
	"testing"
	"time"

	"icloud-api/internal/domain"
	"icloud-api/internal/store"
	"icloud-api/internal/testpg"
)

func TestDeliveryGapsSQLite(t *testing.T) {
	db, _ := openArchiveV2Store(t, 1<<20)
	testDeliveryGaps(t, db)
}

func TestDeliveryGapsPostgres(t *testing.T) {
	if os.Getenv("YUOND_LAB") != "true" {
		t.Skip("requires isolated PostgreSQL")
	}
	db, err := store.OpenContext(t.Context(), testpg.Start(t)+"postgres?sslmode=disable")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if err := db.ConfigureMailArchive(t.TempDir(), 1<<20); err != nil {
		t.Fatal(err)
	}
	testDeliveryGaps(t, db)
}

func testDeliveryGaps(t *testing.T, db *store.Store) {
	t.Helper()
	ctx := t.Context()
	account := createAccount(t, ctx, db, "Delivery gaps", "inbox@example.test")
	alias := createLegacyAlias(t, ctx, db, account.ID, "alias@example.test", bytes.Repeat([]byte{0x61}, 32))
	state := domain.IMAPSyncState{AccountID: account.ID, UIDValidity: 91, LastUID: 3, UpdatedAt: time.Now().UTC()}
	apply := func(result domain.MailboxSyncResult) error {
		t.Helper()
		current, err := db.GetAccount(ctx, account.ID)
		if err != nil {
			t.Fatal(err)
		}
		result.State = state
		return db.ApplyMailboxSync(ctx, account.ID, current.UpdatedAt, []domain.Alias{alias}, result, time.Now().UTC())
	}
	expect := func(count, minUID int) {
		t.Helper()
		var got, min int
		if err := db.DB().QueryRowContext(ctx, "SELECT COUNT(*),coalesce(min(upstream_uid),0) FROM mail_delivery_gaps").Scan(&got, &min); err != nil {
			t.Fatal(err)
		}
		if got != count || min != minUID {
			t.Fatalf("gaps %d starting %d want %d starting %d", got, min, count, minUID)
		}
	}
	result := domain.MailboxSyncResult{Reset: true, DeliveryGaps: []domain.DeliveryGap{{UID: 1, Reason: domain.GapMIME}, {UID: 3, Reason: domain.GapConflict}}}
	for range 2 {
		if err := apply(result); err != nil {
			t.Fatal(err)
		}
		expect(2, 1)
	}
	msg := domain.ArchivedMessage{AccountID: account.ID, UIDValidity: 91, UID: 1, InternalDate: time.Now().UTC(), ContentState: domain.ArchiveContentMetadata, AliasIDs: []int64{alias.ID}}
	for _, invalid := range []domain.MailboxSyncResult{
		{DeliveryGaps: []domain.DeliveryGap{{UID: 4, Reason: domain.GapConflict}}},
		{DeliveryGaps: []domain.DeliveryGap{{UID: 1, Reason: "raw diagnostic"}}},
		{DeliveryGaps: result.DeliveryGaps, ArchivedMessages: []domain.ArchivedMessage{msg}},
	} {
		if err := apply(invalid); err == nil {
			t.Fatal("accepted invalid disposition")
		}
	}
	expect(2, 1)
	if err := apply(domain.MailboxSyncResult{ArchivedMessages: []domain.ArchivedMessage{msg}}); err != nil {
		t.Fatal(err)
	}
	expect(1, 3)
	state.UIDValidity++
	state.LastUID = 0
	if err := apply(domain.MailboxSyncResult{Reset: true}); err != nil {
		t.Fatal(err)
	}
	expect(0, 0)
	for range 9 {
		var batch domain.MailboxSyncResult
		for range 256 {
			state.LastUID++
			batch.DeliveryGaps = append(batch.DeliveryGaps, domain.DeliveryGap{UID: state.LastUID, Reason: domain.GapUnmatched})
		}
		if err := apply(batch); err != nil {
			t.Fatal(err)
		}
	}
	expect(2048, 257)
	// A diagnostics write failure must also roll back the cursor.
	if _, err := db.DB().ExecContext(ctx, "DROP TABLE mail_delivery_gaps"); err != nil {
		t.Fatal(err)
	}
	state.LastUID++
	if err := apply(domain.MailboxSyncResult{DeliveryGaps: []domain.DeliveryGap{{UID: state.LastUID, Reason: domain.GapHeader}}}); err == nil {
		t.Fatal("missing gap table ignored")
	}
	got, err := db.GetIMAPSyncState(ctx, account.ID)
	if err != nil || got.LastUID != state.LastUID-1 {
		t.Fatalf("cursor advanced on failure: %+v %v", got, err)
	}
	if err := db.Migrate(ctx); err != nil {
		t.Fatal(err)
	}
	expect(0, 0)
}

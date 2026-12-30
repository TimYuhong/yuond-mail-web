package store_test

import (
	"bytes"
	"os"
	"testing"
	"time"

	"icloud-api/internal/domain"
	"icloud-api/internal/store"
	"icloud-api/internal/testpg"
	"icloud-api/migrations"
)

func TestPostgresArchiveLinks(t *testing.T) {
	if os.Getenv("YUOND_LAB") != "true" {
		t.Skip("requires isolated PostgreSQL")
	}
	ctx := t.Context()
	db, err := store.OpenContext(ctx, testpg.Start(t)+"postgres?sslmode=disable")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if err := db.ConfigureMailArchive(t.TempDir(), 1<<20); err != nil {
		t.Fatal(err)
	}
	if err := migrations.InstallEvents(ctx, db.DB()); err != nil {
		t.Fatal(err)
	}
	var timings []store.ArchiveTiming
	db.SetArchiveObserver(func(sample store.ArchiveTiming) { timings = append(timings, sample) })
	account := createAccount(t, ctx, db, "Archive", "sender@example.test")
	first := createLegacyAlias(t, ctx, db, account.ID, "first@example.test", bytes.Repeat([]byte{1}, 32))
	second := createLegacyAlias(t, ctx, db, account.ID, "second@example.test", bytes.Repeat([]byte{2}, 32))
	aliases := []domain.Alias{first, second}
	msg := domain.ArchivedMessage{
		AccountID: account.ID, UIDValidity: 77, UID: 1, InternalDate: time.Now().UTC(),
		IMAPWakeAt: time.UnixMilli(1001), IMAPObservedAt: time.UnixMilli(1002), IMAPFetchedAt: time.UnixMilli(1003),
		RawMIME: []byte("Subject: Synthetic\r\n\r\nmessage"), OTP: " 123456 ", AliasIDs: []int64{second.ID, first.ID},
	}
	apply := func() error {
		t.Helper()
		current, err := db.GetAccount(ctx, account.ID)
		if err != nil {
			t.Fatal(err)
		}
		result := domain.MailboxSyncResult{
			State: domain.IMAPSyncState{AccountID: account.ID, UIDValidity: 77, LastUID: msg.UID, UpdatedAt: time.Now().UTC()},
			Reset: msg.UID == 1, ArchivedMessages: []domain.ArchivedMessage{msg},
		}
		return db.ApplyMailboxSync(ctx, account.ID, current.UpdatedAt, aliases, result, time.Now().UTC())
	}
	verify := func() {
		t.Helper()
		if len(timings) != 2 || timings[0].AliasID != first.ID || timings[1].AliasID != second.ID ||
			timings[0].MessageID <= 0 || timings[0].MessageID != timings[1].MessageID {
			t.Fatalf("unexpected committed timings: %+v", timings)
		}
		for _, sample := range timings {
			if sample.UID != 1 || sample.UIDValidity != 77 || sample.WakeMS != 1001 || sample.ObservedMS != 1002 ||
				sample.FetchedMS != 1003 || sample.StagedMS < sample.FetchedMS || sample.LinkedMS < sample.StagedMS || sample.CommitMS < sample.LinkedMS {
				t.Fatalf("incomplete timing: %+v", sample)
			}
		}
		var ok bool
		err := db.DB().QueryRowContext(ctx, `
			SELECT (SELECT count(*) FROM archived_messages)=1 AND
			(SELECT count(*) FROM alias_messages)=2 AND
			(SELECT count(*) FROM alias_messages WHERE mailbox_uid=1 AND otp='123456')=2 AND
			(SELECT count(*) FROM mail_events WHERE kind='insert')=2 AND
			(SELECT mailbox_uid_next FROM aliases WHERE id=$1)=2 AND
			(SELECT last_uid FROM imap_sync_states WHERE account_id=$2)=1`, first.ID, account.ID).Scan(&ok)
		if err != nil || !ok {
			t.Fatalf("message, UID allocation, triggers or cursor mismatch: %v", err)
		}
	}
	if err := apply(); err != nil {
		t.Fatal(err)
	}
	verify()
	if _, err := db.DB().ExecContext(ctx, "UPDATE aliases SET mailbox_uid_next=4294967295 WHERE id=$1", second.ID); err != nil {
		t.Fatal(err)
	}
	// The exact same links must replay without allocating new UIDs.
	msg.OTP = "654321"
	if err := apply(); err != nil {
		t.Fatal(err)
	}
	verify()
	// A new message would allocate on the first alias before hitting the
	// exhausted second alias. Neither the link nor its event may survive.
	msg.UID++
	if err := apply(); err == nil {
		t.Fatal("advanced cursor past exhausted mailbox")
	}
	verify()
}

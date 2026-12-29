package store_test

import (
	"bytes"
	"context"
	"fmt"
	"icloud-api/internal/domain"
	"icloud-api/internal/secure"
	"testing"
	"time"
)

func TestGenerationTaskStopsAtTargetAndRequiresNewSubmission(t *testing.T) {
	ctx := context.Background()
	db := openTestStore(t)
	cipher, err := secure.NewCipher(bytes.Repeat([]byte{0x51}, 32))
	if err != nil {
		t.Fatal(err)
	}
	db.ConfigureAliasCredentialFactory(func(id, version int64) (domain.AliasCredentialMaterial, error) {
		_, m, e := secure.NewAliasCredentialMaterial(cipher, id, version)
		return m, e
	})
	db.ConfigureAliasCredentialReuseFactory(func(id, version int64, payload string) (domain.AliasCredentialMaterial, error) {
		key, e := cipher.DecryptPendingAliasAPIKey(payload)
		if e != nil {
			return domain.AliasCredentialMaterial{}, e
		}
		_, m, e := secure.NewAliasCredentialMaterialWithAPIKey(cipher, id, version, key)
		return m, e
	})
	a := createAccount(t, ctx, db, "Task quota", "quota@icloud.com")
	now := time.Now().UTC()
	if err := db.StartAliasCreationTask(ctx, a.ID, 2, []time.Time{now.Add(time.Minute)}, now); err != nil {
		t.Fatal(err)
	}
	s, err := db.GetAliasCreationSchedule(ctx, a.ID)
	if err != nil {
		t.Fatal(err)
	}
	firstID := s.TaskID
	if err := db.StartAliasCreationTask(ctx, a.ID, 7, []time.Time{now.Add(time.Minute)}, now); err == nil {
		t.Fatal("replaced running task")
	}
	jobctx := domain.WithAliasCreationTaskID(ctx, firstID)
	for i := 0; i < 2; i++ {
		key, hash, prefix, e := secure.NewAPIKey()
		if e != nil {
			t.Fatal(e)
		}
		encrypted, e := cipher.EncryptPendingAliasAPIKey(key)
		if e != nil {
			t.Fatal(e)
		}
		session := domain.AppleWebSession{AccountID: a.ID, Ciphertext: "as1.test", AppleID: a.Email, Region: "global", Authenticated: true}
		alias, _, e := db.CreateAliasWithPendingAPIKey(jobctx, session, domain.Alias{AccountID: a.ID, Address: fmt.Sprintf("quota-%d@icloud.com", i), APIKeyHash: hash, APIKeyPrefix: prefix, Enabled: false}, encrypted)
		if e != nil {
			t.Fatal(e)
		}
		before, e := db.GetAliasCreationSchedule(ctx, a.ID)
		if e != nil || before.CompletedCount != i {
			t.Fatal("unconfirmed candidate counted")
		}
		if _, _, e = db.ConfirmPendingAutoAlias(jobctx, session, alias.ID); e != nil {
			t.Fatal(e)
		}
		if _, _, e = db.ConfirmPendingAutoAlias(jobctx, session, alias.ID); e == nil {
			t.Fatal("duplicate confirmation accepted")
		}
	}
	s, err = db.GetAliasCreationSchedule(ctx, a.ID)
	if err != nil {
		t.Fatal(err)
	}
	if s.Enabled || s.NextRunAt != nil || len(s.PlannedAt) != 0 || s.CompletedCount != 2 || s.TaskState != "completed" {
		t.Fatalf("not stopped at target: %+v", s)
	}
	if err := db.CheckAliasCreationTask(jobctx, a.ID); err == nil {
		t.Fatal("completed task can still create")
	}
	if err := db.Migrate(ctx); err != nil {
		t.Fatal(err)
	}
	s, _ = db.GetAliasCreationSchedule(ctx, a.ID)
	if s.Enabled || s.CompletedCount != 2 {
		t.Fatal("restart lost completion")
	}
	if err := db.StartAliasCreationTask(ctx, a.ID, 3, []time.Time{now.Add(time.Minute)}, now); err != nil {
		t.Fatal(err)
	}
	s, _ = db.GetAliasCreationSchedule(ctx, a.ID)
	if s.TaskID == firstID || s.CompletedCount != 0 || s.TargetCount != 3 || !s.Enabled {
		t.Fatal("new submission did not reset only task progress")
	}
	if err := db.CheckAliasCreationTask(jobctx, a.ID); err == nil {
		t.Fatal("old worker admitted into new task")
	}
	if err := db.RecordAliasCreationSuccess(jobctx, a.ID, now, "old@icloud.com"); err != nil {
		t.Fatal(err)
	}
	s, _ = db.GetAliasCreationSchedule(ctx, a.ID)
	if s.LastAliasAddress != "" || s.CompletedCount != 0 {
		t.Fatal("old worker changed new task")
	}
	if err := db.DisableAliasCreation(ctx, a.ID, now); err != nil {
		t.Fatal(err)
	}
	s, _ = db.GetAliasCreationSchedule(ctx, a.ID)
	if s.Enabled || s.TaskState != "stopped" {
		t.Fatal("manual stop not persisted")
	}
}

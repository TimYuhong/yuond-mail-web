package hmesync

import (
	"context"
	"errors"
	"testing"
	"time"

	"icloud-api/internal/apple"
	"icloud-api/internal/domain"
)

type recoveringAppleClient struct {
	*fakeAppleClient
	reserve func(context.Context, apple.Session, string, string, string) (apple.Alias, apple.Session, error)
}

func (c *recoveringAppleClient) ReserveExistingAlias(ctx context.Context, s apple.Session, address, label, note string) (apple.Alias, apple.Session, error) {
	return c.reserve(ctx, s, address, label, note)
}

func TestPendingAliasRecovery(t *testing.T) {
	for _, mode := range []string{"confirmed", "confirmed_by_reserve", "recent", "missing_after_recovery", "list_error", "wrong_forward", "reserve_error", "inactive"} {
		t.Run(mode, func(t *testing.T) {
			now := time.Date(2026, 9, 12, 7, 0, 0, 0, time.UTC)
			repo := newFakeRepository(domain.Account{ID: 3, Email: "primary@icloud.com", Enabled: true}, now)
			phase, reserves, reads := 0, 0, 0
			fake := &fakeAppleClient{
				validate: func(_ context.Context, s apple.Session) (apple.Session, error) { return s, nil },
				list: func(_ context.Context, s apple.Session) (apple.ListResult, apple.Session, error) {
					r := apple.ListResult{SelectedForwardTo: "primary@icloud.com"}
					if phase == 0 {
						return r, s, nil
					}
					reads++
					if mode == "list_error" {
						return r, s, &apple.Error{Kind: apple.ErrService, StatusCode: 503}
					}
					if mode == "wrong_forward" {
						r.SelectedForwardTo = "other@icloud.com"
					}
					if reserves > 0 && mode != "missing_after_recovery" && mode != "reserve_error" && mode != "confirmed_by_reserve" {
						if s.SessionToken != "recovered-token" {
							t.Fatal("recovery session not reused")
						}
						r.Aliases = []apple.Alias{{HME: "pending@icloud.com", IsActive: mode != "inactive", ForwardToEmail: "primary@icloud.com"}}
					}
					return r, s, nil
				},
				create: func(_ context.Context, s apple.Session, _, _ string) (apple.Alias, apple.Session, error) {
					return apple.Alias{HME: "pending@icloud.com"}, s, nil
				},
			}
			client := &recoveringAppleClient{fakeAppleClient: fake}
			client.reserve = func(_ context.Context, s apple.Session, address, label, note string) (apple.Alias, apple.Session, error) {
				reserves++
				if address != "pending@icloud.com" {
					t.Fatal("recovery changed candidate")
				}
				s.SessionToken = "recovered-token"
				if mode == "reserve_error" {
					return apple.Alias{}, s, &apple.Error{Kind: apple.ErrService, StatusCode: 503}
				}
				if mode == "confirmed_by_reserve" {
					return apple.Alias{HME: address, AnonymousID: "apple-reserved-id", IsActive: true}, s, nil
				}
				return apple.Alias{HME: address, IsActive: true, ForwardToEmail: "primary@icloud.com"}, s, nil
			}
			service := newTestService(t, repo, client, &fakeLocker{}, func() time.Time { return now })
			service.autoCreateConfirmationDelays = nil
			storeSession(t, service, repo, 3, apple.Session{AppleID: "owner@example.com", Region: apple.RegionGlobal, SessionToken: "initial"})
			if _, err := service.CreateAutoAlias(context.Background(), 3); !errors.Is(err, ErrAliasConfirmationPending) {
				t.Fatalf("stage: %v", err)
			}
			pending, err := repo.GetPendingAutoAliasConfirmation(context.Background(), 3)
			if err != nil {
				t.Fatal(err)
			}
			repo.pending.CreatedAt = now
			phase = 1
			if mode != "recent" {
				now = now.Add(16 * time.Minute)
			}
			alias, err := service.CreateAutoAlias(context.Background(), 3)
			if mode == "confirmed" || mode == "confirmed_by_reserve" {
				if err != nil || !alias.Enabled || alias.ID != pending.ID || repo.confirms.Load() != 1 {
					t.Fatalf("not recovered: enabled=%v confirms=%d err=%v", alias.Enabled, repo.confirms.Load(), err)
				}
			} else if err == nil || repo.confirms.Load() != 0 {
				t.Fatalf("published unconfirmed alias: err=%v", err)
			}
			want := 1
			if mode == "recent" || mode == "list_error" || mode == "wrong_forward" {
				want = 0
			}
			if reserves != want {
				t.Fatalf("recovery reserves=%d want=%d", reserves, want)
			}
			if fake.createCalls.Load() != 1 || repo.creates.Load() != 1 {
				t.Fatal("generated a second address or credential bundle")
			}
			if reads > 2 {
				t.Fatalf("unbounded recovery reads=%d", reads)
			}
		})
	}
}

func TestFreshAliasReserveProofWithOmittedListEntry(t *testing.T) {
	for _, mode := range []string{"valid_proof", "missing_id", "inactive", "changed_forwarding", "ambiguous_reserve"} {
		t.Run(mode, func(t *testing.T) {
			now := time.Date(2026, 9, 12, 7, 0, 0, 0, time.UTC)
			repo := newFakeRepository(domain.Account{ID: 3, Email: "primary@icloud.com", Enabled: true}, now)
			reads := 0
			client := &fakeAppleClient{
				validate: func(_ context.Context, s apple.Session) (apple.Session, error) { return s, nil },
				list: func(_ context.Context, s apple.Session) (apple.ListResult, apple.Session, error) {
					reads++
					forward := "primary@icloud.com"
					if reads > 1 && mode == "changed_forwarding" {
						forward = "other@icloud.com"
					}
					return apple.ListResult{SelectedForwardTo: forward}, s, nil
				},
				create: func(_ context.Context, s apple.Session, _, _ string) (apple.Alias, apple.Session, error) {
					a := apple.Alias{HME: "reserved@icloud.com", AnonymousID: "apple-id", IsActive: true}
					if mode == "missing_id" {
						a.AnonymousID = ""
					}
					if mode == "inactive" {
						a.IsActive = false
					}
					if mode == "ambiguous_reserve" {
						return a, s, &apple.Error{Kind: apple.ErrService, StatusCode: 503}
					}
					return a, s, nil
				},
			}
			service := newTestService(t, repo, client, &fakeLocker{}, func() time.Time { return now })
			service.autoCreateConfirmationDelays = nil
			storeSession(t, service, repo, 3, apple.Session{AppleID: "owner@example.com", Region: apple.RegionGlobal, SessionToken: "initial"})
			alias, err := service.CreateAutoAlias(context.Background(), 3)
			if mode == "valid_proof" {
				if err != nil || !alias.Enabled || repo.confirms.Load() != 1 {
					t.Fatalf("authoritative reserve not accepted: %v", err)
				}
			} else if err == nil || repo.confirms.Load() != 0 {
				t.Fatal("published without complete evidence")
			}
			if client.createCalls.Load() != 1 || reads != 2 {
				t.Fatal("unexpected extra creation/read")
			}
		})
	}
}

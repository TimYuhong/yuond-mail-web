package httpserver

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"icloud-api/internal/domain"
	"icloud-api/internal/hmesync"
)

type createNowHME struct {
	fakeHMESyncService
	create func(context.Context, int64) (domain.Alias, error)
}

func (f *createNowHME) CreateAutoAlias(ctx context.Context, id int64) (domain.Alias, error) {
	return f.create(ctx, id)
}

func TestAdminAPICreateNow(t *testing.T) {
	env := newAdminAPITestEnv(t)
	cookie, csrf, _ := env.createSession(t, "instant-admin", "unused-password")
	account := adminAPITestCreateAccount(t, env, "reader@example.test")
	now := time.Now()
	env.server.now = func() time.Time { return now }
	post := func() *httptest.ResponseRecorder {
		path := fmt.Sprintf("/admin/api/v1/accounts/%d/aliases/create-now", account.ID)
		return env.request(t, http.MethodPost, path, nil, "", []*http.Cookie{cookie}, csrf)
	}
	checkCooldown := func(r *httptest.ResponseRecorder) {
		t.Helper()
		if r.Code != http.StatusTooManyRequests || adminAPITestErrorCode(t, r) != "CREATE_NOW_COOLDOWN" {
			t.Fatalf("expected cooldown, status=%d", r.Code)
		}
	}
	queued := make(chan int64, 4)
	env.server.SetIdleSync(func(id int64, _ time.Time) error {
		queued <- id
		return nil
	})
	locked := false
	env.server.SetAccountLocker(func(_ context.Context, id int64, fn func() error) error {
		locked = true
		defer func() { locked = false }()
		return fn()
	})
	hme := &createNowHME{}
	hme.getSession = func(context.Context, int64) (hmesync.SessionInfo, error) {
		if !locked {
			t.Fatal("session checked outside account lock")
		}
		return hmesync.SessionInfo{Status: hmesync.StatusAuthenticated}, nil
	}
	calls := 0
	hme.create = func(ctx context.Context, id int64) (domain.Alias, error) {
		calls++
		if locked || id != account.ID {
			t.Fatal("unexpected account or nested account lock")
		}
		if calls == 1 {
			return domain.Alias{}, hmesync.ErrAccountMismatch
		}
		if calls == 2 {
			now = now.Add(time.Minute)
			checkCooldown(post())
		}
		return env.store.CreateAlias(ctx, domain.Alias{
			AccountID: id, Address: fmt.Sprintf("alias%d@example.test", calls), Enabled: true,
		})
	}
	env.server.SetHMESyncService(hme)
	if r := post(); r.Code != http.StatusConflict || adminAPITestErrorCode(t, r) != hmesync.CodeAccountMismatch {
		t.Fatalf("forwarding mismatch status=%d", r.Code)
	}
	for _, want := range []string{"alias2@example.test", "alias3@example.test"} {
		r := post()
		var envelope struct {
			Data struct {
				Alias adminAPIAliasDTO `json:"alias"`
			} `json:"data"`
		}
		if r.Code != http.StatusCreated || json.Unmarshal(r.Body.Bytes(), &envelope) != nil {
			t.Fatalf("invalid create response, status=%d", r.Code)
		}
		alias := envelope.Data.Alias
		if alias.ID < 1 || alias.AccountID != account.ID || alias.Address != want || alias.DirectLinkPath == "" {
			t.Fatal("invalid alias DTO")
		}
		select {
		case id := <-queued:
			if id != account.ID {
				t.Fatalf("queued account %d", id)
			}
		case <-time.After(time.Second):
			t.Fatal("missing sync")
		}
		now = now.Add(15*time.Second - time.Nanosecond)
		checkCooldown(post())
		now = now.Add(time.Nanosecond)
	}
	if calls != 3 {
		t.Fatalf("creator calls=%d", calls)
	}
	audits, err := env.store.ListAuditLogs(context.Background(), 100, 0)
	if err != nil {
		t.Fatal(err)
	}
	successes := 0
	for _, audit := range audits {
		if audit.Action == "alias_create_now" && audit.Result == "success" {
			successes++
		}
	}
	if successes != 2 {
		t.Fatalf("success audits=%d", successes)
	}
	select {
	case <-queued:
		t.Fatal("unexpected extra sync")
	case <-time.After(50 * time.Millisecond):
	}
}

func TestAdminAPICreateNowRejected(t *testing.T) {
	env := newAdminAPITestEnv(t)
	cookie, csrf, _ := env.createSession(t, "reject-admin", "unused-password")
	queued := make(chan int64, 6)
	env.server.sync = func(id int64) error { queued <- id; return nil }
	for _, tc := range []struct {
		name   string
		status string
		code   string
	}{
		{"disabled", hmesync.StatusAuthenticated, "ACCOUNT_DISABLED"},
		{"custom", hmesync.StatusAuthenticated, "CUSTOM_MAILBOX_NO_APPLE"},
		{"missing", "", hmesync.CodeLoginRequired},
		{"login", hmesync.StatusLoginRequired, hmesync.CodeLoginRequired},
		{"expired", hmesync.StatusExpired, hmesync.CodeSessionExpired},
	} {
		t.Run(tc.name, func(t *testing.T) {
			account := adminAPITestCreateAccount(t, env, tc.name+"@example.test")
			account.Enabled = tc.name != "disabled"
			if tc.name == "custom" {
				account.MailboxType = domain.MailboxTypeCustom
				account.EmailSuffix = "example.test"
			}
			if _, err := env.store.UpdateAccount(context.Background(), account); err != nil {
				t.Fatal(err)
			}
			hme := &createNowHME{}
			hme.getSession = func(context.Context, int64) (hmesync.SessionInfo, error) {
				return hmesync.SessionInfo{Status: tc.status}, nil
			}
			hme.create = func(context.Context, int64) (domain.Alias, error) {
				t.Fatal("unexpected creation")
				return domain.Alias{}, nil
			}
			env.server.SetHMESyncService(hme)
			if tc.name == "missing" {
				env.server.SetHMESyncService(nil)
			}
			path := fmt.Sprintf("/admin/api/v1/accounts/%d/aliases/create-now", account.ID)
			r := env.request(t, http.MethodPost, path, nil, "", []*http.Cookie{cookie}, csrf)
			if r.Code != http.StatusConflict || adminAPITestErrorCode(t, r) != tc.code {
				t.Fatalf("expected %s, status=%d", tc.code, r.Code)
			}
		})
	}
	select {
	case <-queued:
		t.Fatal("rejected creation queued sync")
	case <-time.After(50 * time.Millisecond):
	}
}

func TestBeginCreateNowPrunesOnlyExpiredAccounts(t *testing.T) {
	now := time.Now()
	s := &Server{now: func() time.Time { return now }}
	for _, id := range []int64{1, 2, 3} {
		if !s.beginCreateNow(id) {
			t.Fatalf("initial request blocked for %d", id)
		}
	}
	s.finishCreateNow(1, true)
	now = now.Add(time.Second)
	s.finishCreateNow(2, true)
	now = now.Add(14 * time.Second)
	if !s.beginCreateNow(4) {
		t.Fatal("unrelated account blocked")
	}
	if _, ok := s.createNowUntil[1]; ok {
		t.Fatal("expired cooldown retained at deadline")
	}
	if s.beginCreateNow(2) || s.beginCreateNow(3) {
		t.Fatal("active cooldown or in-flight request removed")
	}
}

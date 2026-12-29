package httpserver

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"icloud-api/internal/domain"
)

func TestGeneratedOTPURLUsesCompactCodeJSONWithoutBreakingHistoryAPI(t *testing.T) {
	env := newAdminAPITestEnv(t)
	env.server.sync = nil
	env.server.cfg.Timezone = time.FixedZone("UTC+8", 8*60*60)
	if err := env.store.ConfigureMailArchive(t.TempDir(), 1<<20); err != nil {
		t.Fatalf("configure mail archive: %v", err)
	}
	account := adminAPITestCreateAccount(t, env, "compact-code@icloud.com")
	alias, credentials := createV2AliasFixture(t, env, account.ID, "compact-alias@icloud.com")

	dto, err := env.server.adminAPIAliasFromDomain(alias)
	if err != nil {
		t.Fatalf("build alias DTO: %v", err)
	}
	if !strings.HasPrefix(dto.OTPURLPath, "/api/v1/otp?token=") {
		t.Fatalf("generated OTP URL path = %q", dto.OTPURLPath)
	}

	received := time.Date(2026, 9, 18, 6, 30, 0, 0, time.UTC)
	account, err = env.store.GetAccount(context.Background(), account.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err := env.store.ApplyMailboxSync(context.Background(), account.ID, account.UpdatedAt, []domain.Alias{alias}, domain.MailboxSyncResult{
		ArchivedMessages: []domain.ArchivedMessage{{
			AccountID: account.ID, UIDValidity: 91, UID: 1, InternalDate: received,
			Subject: "Your verification code", RawMIME: []byte("Subject: Your verification code\r\n\r\n654321"),
			OTP: "654321", AliasIDs: []int64{alias.ID},
		}},
		State: domain.IMAPSyncState{AccountID: account.ID, UIDValidity: 91, LastUID: 1, UpdatedAt: received},
		Reset: true,
	}, received); err != nil {
		t.Fatalf("archive OTP fixture: %v", err)
	}

	router, err := env.server.Router()
	if err != nil {
		t.Fatalf("build router: %v", err)
	}
	compact := serveV2Request(router, http.MethodGet, dto.OTPURLPath, "", nil)
	if compact.Code != http.StatusOK || !strings.HasPrefix(compact.Header().Get("Content-Type"), "application/json") {
		t.Fatalf("compact code response status/type = %d %q; body=%s", compact.Code, compact.Header().Get("Content-Type"), compact.Body.String())
	}
	var body struct {
		Email string  `json:"email"`
		Code  *string `json:"code"`
		Mail  *struct {
			Subject string `json:"subject"`
			Time    string `json:"time"`
		} `json:"mail"`
	}
	if err := json.Unmarshal(compact.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode compact code JSON: %v", err)
	}
	if body.Email != alias.Address || body.Code == nil || *body.Code != "654321" || body.Mail == nil ||
		body.Mail.Subject != "Your verification code" || body.Mail.Time != "2026-09-18T14:30:00+08:00" {
		t.Fatalf("compact code JSON = %#v", body)
	}
	if strings.Contains(compact.Body.String(), `"otp"`) || strings.HasPrefix(strings.TrimSpace(compact.Body.String()), "[") {
		t.Fatalf("compact endpoint leaked history shape: %s", compact.Body.String())
	}

	history := serveV2Request(router, http.MethodGet, "/api/v1/otp", "", map[string]string{
		"Authorization": "Bearer " + credentials.APIKey,
	})
	if history.Code != http.StatusOK || !strings.HasPrefix(strings.TrimSpace(history.Body.String()), "[") ||
		!strings.Contains(history.Body.String(), `"otp":"654321"`) {
		t.Fatalf("history API compatibility status = %d; body=%s", history.Code, history.Body.String())
	}
}

func TestCompactCodeJSONUsesNullsWhenNoCodeExists(t *testing.T) {
	env := newAdminAPITestEnv(t)
	env.server.sync = nil
	account := adminAPITestCreateAccount(t, env, "compact-empty@icloud.com")
	alias, _ := createV2AliasFixture(t, env, account.ID, "empty-alias@icloud.com")
	dto, err := env.server.adminAPIAliasFromDomain(alias)
	if err != nil {
		t.Fatal(err)
	}
	router, err := env.server.Router()
	if err != nil {
		t.Fatal(err)
	}
	response := serveV2Request(router, http.MethodGet, dto.OTPURLPath, "", nil)
	if response.Code != http.StatusOK || strings.TrimSpace(response.Body.String()) != `{"email":"empty-alias@icloud.com","code":null,"mail":null}` {
		t.Fatalf("empty compact response = status %d body %s", response.Code, response.Body.String())
	}
}

func TestCompactCodeJSONIgnoresBrowserHTMLAccept(t *testing.T) {
	env := newAdminAPITestEnv(t)
	env.server.sync = nil
	account := adminAPITestCreateAccount(t, env, "compact-browser@icloud.com")
	alias, _ := createV2AliasFixture(t, env, account.ID, "browser-alias@icloud.com")
	dto, err := env.server.adminAPIAliasFromDomain(alias)
	if err != nil {
		t.Fatal(err)
	}
	router, err := env.server.Router()
	if err != nil {
		t.Fatal(err)
	}
	response := serveV2Request(router, http.MethodGet, dto.OTPURLPath, "", map[string]string{
		"Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
	})
	if response.Code != http.StatusOK || !strings.HasPrefix(response.Header().Get("Content-Type"), "application/json") ||
		strings.TrimSpace(response.Body.String()) != `{"email":"browser-alias@icloud.com","code":null,"mail":null}` {
		t.Fatalf("browser compact response = status %d type=%q body=%s", response.Code, response.Header().Get("Content-Type"), response.Body.String())
	}
}

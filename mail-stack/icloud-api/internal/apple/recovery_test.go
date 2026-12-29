package apple

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"
)

func TestReserveExistingAliasNeverGeneratesOrRetries(t *testing.T) {
	for _, mode := range []string{"success", "upstream", "wrong_address", "explicit_failure", "invalid_input"} {
		t.Run(mode, func(t *testing.T) {
			calls := 0
			client, err := NewClient(Config{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				calls++
				if r.Method != "POST" || r.URL.Path != "/v1/hme/reserve" {
					t.Fatalf("unexpected request %s %s", r.Method, r.URL.Path)
				}
				var body map[string]string
				if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
					t.Fatal(err)
				}
				if len(body) != 3 || body["hme"] != "pending@icloud.com" || body["label"] != "label" {
					t.Fatal("candidate or metadata changed")
				}
				headers := http.Header{"Set-Cookie": {"recovered=checkpoint; Path=/; Secure"}}
				switch mode {
				case "upstream":
					return nil, io.ErrUnexpectedEOF
				case "wrong_address":
					return testResponse(r, 200, `{"success":true,"result":{"hme":{"hme":"other@icloud.com"}}}`, headers), nil
				case "explicit_failure":
					return testResponse(r, 200, `{"success":false}`, headers), nil
				default:
					return testResponse(r, 200, `{"success":true,"result":{"hme":{"hme":"pending@icloud.com","isActive":true}}}`, headers), nil
				}
			})})
			if err != nil {
				t.Fatal(err)
			}
			candidate := "pending@icloud.com"
			if mode == "invalid_input" {
				candidate = "not-an-email"
			}
			a, s, err := client.ReserveExistingAlias(context.Background(), Session{Region: RegionGlobal, DSID: "42", ClientID: "test", PremiumMailSettingsURL: "https://p01-maildomainws.icloud.com"}, candidate, "label", "note")
			wantCalls := 1
			if mode == "invalid_input" {
				wantCalls = 0
			}
			if calls != wantCalls {
				t.Fatalf("requests=%d want=%d", calls, wantCalls)
			}
			if mode == "success" {
				if err != nil || a.HME != candidate || len(s.Cookies) != 1 {
					t.Fatalf("recovery failed: %v", err)
				}
			} else {
				if err == nil {
					t.Fatal("accepted failed recovery")
				}
				var typed *Error
				if errors.As(err, &typed) && typed.Retryable {
					t.Fatal("mutation marked automatically retryable")
				}
				if strings.Contains(err.Error(), "pending@icloud.com") {
					t.Fatal("diagnostic leaked address")
				}
			}
		})
	}
}

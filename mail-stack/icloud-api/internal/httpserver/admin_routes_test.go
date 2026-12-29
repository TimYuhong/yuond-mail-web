package httpserver

import (
	"net/http"
	"strings"
	"testing"
)

func TestAdminAPIRoutesWithoutStaticPages(t *testing.T) {
	const adminPath = "/0123456789abcdef0123456789abcdef/admin"
	env := newAdminAPITestEnv(t)
	env.server.cfg.AdminPath = adminPath
	router, err := env.server.Router()
	if err != nil {
		t.Fatal(err)
	}
	for _, method := range []string{http.MethodGet, http.MethodHead} {
		for _, path := range []string{"", "/", "/login", "/index.html", "/accounts/42", "/assets", "/assets/app.js"} {
			for _, base := range []string{adminPath, "/admin"} {
				res := serveAdminRouterRequest(router, method, base+path, nil, nil)
				if res.Code != http.StatusNotFound || strings.Contains(res.Header().Get("Content-Type"), "text/html") {
					t.Fatalf("%s %s returned status %d, type %q", method, path, res.Code, res.Header().Get("Content-Type"))
				}
				if method == http.MethodHead && res.Body.Len() != 0 {
					t.Fatalf("HEAD %s returned a body", path)
				}
			}
		}
	}
	for _, base := range []string{adminPath + "/api/v1", legacyAdminAPIBasePath} {
		csrf := serveAdminRouterRequest(router, http.MethodGet, base+"/auth/csrf", nil, nil)
		if csrf.Code != http.StatusOK || !strings.HasPrefix(csrf.Header().Get("Content-Type"), "application/json") {
			t.Fatalf("CSRF response = %d, type %q", csrf.Code, csrf.Header().Get("Content-Type"))
		}
		missing := serveAdminRouterRequest(router, http.MethodGet, base+"/not-found", nil, nil)
		if missing.Code != http.StatusNotFound || !strings.HasPrefix(missing.Header().Get("Content-Type"), "application/json") ||
			!strings.Contains(missing.Header().Get("Cache-Control"), "no-store") {
			t.Fatalf("missing API response = %d, headers %v", missing.Code, missing.Header())
		}
	}
}

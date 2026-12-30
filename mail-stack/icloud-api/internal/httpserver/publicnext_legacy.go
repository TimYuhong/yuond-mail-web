package httpserver

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"html"
	"os"
	"path/filepath"
	"strings"

	"github.com/gin-gonic/gin"
)

const publicLegacyDir = "ICLOUD_API_PUBLIC_LEGACY_DIR"

// Generated offline from the original public_view.py. Only the HTML shell
// changes. Keep all data, SSE and authorization on the same Go routes.
func legacyEntry(c *gin.Context, status int, dir, address string, short bool) {
	if !filepath.IsAbs(dir) {
		c.Status(503)
		return
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		c.Status(503)
		return
	}
	defer root.Close()
	name := "entry.html"
	if address != "" {
		name = "token.html"
		if short {
			name = "short.html"
		}
	}
	raw, err := root.ReadFile(name)
	page := string(raw)
	if err != nil || !strings.Contains(page, `data-reader-legacy="v1"`) || strings.Count(page, "<script>") != 1 || strings.Count(page, "</script>") != 1 {
		c.Status(503)
		return
	}
	page = legacyAddressSlots(page, address)
	_, script, _ := strings.Cut(page, "<script>")
	script, _, ok := strings.Cut(script, "</script>")
	if !ok {
		c.Status(503)
		return
	}
	digest := sha256.Sum256([]byte(script))
	hash := base64.StdEncoding.EncodeToString(digest[:])
	c.Header("Content-Security-Policy", "default-src 'none'; script-src 'sha256-"+hash+"'; style-src 'unsafe-inline'; connect-src 'self'; frame-src 'self' blob:; img-src 'self' https: http: data:; font-src data:; form-action 'none'; base-uri 'none'; frame-ancestors 'self'")
	c.Data(status, "text/html; charset=utf-8", []byte(page))
}

func legacyAddressSlots(page, address string) string {
	// Go's JSON encoder escapes <, >, &, U+2028 and U+2029 in a script.
	// Replace both slots in a single pass, even for marker-shaped addresses.
	encoded, _ := json.Marshal(address)
	return strings.NewReplacer("__ADDRESS_HTML__", html.EscapeString(address), "__ADDRESS_JSON__", string(encoded)).Replace(page)
}

package httpserver

import (
	_ "embed"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"github.com/gin-gonic/gin"
)

// Frozen viewer contract from the original app.openapi() with a synthetic
// ADMIN_PREFIX=/demo-console/admin. The console's separate API is unchanged.
//
//go:embed events_openapi.json
var eventContract string

// Keep the docs on this authenticated origin. No remote schema validator,
// fonts or CDN, and no inline script or embedded runtime credentials.
const eventPage = `<!doctype html><html lang="zh-CN"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Yuond Mail Box API</title>
<link rel="stylesheet" href="./docs-assets/swagger-ui.css"></head>
<body><div id="swagger-ui"><a href="./openapi.json">打开接口定义</a></div>
<script src="./docs-assets/swagger-ui-bundle.js"></script>
<script src="./docs-assets/swagger-init.js"></script></body></html>`
const eventInit = `if(window.SwaggerUIBundle) SwaggerUIBundle({url:"./openapi.json",dom_id:"#swagger-ui",deepLinking:true,validatorUrl:null});`

func (s *Server) registerEventDocs(m *gin.RouterGroup) {
	dir := os.Getenv("ICLOUD_API_SWAGGER_DIR")
	if dir == "" {
		dir = "/app/swagger-ui"
	}
	prefix, _ := json.Marshal(s.cfg.AdminPath)
	spec := []byte(strings.ReplaceAll(eventContract, "/demo-console/admin", string(prefix[1:len(prefix)-1])))
	m.GET("/openapi.json", func(c *gin.Context) { c.Data(200, "application/json", spec) })
	m.GET("/docs", func(c *gin.Context) {
		c.Header("Content-Security-Policy", "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'")
		c.Data(200, "text/html; charset=utf-8", []byte(eventPage))
	})
	m.GET("/docs-assets/:filename", func(c *gin.Context) {
		name := c.Param("filename")
		switch name {
		case "swagger-init.js":
			c.Data(200, "application/javascript; charset=utf-8", []byte(eventInit))
			return
		case "swagger-ui-bundle.js":
			c.Header("Content-Type", "application/javascript; charset=utf-8")
		case "swagger-ui.css":
			c.Header("Content-Type", "text/css; charset=utf-8")
		default:
			c.JSON(404, gin.H{"detail": "asset not found"})
			return
		}
		f, err := os.Open(filepath.Join(dir, name))
		if err != nil {
			c.JSON(404, gin.H{"detail": "asset not found"})
			return
		}
		defer f.Close()
		stat, err := f.Stat()
		if err != nil || !stat.Mode().IsRegular() {
			c.AbortWithStatus(404)
			return
		}
		http.ServeContent(c.Writer, c.Request, name, stat.ModTime(), f)
	})
}

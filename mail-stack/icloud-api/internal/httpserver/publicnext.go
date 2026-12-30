package httpserver

import (
	"bytes"
	"context"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"

	"github.com/gin-gonic/gin"

	"icloud-api/internal/viewer"
)

// No admin session, alias selector or write callback is reachable here. The
// resolver binds the public credential to one enabled delivery address and ID.
type publicReader struct {
	box     *viewer.Reader
	resolve func(context.Context, string, string) (string, int64, error)
	stream  func(*gin.Context, string, func(context.Context) bool)
}

const publicTokenPrefix = "/api/v1/view"

func (s *Server) registerPublicNext(router *gin.Engine) {
	if s.next == nil {
		return
	}
	r := publicReader{box: s.next.box, resolve: s.next.resolvePublic, stream: s.servePublicEvents}
	r.register(router)
}

func (s *Server) publicNextEnabled() bool {
	return os.Getenv("ICLOUD_API_PUBLIC_DIR") != "" || os.Getenv(publicLegacyDir) != ""
}

func (s *Server) publicNextEntry(c *gin.Context) { publicEntry(c, http.StatusOK) }

func (r publicReader) register(router *gin.Engine) {
	router.GET("/html", func(c *gin.Context) { publicEntry(c, http.StatusOK) })
	router.GET("/viewer-assets/:name", publicAsset)
	router.HEAD("/viewer-assets/:name", publicAsset)
	for _, prefix := range []string{publicTokenPrefix, "/html/:code"} {
		for _, suffix := range []string{"", "/events", "/messages", "/messages/:id", "/messages/:id/html"} {
			router.GET(prefix+suffix, func(c *gin.Context) { r.handle(c, prefix, suffix) })
		}
	}
}

// Only the standalone public build uses this asset prefix. An accidental
// admin dist mount must fail closed, even if someone knows an asset hash.
var publicFile = regexp.MustCompile(`^reader-[A-Za-z0-9_-]{8,64}\.(js|css|woff2|svg|webp|png)$`)

func openPublicRoot() (*os.Root, error) {
	dir := os.Getenv("ICLOUD_API_PUBLIC_DIR")
	if !filepath.IsAbs(dir) {
		return nil, os.ErrNotExist
	}
	return os.OpenRoot(dir)
}

func publicAsset(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	name := c.Param("name")
	if !publicFile.MatchString(name) {
		c.Status(404)
		return
	}
	root, err := openPublicRoot()
	if err != nil {
		c.Status(404)
		return
	}
	defer root.Close()
	file, err := root.Open("viewer-assets/" + name)
	if err != nil {
		c.Status(404)
		return
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() {
		c.Status(404)
		return
	}
	c.Header("Cache-Control", "public, max-age=31536000, immutable")
	c.Header("X-Content-Type-Options", "nosniff")
	c.Header("Content-Type", map[string]string{".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".woff2": "font/woff2", ".webp": "image/webp", ".png": "image/png", ".svg": "image/svg+xml"}[filepath.Ext(name)])
	http.ServeContent(c.Writer, c.Request, name, info.ModTime(), file)
}

func publicEntry(c *gin.Context, status int) {
	publicReaderEntry(c, status, "", false)
}

func publicReaderEntry(c *gin.Context, status int, address string, short bool) {
	c.Header("Cache-Control", "no-store")
	c.Header("X-Content-Type-Options", "nosniff")
	c.Header("Referrer-Policy", "no-referrer")
	c.Header("X-Frame-Options", "SAMEORIGIN")
	if dir := os.Getenv(publicLegacyDir); dir != "" {
		legacyEntry(c, status, dir, address, short)
		return
	}
	c.Header("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-src 'self'; img-src 'self' https: http: data:; font-src 'self' data:; form-action 'none'; base-uri 'none'; frame-ancestors 'self'")
	root, err := openPublicRoot()
	if err != nil {
		c.Status(503)
		return
	}
	defer root.Close()
	doc, err := root.ReadFile("index.html")
	const marker = `data-yuond-reader="ready"`
	if err != nil || !bytes.Contains(doc, []byte(marker)) {
		c.Status(503)
		return
	}
	if status == 401 {
		// Serve an inert, helpful error page while keeping the API's 401
		// status. Never interpolate addresses, codes, or tokens into HTML.
		doc = bytes.Replace(doc, []byte(marker), []byte(`data-yuond-reader="expired"`), 1)
	}
	c.Data(status, "text/html; charset=utf-8", doc)
}

func (r publicReader) handle(c *gin.Context, prefix, suffix string) {
	c.Header("Cache-Control", "no-store")
	c.Header("Referrer-Policy", "no-referrer")
	params, err := url.ParseQuery(c.Request.URL.RawQuery)
	if err != nil {
		c.JSON(400, gin.H{"detail": "invalid query"})
		return
	}
	code, token := c.Param("code"), ""
	if prefix == publicTokenPrefix {
		if len(params["token"]) > 1 {
			c.JSON(401, gin.H{"detail": "unauthorized"})
			return
		}
		token = params.Get("token")
		if suffix == "" {
			token = strings.TrimSpace(token)
			if token == "" {
				publicEntry(c, 200)
				return
			}
		}
		if token == "" {
			issue := gin.H{"loc": []string{"query", "token"}, "input": nil, "type": "missing", "msg": "Field required"}
			if params.Has("token") {
				issue["type"], issue["msg"], issue["input"], issue["ctx"] = "string_too_short", "String should have at least 1 character", "", gin.H{"min_length": 1}
			}
			c.JSON(422, gin.H{"detail": []gin.H{issue}})
			return
		}
	}
	ctx := c.Request.Context()
	address, aid, err := r.resolve(ctx, code, token)
	deny := func() {
		if suffix == "" && strings.Contains(c.GetHeader("Accept"), "text/html") {
			publicEntry(c, 401)
		} else {
			c.JSON(401, gin.H{"detail": "unauthorized"})
		}
	}
	if err != nil || aid <= 0 || address == "" {
		deny()
		return
	}
	// Check the complete binding again after a potentially expensive MIME read.
	// A replacement at the same address, rotation or revocation cannot expose
	// the new recipient's mail. SSE also invokes this check throughout its life.
	valid := func(ctx context.Context) bool {
		a, id, err := r.resolve(ctx, code, token)
		return err == nil && id == aid && address == a
	}
	switch suffix {
	case "":
		publicReaderEntry(c, 200, address, code != "")
	case "/events":
		r.stream(c, address, valid)
	case "/messages":
		data, err := r.box.List(ctx, address, params)
		if err != nil {
			sendViewerResult(c, nil, err)
			return
		}
		if data.AliasID != aid || data.Address != address || !valid(ctx) {
			deny()
			return
		}
		out := gin.H{"address": address, "messages": data.Messages}
		if data.NextCursor != nil {
			out["next_cursor"] = *data.NextCursor
		}
		c.JSON(200, out)
	default:
		id, err := strconv.ParseInt(c.Param("id"), 10, 64)
		if err != nil {
			c.JSON(422, gin.H{"detail": []gin.H{{"type": "int_parsing", "loc": []string{"path", "msg_id"}, "msg": "Input should be a valid integer, unable to parse string as an integer", "input": c.Param("id")}}})
			return
		}
		// Public opens, including the standalone HTML endpoint, must never
		// change the administrator's read flags. Use the actual preview path.
		d, err := r.box.Detail(ctx, address, id, prefix, true, nil)
		if err != nil {
			sendViewerResult(c, nil, err)
			return
		}
		if d.AliasID != aid || d.Address != address || !valid(ctx) {
			deny()
			return
		}
		if suffix == "/messages/:id/html" {
			for k, v := range viewer.HTMLHeaders() {
				c.Writer.Header()[k] = v
			}
			c.Data(200, "text/html; charset=utf-8", []byte(*d.HTML))
			return
		}
		link := "/messages/" + strconv.FormatInt(id, 10) + "/html"
		if token != "" {
			link = publicTokenPrefix + link + "?token=" + url.QueryEscape(token)
		} else {
			link = "/html/" + url.PathEscape(code) + link
		}
		out := gin.H{"id": id, "address": address, "from": d.From, "to": d.To, "subject": d.Subject,
			"received_at": d.ReceivedAt, "otp": d.OTP, "has_html": d.HasHTML, "text": d.Text,
			"attachments": d.Attachments, "html_url": link}
		switch strings.ToLower(strings.TrimSpace(params.Get("preview"))) {
		case "1", "true", "yes":
			out["html"] = d.HTML
		}
		c.JSON(200, out)
	}
}

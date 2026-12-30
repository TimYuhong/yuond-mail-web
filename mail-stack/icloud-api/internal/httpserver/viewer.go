package httpserver

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"

	"icloud-api/internal/inbox"
	"icloud-api/internal/viewer"
)

// The viewer is a read-only consumer. Opening a message is a conditional
// write, so only the existing state owner commits it and invalidates caches.
type viewerService struct {
	*viewer.Reader
	writer string
	client *http.Client
}

func (s *Server) SetViewer(reader *viewer.Reader, origin string) error {
	u, err := url.Parse(origin)
	if err != nil || u.Scheme != "http" || u.User != nil || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" ||
		(u.Path != "" && u.Path != "/") || (u.Hostname() != "uapi-mail-viewer" && u.Hostname() != "127.0.0.1" && u.Hostname() != "::1") {
		return errors.New("ICLOUD_API_VIEWER_ORIGIN must be the internal viewer service or loopback HTTP origin")
	}
	if s.inbox == nil || reader == nil {
		return errors.New("missing inbox or viewer reader")
	}
	// No environment proxy, redirects, cookie jar or user-supplied host.
	s.viewer = &viewerService{Reader: reader, writer: "http://" + u.Host + s.cfg.AdminPath + "/api/v1/mail-box",
		client: &http.Client{Timeout: 8 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
			Transport: &http.Transport{MaxConnsPerHost: 8, MaxIdleConnsPerHost: 8, IdleConnTimeout: 60 * time.Second}}}
	return nil
}

func (v *viewerService) markRead(cookie *http.Cookie) viewer.MarkRead {
	return func(ctx context.Context, aliasID int64, id int64, address string) error {
		if marked, err := v.AlreadyRead(ctx, aliasID, id); err != nil || marked {
			return err
		}
		path := v.writer + "/messages/" + strconv.FormatInt(id, 10) + "/read?address=" + url.QueryEscape(address)
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, path, nil)
		if err != nil {
			return err
		}
		req.AddCookie(cookie)
		req.Header.Set("X-Yuond-Delivery-Alias", strconv.FormatInt(aliasID, 10))
		res, err := v.client.Do(req)
		if err != nil {
			return err
		}
		defer res.Body.Close()
		switch res.StatusCode {
		case 204:
			return nil
		case 401:
			return &inbox.Error{Status: 401, Detail: "unauthorized"}
		case 409:
			return &inbox.Error{Status: 409, Detail: "delivery changed"}
		case 404:
			return &inbox.Error{Status: 404, Detail: "message not found"}
		default:
			return &inbox.Error{Status: 502, Detail: "read state update failed"}
		}
	}
}

func (s *Server) registerViewer(group *gin.RouterGroup) {
	for _, path := range []string{"/messages", "/messages/:id", "/messages/:id/html", "/recent-arrivals", "/unread", "/arrival-trend"} {
		group.GET(path, func(c *gin.Context) { s.viewMail(c, path) })
	}
}

func (s *Server) viewMail(c *gin.Context, path string) {
	session, ok := s.authorizeMailbox(c)
	if !ok {
		return
	}
	r := c.Request
	v := s.viewer
	params, err := url.ParseQuery(strings.ReplaceAll(r.URL.RawQuery, ";", "%3B"))
	if err != nil {
		c.JSON(400, gin.H{"detail": "invalid query"})
		return
	}
	for k, values := range params {
		params[k] = values[len(values)-1:]
	}
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	prefix := s.cfg.AdminPath + "/api/v1/mail-box"
	var read fetchSnapshot
	key := inboxKey{admin: session.AdminID, version: session.PasswordVersion, route: path}
	switch path {
	case "/arrival-trend":
		read = func(ctx context.Context) (any, error) { return v.Trend(ctx) }
	case "/unread":
		addresses := params.Get("addresses")
		key.params = addresses
		read = func(ctx context.Context) (any, error) { return v.Unread(ctx, addresses) }
	case "/recent-arrivals":
		var ids [2]int64
		var issues []gin.H
		for i, name := range []string{"alias_id", "message_id"} {
			if params.Has(name) {
				ids[i] = positiveQueryInt(params.Get(name), name, 1<<63-1, &issues)
			}
		}
		if len(issues) > 0 {
			c.JSON(422, gin.H{"detail": issues})
			return
		}
		if (ids[0] == 0) != (ids[1] == 0) {
			c.JSON(400, gin.H{"detail": "both identifiers required"})
			return
		}
		if ids[0] != 0 {
			data, err := v.Recent(ctx, ids[0], ids[1])
			sendViewerResult(c, data, err)
			return
		}
		read = func(ctx context.Context) (any, error) { return v.Recent(ctx, 0, 0) }
	default:
		address := params.Get("address")
		var issues []gin.H
		var id int64
		if path != "/messages" {
			id, err = strconv.ParseInt(c.Param("id"), 10, 64)
			if err != nil {
				issues = append(issues, gin.H{"type": "int_parsing", "loc": []string{"path", "msg_id"}, "msg": "Input should be a valid integer, unable to parse string as an integer", "input": c.Param("id")})
			}
		}
		if !params.Has("address") {
			issues = append(issues, gin.H{"type": "missing", "loc": []string{"query", "address"}, "msg": "Field required", "input": nil})
		} else if address == "" {
			issues = append(issues, gin.H{"type": "string_too_short", "loc": []string{"query", "address"}, "msg": "String should have at least 1 character", "input": "", "ctx": gin.H{"min_length": 1}})
		}
		if len(issues) > 0 {
			c.JSON(422, gin.H{"detail": issues})
			return
		}
		address = strings.ToLower(strings.TrimSpace(address))
		if address == "" {
			c.JSON(400, gin.H{"detail": "missing address"})
			return
		}
		if strings.ContainsRune(address, 0) {
			c.JSON(400, gin.H{"detail": "invalid address"})
			return
		}

		if path == "/messages" {
			key.params = params.Encode()
			read = func(ctx context.Context) (any, error) { return v.List(ctx, address, params) }
			break
		}
		if path == "/messages/:id" {
			switch strings.ToLower(strings.TrimSpace(params.Get("preview"))) {
			case "1", "true", "yes":
				key.params = strconv.FormatInt(id, 10) + ":" + address
				read = func(ctx context.Context) (any, error) { return v.Detail(ctx, address, id, prefix, true, nil) }
			}
			if read != nil {
				break
			}
		}
		// Each open must independently confirm an existing read flag or
		// receive the owner's acknowledgement. Never batch side effects.
		cookie, err := r.Cookie(sessionCookie)
		if err != nil {
			c.JSON(401, gin.H{"detail": "unauthorized"})
			return
		}
		mark := v.markRead(cookie)
		if s.next != nil {
			mark = s.nextMarkRead
		}
		if path == "/messages/:id/html" {
			doc, err := v.HTML(ctx, address, id, mark)
			if err != nil {
				sendMailboxJSON(c, nil, err)
				return
			}
			for name, values := range viewer.HTMLHeaders() {
				c.Writer.Header()[name] = values
			}
			c.Data(200, "text/html; charset=utf-8", []byte(doc))
			return
		}
		detail, err := v.Detail(ctx, address, id, prefix, false, mark)
		sendViewerResult(c, detail, err)
		return
	}
	body, err := s.inbox.snapshot(ctx, key, read)
	sendMailboxJSON(c, body, err)
}

func sendViewerResult(c *gin.Context, data any, err error) {
	var body []byte
	if err == nil {
		body, err = json.Marshal(data)
	}
	sendMailboxJSON(c, body, err)
}

package httpserver

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"

	"sync/atomic"
	"testing"
	"time"

	"icloud-api/internal/inbox"
	"icloud-api/internal/viewer"
)

func TestViewerOptIn(t *testing.T) {
	env := newAdminAPITestEnv(t)
	reader := viewer.New(nil, nil, t.TempDir())
	defer reader.Close()
	const origin = "http://127.0.0.1:20019"
	if env.server.SetViewer(reader, origin) == nil {
		t.Fatal("accepted without read-state store")
	}
	env.server.SetInboxReader(inboxStub(func(context.Context, inbox.Query) (inbox.Page, error) { return inbox.Page{}, nil }))
	for _, invalid := range []string{"", "http://example.org", origin + "/other", origin + "?q=1", "http://user@127.0.0.1", "http://127.0.0.1.example.test"} {
		if env.server.SetViewer(reader, invalid) == nil {
			t.Fatalf("accepted %s", invalid)
		}
	}
	check := func(method, path string, status int) {
		t.Helper()
		router, err := env.server.Router()
		if err != nil {
			t.Fatal(err)
		}
		w := httptest.NewRecorder()
		r := httptest.NewRequest(method, "http://test.example/admin/api/v1/mail-box/"+path, nil)
		router.ServeHTTP(w, r)
		if w.Code != status {
			t.Errorf("%s %s -> %d", method, path, w.Code)
		}
	}
	check("GET", "messages/7", 404)
	if err := env.server.SetViewer(reader, origin); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"messages", "messages/7", "messages/7/html", "recent-arrivals", "unread", "arrival-trend"} {
		check("GET", path, 401)
		for _, method := range []string{"POST", "DELETE", "PATCH", "PUT"} {
			check(method, path, 404)
		}
	}
	check("POST", "messages/7/read", 404)
}

func TestViewerWriteReceipt(t *testing.T) {
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err = db.Exec("CREATE TABLE read_messages(alias_id INT,message_id INT);INSERT INTO read_messages VALUES(4,12)"); err != nil {
		t.Fatal(err)
	}
	reader := viewer.New(nil, db, t.TempDir())
	defer reader.Close()
	var code, calls atomic.Int32
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		cookie, err := r.Cookie(sessionCookie)
		if err != nil || cookie.Value != "fixture" || len(r.Cookies()) != 1 || r.Method != "POST" ||
			r.URL.Path != "/admin/api/v1/mail-box/messages/12/read" || r.URL.Query().Get("address") != "one+two@example.test" ||
			r.Header.Get("X-Yuond-Delivery-Alias") != "3" {
			t.Error("writer received the wrong delivery or credentials")
		}
		w.Header().Set("Location", "/other")
		w.WriteHeader(int(code.Load()))
	}))
	defer ts.Close()
	s := newAdminAPITestEnv(t).server
	s.SetInboxReader(inboxStub(func(context.Context, inbox.Query) (inbox.Page, error) { return inbox.Page{}, nil }))
	if err := s.SetViewer(reader, ts.URL); err != nil {
		t.Fatal(err)
	}
	mark := s.viewer.markRead(&http.Cookie{Name: sessionCookie, Value: "fixture"})
	for response, status := range map[int]int{204: 0, 401: 401, 404: 404, 409: 409, 307: 502, 500: 502, 200: 502} {
		code.Store(int32(response))
		before := calls.Load()
		if err := mark(t.Context(), 4, 12, "already@example.test"); err != nil || calls.Load() != before {
			t.Fatal("redundant write")
		}
		err := mark(t.Context(), 3, 12, "one+two@example.test")
		var problem *inbox.Error
		if (status == 0 && err != nil) || (status != 0 && (!errors.As(err, &problem) || problem.Status != status)) || calls.Load() != before+1 {
			t.Fatalf("write response %d yielded %v", response, err)
		}
	}
}

// The old HTTP write receipt is compiled only for the V7.2 differential fixture.
func (s *Server) SetViewer(reader *viewer.Reader, origin string) error {
	u, err := url.Parse(origin)
	if err != nil || u.Scheme != "http" || u.User != nil || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" ||
		(u.Path != "" && u.Path != "/") || (u.Hostname() != "127.0.0.1" && u.Hostname() != "::1") {
		return errors.New("test receipt must use loopback HTTP")
	}
	if s.inbox == nil || reader == nil {
		return errors.New("missing inbox or viewer reader")
	}
	// No environment proxy, redirects, cookie jar or user-supplied host.
	writer := "http://" + u.Host + s.cfg.AdminPath + "/api/v1/mail-box"
	client := &http.Client{Timeout: 8 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		Transport: &http.Transport{MaxConnsPerHost: 8, MaxIdleConnsPerHost: 8, IdleConnTimeout: 60 * time.Second}}
	s.viewer = &viewerService{Reader: reader, markRead: func(cookie *http.Cookie) viewer.MarkRead {
		return func(ctx context.Context, aliasID int64, id int64, address string) error {
			if marked, err := reader.AlreadyRead(ctx, aliasID, id); err != nil || marked {
				return err
			}
			path := writer + "/messages/" + strconv.FormatInt(id, 10) + "/read?address=" + url.QueryEscape(address)
			req, err := http.NewRequestWithContext(ctx, http.MethodPost, path, nil)
			if err != nil {
				return err
			}
			req.AddCookie(cookie)
			req.Header.Set("X-Yuond-Delivery-Alias", strconv.FormatInt(aliasID, 10))
			res, err := client.Do(req)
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
	}}
	return nil
}

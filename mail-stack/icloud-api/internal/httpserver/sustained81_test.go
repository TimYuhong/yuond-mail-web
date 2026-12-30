package httpserver

import (
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"sync/atomic"
	"testing"
)

// Incremental least squares over the duration of the run. Live heap means
// bytes marked during the last GC, not the sum of all objects ever allocated.
type slope81 struct {
	n, x, y, xx, xy float64
}

func (s *slope81) add(hours, value float64) float64 {
	s.n++
	dx := hours - s.x
	s.x += dx / s.n
	s.y += (value - s.y) / s.n
	s.xx += dx * (hours - s.x)
	s.xy += dx * (value - s.y)
	if s.xx == 0 {
		return 0
	}
	return s.xy / s.xx
}

func TestSlope81(t *testing.T) {
	for _, want := range []float64{-2.1, 0, 5.6} {
		var s slope81
		for _, x := range []float64{0, .3, .7, 1.8, 24} {
			if v := s.add(x, 42+x*want); x > 0 && math.Abs(v-want) > 1e-10 {
				t.Fatal(x, v, want)
			}
		}
	}
}

// Model independent browser sources exclusively in the test backend.
// Only the test scheduler assigns a source and only during serialized login.
// No caller-supplied address, header or change to trusted proxies / limits.
func clients81(t *testing.T, l *lab79) *atomic.Int32 {
	var slot atomic.Int32
	router := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == l.api+"/auth/login" {
			r.RemoteAddr = fmt.Sprintf("192.0.2.%d:12345", slot.Load()+1)
		}
		l.handler.ServeHTTP(w, r)
	}))
	t.Cleanup(router.Close)
	l.base = router.URL
	l.base = l.edge(t)
	return &slot
}

func checkSessions81(t *testing.T, l *lab79, clients []*http.Client, tokens []string) {
	t.Helper()
	cookies, csrf := map[string]bool{}, map[string]bool{}
	for i, c := range clients {
		cookie := perf79Cookie(t, c, l.base+l.mail+"/inbox")
		if cookies[cookie] || tokens[i] == "" || csrf[tokens[i]] {
			t.Fatalf("shared session or CSRF at slot %d", i)
		}
		cookies[cookie], csrf[tokens[i]] = true, true
	}
	var sessions, distinct int
	labMust79(t, l.db.QueryRowContext(t.Context(), "SELECT count(*),count(distinct csrf) FROM admin_sessions").Scan(&sessions, &distinct))
	if sessions != len(clients) || distinct != len(clients) {
		t.Fatalf("session count %d, unique tokens %d, expected %d", sessions, distinct, len(clients))
	}
}

func logout81(t *testing.T, l lab79, c *http.Client, csrf string) {
	t.Helper()
	l.client, l.csrf = c, csrf
	old := l.replay(t)
	l.request(t, "POST", l.api+"/auth/logout", nil, 204)
	old.request(t, "GET", l.api+"/auth/session", nil, 401)
	old.request(t, "GET", l.mail+"/inbox", nil, 401)
	c.CloseIdleConnections()
}

// Only successful logins against the throwaway synthetic account. One
// simulated source must still observe the real production rate limiter.
func TestSingleSource81(t *testing.T) {
	if os.Getenv("YUOND_NGINX") != "true" {
		t.Skip("set YUOND_NGINX=true and YUOND_LAB=true")
	}
	l := newLab79(t, 0)
	slot := clients81(t, l)
	logout81(t, *l, l.client, l.csrf)
	for range 8 {
		c, token := l.login(t)
		logout81(t, *l, c, token)
	}
	var data struct {
		Data struct {
			Token string `json:"csrf_token"`
		}
	}
	labMust79(t, json.Unmarshal(l.request(t, "GET", l.api+"/auth/csrf", nil, 200), &data))
	l.csrf = data.Data.Token
	l.request(t, "POST", l.api+"/auth/login", map[string]string{"username": l.username, "password": l.password}, 429)
	checkSessions81(t, l, nil, nil)
	slot.Store(1)
	c, token := l.login(t)
	logout81(t, *l, c, token)
}

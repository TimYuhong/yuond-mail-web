package httpserver

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"icloud-api/internal/events"
	"icloud-api/internal/store"
)

func TestOptedInDelivery702(t *testing.T) {
	e, cookie := eventFixture(t)
	s := e.server
	now := time.Now()
	if _, err := e.store.DB().Exec("UPDATE archived_messages SET created_at=? WHERE id=11", now.Add(-time.Second).UnixNano()); err != nil {
		t.Fatal(err)
	}
	sig := events.Signal{Alias: 1, Message: 11, Event: 4, Kind: "insert", Started: now, Queued: now}
	name, payload := s.arrivalPayload(t.Context(), sig)
	b, _ := json.Marshal(payload)
	if name != "new_mail" || !bytes.Contains(b, []byte("\"partial\":true")) || !bytes.Contains(b, []byte("123456")) {
		t.Fatal("missing targeted arrival")
	}
	for _, q := range []string{
		"INSERT INTO vault_aliases VALUES(1,'notify@example.test',1,'protected',1)",
		"UPDATE aliases SET enabled=false WHERE id=1",
	} {
		if _, err := e.store.DB().Exec(q); err != nil {
			t.Fatal(err)
		}
		name, payload = s.arrivalPayload(t.Context(), sig)
		if name == "new_mail" || len(payload) != 0 {
			t.Fatal("exposed private delivery")
		}
	}
	sig.Message = 0
	if name, _ = s.arrivalPayload(t.Context(), sig); name != "resync_required" {
		t.Fatal("unbound query")
	}
	if w := e.request(t, "GET", eventBase+"/performance?traces=1", nil, "", nil, ""); w.Code != 401 {
		t.Fatal("anonymous trace access")
	}
	if w := e.request(t, "POST", eventBase+"/performance?trace=1", nil, "", nil, ""); w.Code != 401 {
		t.Fatal("anonymous trace injection")
	}
	book := s.next.events.traces
	c, _ := gin.CreateTestContext(httptest.NewRecorder())
	c.Request = httptest.NewRequest("GET", "/events", nil)
	c.Request.AddCookie(cookie)
	sig.Message = 11
	book.published(sig)
	ticket := book.begin(c, sig, false, now)
	book.archive(store.ArchiveTiming{AliasID: 1, MessageID: 11, CommitMS: now.UnixMilli()})
	book.flushed(sig, ticket.ID, now.UnixMilli()+1)
	valid := fmt.Sprintf("{\"id\":%q,\"ready_ms\":25.4,\"render_ms\":10,\"transit_ms\":3.4,\"uncertainty_ms\":2.1}", ticket.ID)
	other, _, _ := e.createSession(t, "other", "synthetic-other")
	post := func(body string, k *http.Cookie, want int) {
		t.Helper()
		w := e.request(t, "POST", eventBase+"/performance?trace=1", []byte(body), "application/json", []*http.Cookie{k}, "")
		if w.Code != want {
			t.Fatalf("trace acceptance %d want %d", w.Code, want)
		}
	}
	post(valid, other, 422)
	post(valid[:len(valid)-1]+`,"transit_upper_ms":5}`, cookie, 422)
	post(strings.Replace(valid, "25.4", "-1", 1), cookie, 422)
	post(strings.Replace(valid, "25.4", "1", 1), cookie, 422)
	post(valid+"{}", cookie, 422)
	post(strings.Replace(valid, "\"transit_ms\"", "\"extra\"", 1), cookie, 422)
	post(valid, cookie, 200)
	post(valid, cookie, 422)
	w := e.request(t, "GET", eventBase+"/performance?traces=1", nil, "", []*http.Cookie{cookie}, "")
	if v := w.Body.String(); w.Code != 200 || !strings.Contains(v, "25.4") || !strings.Contains(v, "commit_ack_ms") || !strings.Contains(v, "hub_publish_ms") || strings.Contains(v, "@") || strings.Contains(v, cookie.Value) {
		t.Fatal("invalid timing snapshot")
	}
	upper := book.begin(c, sig, false, now)
	post(fmt.Sprintf(`{"id":"%s","ready_ms":12,"render_ms":10,"transit_upper_ms":2.34}`, upper.ID), cookie, 200)
	public := book.begin(c, sig, true, now)
	post(strings.Replace(valid, ticket.ID, public.ID, 1), cookie, 422)
}

func TestDeliveryBounds702(t *testing.T) {
	b := &traceBook{}
	for i := int64(1); i <= traceCapacity+5; i++ {
		b.archive(store.ArchiveTiming{MessageID: i, AliasID: 1})
	}
	r := b.snapshot()
	if len(r) != traceCapacity || r[0].MessageID != traceCapacity+5 || r[len(r)-1].MessageID != 6 {
		t.Fatal("ring overflow")
	}
	sig := events.Signal{Alias: 1, Message: traceCapacity + 5}
	for i := 0; i < streamsPerTrace; i++ {
		if b.begin(nil, sig, true, time.Now()) == nil {
			t.Fatal("premature cap")
		}
	}
	if b.begin(nil, sig, true, time.Now()) != nil {
		t.Fatal("stream limit")
	}
	if len(r[0].Streams) != 0 {
		t.Fatal("snapshot mutated")
	}
	for _, entry := range b.entries {
		entry.first = time.Now().Add(-2 * traceLifetime)
	}
	if len(b.snapshot()) != 0 {
		t.Fatal("expired traces returned")
	}
	t.Setenv("MAIL_DELIVERY_TIMING", "0")
	e, _ := eventFixture(t)
	if e.server.next.events.traces != nil {
		t.Fatal("disabled recorder")
	}
}

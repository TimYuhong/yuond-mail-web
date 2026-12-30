package httpserver

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"sync"
	"time"

	"github.com/gin-gonic/gin"
	"icloud-api/internal/events"
	"icloud-api/internal/store"
)

// Bounded in-process observations. No subject, code, address, message headers,
// URL, or session credential is retained. Each browser gets a separate ticket.
const (
	traceCapacity   = 512
	streamsPerTrace = 8
	traceLifetime   = 15 * time.Minute
)

type traceKey struct{ message, alias int64 }
type deliveryTrace struct {
	store.ArchiveTiming
	first     time.Time
	EventMS   int64         `json:"event_start_ms,omitempty"`
	PublishMS int64         `json:"hub_publish_ms,omitempty"`
	Streams   []streamTrace `json:"streams,omitempty"`
}
type streamTrace struct {
	owner   [32]byte
	ID      string       `json:"id"`
	View    string       `json:"view"`
	Sent    int64        `json:"sent_ms"`
	Flushed int64        `json:"flush_return_ms,omitempty"`
	Report  *clientTrace `json:"client,omitempty"`
}
type clientTrace struct {
	Upper       *float64 `json:"transit_upper_ms,omitempty"`
	ID          string   `json:"id"`
	Ready       *float64 `json:"ready_ms"`
	Render      *float64 `json:"render_ms"`
	Transit     *float64 `json:"transit_ms,omitempty"`
	Uncertainty *float64 `json:"uncertainty_ms,omitempty"`
}

type traceBook struct {
	mu      sync.Mutex
	entries map[traceKey]*deliveryTrace
	order   [traceCapacity]traceKey
	cursor  int
}

// The listener may see the committed row before the writing goroutine receives
// the COMMIT reply. Join on the actual archive link, never "most recent mail".
func (b *traceBook) entry(key traceKey) *deliveryTrace {
	if b.entries == nil {
		b.entries = make(map[traceKey]*deliveryTrace)
	}
	if t := b.entries[key]; t != nil {
		return t
	}
	delete(b.entries, b.order[b.cursor])
	b.order[b.cursor] = key
	b.cursor = (b.cursor + 1) % traceCapacity
	t := &deliveryTrace{first: time.Now()}
	t.MessageID, t.AliasID = key.message, key.alias
	b.entries[key] = t
	return t
}
func (b *traceBook) archive(t store.ArchiveTiming) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.entry(traceKey{t.MessageID, t.AliasID}).ArchiveTiming = t
}
func (b *traceBook) published(sig events.Signal) {
	b.mu.Lock()
	defer b.mu.Unlock()
	t := b.entry(traceKey{sig.Message, sig.Alias})
	if !sig.Started.IsZero() {
		t.EventMS = sig.Started.UnixMilli()
	}
	if !sig.Queued.IsZero() {
		t.PublishMS = sig.Queued.UnixMilli()
	}
	if !sig.ReceivedAt.IsZero() {
		t.InternalSec = sig.ReceivedAt.Unix()
	}
}
func sessionTag(c *gin.Context) [32]byte {
	value, _ := c.Cookie(sessionCookie)
	return sha256.Sum256([]byte(value))
}
func (b *traceBook) begin(c *gin.Context, sig events.Signal, public bool, sent time.Time) *streamTrace {
	var nonce [16]byte
	rand.Read(nonce[:])
	item := streamTrace{ID: hex.EncodeToString(nonce[:]), Sent: sent.UnixMilli(), View: "island"}
	if public {
		item.View = "reader"
	} else {
		item.owner = sessionTag(c)
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	t := b.entry(traceKey{sig.Message, sig.Alias})
	if len(t.Streams) >= streamsPerTrace {
		return nil
	}
	t.Streams = append(t.Streams, item)
	return &item
}
func (b *traceBook) flushed(sig events.Signal, id string, when int64) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if t := b.entries[traceKey{sig.Message, sig.Alias}]; t != nil {
		for i := range t.Streams {
			if t.Streams[i].ID == id {
				t.Streams[i].Flushed = when
				return
			}
		}
	}
}
func (b *traceBook) snapshot() []deliveryTrace {
	out := []deliveryTrace{}
	if b == nil {
		return out
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	now := time.Now()
	for i := 1; i <= len(b.entries); i++ {
		k := b.order[(b.cursor+traceCapacity-i)%traceCapacity]
		t := *b.entries[k]
		if now.Sub(t.first) > traceLifetime {
			break
		}
		t.Streams = append([]streamTrace(nil), t.Streams...)
		out = append(out, t)
	}
	return out
}

func (b *traceBook) report(p clientTrace, owner [32]byte) bool {
	if b == nil || len(p.ID) != 32 || p.Ready == nil || p.Render == nil || *p.Render < 0 || *p.Ready < *p.Render || *p.Ready > 120000 ||
		(p.Upper != nil && (p.Transit != nil || p.Uncertainty != nil || *p.Upper <= 0 || *p.Upper > 3000)) ||
		(p.Transit == nil) != (p.Uncertainty == nil) ||
		(p.Transit != nil && (*p.Transit < 0 || *p.Transit > 30000)) ||
		(p.Uncertainty != nil && (*p.Uncertainty < 0 || *p.Uncertainty > 3000)) {
		return false
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	for i := 1; i <= len(b.entries); i++ {
		t := b.entries[b.order[(b.cursor+traceCapacity-i)%traceCapacity]]
		if time.Since(t.first) > traceLifetime {
			break
		}
		for j := range t.Streams {
			r := &t.Streams[j]
			if r.ID == p.ID && r.View == "island" && r.owner == owner && r.Report == nil {
				r.Report = &p
				return true
			}
		}
	}
	return false
}
func (s *Server) postTrace(c *gin.Context, data []byte) {
	var p clientTrace
	d := json.NewDecoder(bytes.NewReader(data))
	d.DisallowUnknownFields()
	if len(data) > 512 || d.Decode(&p) != nil || d.Decode(new(any)) != io.EOF || !s.next.events.traces.report(p, sessionTag(c)) {
		c.JSON(422, gin.H{"detail": "invalid or expired timing sample"})
		return
	}
	c.JSON(200, gin.H{"ok": true})
}

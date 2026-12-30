package events

import (
	"testing"
	"time"
)

func TestPublicationTiming(t *testing.T) {
	h := NewHub(8, 8)
	sub := h.Subscribe(12)
	defer sub.Close()
	var published []Signal
	worker := &Consumer{
		Hub: h, Metrics: NewPerformance(true),
		Readable: func(path string) bool { return path == "ready" },
		Published: func(sig Signal) {
			h.Stats() // Must run outside the fanout lock.
			published = append(published, sig)
		},
	}
	received := time.Now().Add(-time.Second).UnixNano()
	d := delivery{
		Signal: Signal{Event: 1, Alias: 12, Message: 70, Kind: "insert"},
		state:  "available", path: "ready", account: 2, received: received, created: received + 123456789,
	}
	if !worker.deliver(d) || !worker.deliver(d) || len(published) != 1 || len(sub.queue) != 1 {
		t.Fatal("first insert must publish once, including lost-ACK replays")
	}
	sig := <-sub.Next()
	if sig != published[0] || sig.ReceivedAt.UnixNano() != d.received || sig.ArchivedAt.UnixNano() != d.created ||
		sig.Started.IsZero() || sig.Queued.IsZero() || sig.Queued.Before(sig.Started) {
		t.Fatalf("publication clock mismatch: %+v", sig)
	}
	sub.Close()
	d.Event++
	d.Message++
	d.account = 0
	if !worker.deliver(d) || len(published) != 1 {
		t.Fatal("withdrawn delivery produced a timing signal")
	}
	d.account = 2
	d.path = "missing"
	if worker.deliver(d) || len(published) != 1 {
		t.Fatal("missing content was published or ACKed before retry")
	}
	d.path = "ready"
	d.attempts++
	if !worker.deliver(d) || len(published) != 2 || published[1].Message != d.Message {
		t.Fatal("successful offline retry not recorded")
	}
	d.Event++
	d.Kind = "delete"
	if !worker.deliver(d) || len(published) != 2 {
		t.Fatal("coarse invalidation counted as a delivery")
	}
}

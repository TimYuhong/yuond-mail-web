// Package events consumes the transactional mail_events outbox. The fanout
// queues hold only delivery keys and timestamps, never message content, tokens or addresses.
package events

import (
	"sync"
	"time"
)

type Signal struct {
	Event, Alias, Message int64
	Kind                  string
	// InternalDate may have only whole-second precision. ArchivedAt is
	// the archive sync timestamp, not a PostgreSQL commit timestamp.
	ReceivedAt, ArchivedAt time.Time
	Started, Queued        time.Time // consumer delivery start and hub publish
}

type Subscription struct {
	hub   *Hub
	alias int64
	queue chan Signal
}

func (s *Subscription) Next() <-chan Signal { return s.queue }

func (s *Subscription) Close() {
	h := s.hub
	h.mu.Lock()
	defer h.mu.Unlock()
	group := h.groups[s.alias]
	if _, ok := group[s]; !ok {
		return
	}
	delete(group, s)
	if len(group) == 0 {
		delete(h.groups, s.alias)
	}
	h.clients--
}

type Hub struct {
	mu                     sync.Mutex
	groups                 map[int64]map[*Subscription]struct{}
	mailboxes              map[int64]map[chan struct{}]struct{}
	max, perAlias, clients int
	dropped, liveDropped   uint64
	seen                   map[int64]struct{}
	recent                 [4096]int64
	pos                    int
}

func NewHub(max, perAlias int) *Hub {
	return &Hub{
		max: max, perAlias: perAlias, groups: make(map[int64]map[*Subscription]struct{}),
		mailboxes: make(map[int64]map[chan struct{}]struct{}), seen: make(map[int64]struct{}),
	}
}

// WatchMailbox coalesces invalidations for an authenticated IMAP session.
// One pending wake is enough: the client always rereads the authoritative
// mailbox. No content is shared and IMAP does not consume SSE client slots.
func (h *Hub) WatchMailbox(alias int64) (<-chan struct{}, func()) {
	if alias <= 0 {
		return nil, nil
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.mailboxes[alias] == nil {
		h.mailboxes[alias] = make(map[chan struct{}]struct{})
	}
	wake := make(chan struct{}, 1)
	h.mailboxes[alias][wake] = struct{}{}
	return wake, func() {
		h.mu.Lock()
		defer h.mu.Unlock()
		delete(h.mailboxes[alias], wake)
		if len(h.mailboxes[alias]) == 0 {
			delete(h.mailboxes, alias)
		}
	}
}

func (h *Hub) HasMailboxWatchers() bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.mailboxes) > 0
}

func (h *Hub) wakeMailbox(alias int64) {
	for wake := range h.mailboxes[alias] {
		select {
		case wake <- struct{}{}:
		default:
		}
	}
}

// Alias zero receives only the coarse admin stream. Negative IDs are invalid.
func (h *Hub) Subscribe(alias int64) *Subscription {
	h.mu.Lock()
	defer h.mu.Unlock()
	group := h.groups[alias]
	if alias < 0 || h.clients >= h.max || alias > 0 && len(group) >= h.perAlias {
		return nil
	}
	if group == nil {
		group = make(map[*Subscription]struct{})
		h.groups[alias] = group
	}
	s := &Subscription{hub: h, alias: alias, queue: make(chan Signal, 32)}
	group[s] = struct{}{}
	h.clients++
	return s
}

func (h *Hub) Stats() (global, local int, dropped, liveDropped uint64) {
	h.mu.Lock()
	defer h.mu.Unlock()
	n := len(h.groups[0])
	return n, h.clients - n, h.dropped, h.liveDropped
}

// Publish happens before acknowledging the database row. A lost ACK may
// replay it. Use exact event IDs, never a high-water mark (commits reorder).
func (h *Hub) Publish(e Signal) bool {
	_, ok := h.publish(e)
	return ok
}

func (h *Hub) publish(e Signal) (Signal, bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if e.Event != 0 {
		if _, ok := h.seen[e.Event]; ok {
			return Signal{}, false
		}
		delete(h.seen, h.recent[h.pos])
		h.seen[e.Event] = struct{}{}
		h.recent[h.pos] = e.Event
		h.pos = (h.pos + 1) % len(h.recent)
	}
	e.Queued = time.Now()
	if e.Alias > 0 {
		h.offer(e.Alias, e)
	}
	h.offer(0, e)
	return e, true
}

// Calibrate after reconnect or a change with an unknown recipient. A client
// that missed any signal must refetch once rather than infer a partial delta.
func (h *Hub) Calibrate() {
	h.mu.Lock()
	defer h.mu.Unlock()
	for id := range h.groups {
		h.offer(id, Signal{Kind: "change", Queued: time.Now()})
	}
	for id := range h.mailboxes {
		if len(h.groups[id]) == 0 {
			h.wakeMailbox(id)
		}
	}
}

func (h *Hub) offer(alias int64, e Signal) {
	if alias > 0 {
		h.wakeMailbox(alias)
	}
	for s := range h.groups[alias] {
		select {
		case s.queue <- e:
		default:
			// Sole producer under h.mu. Replace backlog with a loss marker
			// without waiting on the network or blocking another subscriber.
			n := len(s.queue)
			for i := 0; i < n; i++ {
				select {
				case <-s.queue:
					if alias == 0 {
						h.dropped++
					} else {
						h.liveDropped++
					}
				default:
				}
			}
			s.queue <- Signal{Kind: "change", Queued: e.Queued}
		}
	}
}

// PublishFlags refreshes only affected mailbox streams and sends one coarse
// resync to each admin, regardless of how many deliveries changed.
func (h *Hub) PublishFlags(aliases map[int64]struct{}) {
	if len(aliases) == 0 {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	e := Signal{Kind: "change", Queued: time.Now()}
	h.offer(0, e)
	for aid := range aliases {
		if aid > 0 {
			e.Alias = aid
			h.offer(aid, e)
		}
	}
}

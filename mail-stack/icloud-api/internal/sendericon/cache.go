package sendericon

import (
	"context"
	"sync"
	"time"
	"weak"
)

// Images are requested independently of inbox and delivery endpoints. Bound
// both the active work and the cache, including unsuccessful lookups.
type Cache struct {
	mu     sync.Mutex
	icons  map[string]*entry
	load   func(context.Context, string) ([]byte, bool)
	slots  chan struct{}
	window time.Time
	starts int
	timer  *time.Timer
	next   time.Time
}
type entry struct {
	data    []byte
	expires time.Time
	ready   chan struct{}
}

func New() *Cache {
	return &Cache{icons: make(map[string]*entry), slots: make(chan struct{}, 4), load: fetch}
}

func (c *Cache) Lookup(ctx context.Context, host string) []byte {
	domain := rootDomain(host)
	if domain == "" || ctx.Err() != nil {
		return nil
	}
	c.mu.Lock()
	now := time.Now()
	if hit := c.icons[domain]; hit != nil && (hit.expires.IsZero() || now.Before(hit.expires)) {
		c.mu.Unlock()
		select {
		case <-ctx.Done():
			return nil
		case <-hit.ready:
			return hit.data
		}
	}
	if now.Sub(c.window) >= time.Minute {
		c.window = now
		c.starts = 0
	}
	if c.starts >= 60 {
		c.mu.Unlock()
		return nil
	}
	if len(c.icons) >= 512 && c.icons[domain] == nil {
		var oldest string
		for key, it := range c.icons {
			if !it.expires.IsZero() && (oldest == "" || it.expires.Before(c.icons[oldest].expires)) {
				oldest = key
			}
		}
		if oldest == "" {
			c.mu.Unlock()
			return nil
		}
		delete(c.icons, oldest)
	}
	c.starts++
	e := &entry{ready: make(chan struct{})}
	c.icons[domain] = e
	c.mu.Unlock()

	go c.fill(domain, e)
	select {
	case <-ctx.Done():
		return nil
	case <-e.ready:
		return e.data
	}
}

func (c *Cache) fill(domain string, e *entry) {
	// Coalesce concurrent requests from multiple rows, including requests
	// that outlive the original tab. Never create a timer per cached icon.
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	var data []byte
	ttl := 10 * time.Second
	select {
	case c.slots <- struct{}{}:
		// Share one bounded retry across all rows for this domain. A timeout
		// must never create a six-hour negative cache entry.
		transient := false
		for attempt := 0; attempt < 2 && ctx.Err() == nil; attempt++ {
			work, stop := context.WithTimeout(ctx, 4*time.Second)
			var retry bool
			data, retry = c.load(work, domain)
			transient = transient || retry || work.Err() != nil
			stop()
			if len(data) > 0 || !transient {
				break
			}
		}
		<-c.slots
		switch {
		case len(data) > 0:
			ttl = 7 * 24 * time.Hour
		case transient || ctx.Err() != nil:
			ttl = 30 * time.Second
		default:
			ttl = 6 * time.Hour
		}
	case <-ctx.Done():
	}
	c.mu.Lock()
	e.data = data
	e.expires = time.Now().Add(ttl)
	c.scheduleLocked(e.expires)
	close(e.ready)
	c.mu.Unlock()
}

// One timer per non-empty cache. An earlier miss can preempt a long-lived
// success. Dropping a router must not pin its cache until the last expiry.
func (c *Cache) scheduleLocked(at time.Time) {
	if !c.next.IsZero() && !at.Before(c.next) {
		return
	}
	c.next = at
	if c.timer != nil {
		c.timer.Reset(time.Until(at))
		return
	}
	owner := weak.Make(c)
	c.timer = time.AfterFunc(time.Until(at), func() {
		if cache := owner.Value(); cache != nil {
			cache.expire()
		}
	})
}

func (c *Cache) expire() {
	c.mu.Lock()
	defer c.mu.Unlock()
	now := time.Now()
	if c.next.IsZero() || now.Before(c.next) {
		return // Another callback already advanced the deadline.
	}
	var next time.Time
	for host, e := range c.icons {
		if e.expires.IsZero() {
			continue // Discovery is still in progress.
		}
		if !now.Before(e.expires) {
			delete(c.icons, host)
		} else if next.IsZero() || e.expires.Before(next) {
			next = e.expires
		}
	}
	c.next = time.Time{}
	if next.IsZero() {
		c.timer = nil
	} else {
		c.scheduleLocked(next)
	}
}

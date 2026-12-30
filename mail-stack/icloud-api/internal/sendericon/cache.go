package sendericon

import (
	"context"
	"sync"
	"time"
)

// Images are requested independently of inbox and delivery endpoints. Bound
// both the active work and the cache, including unsuccessful lookups.
type Cache struct {
	mu     sync.Mutex
	icons  map[string]*entry
	load   func(context.Context, string) []byte
	slots  chan struct{}
	window time.Time
	starts int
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
	if len(c.icons) >= 512 {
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
		work, stop := context.WithTimeout(ctx, 4*time.Second)
		data = c.load(work, domain)
		stop()
		<-c.slots
		ttl = 6 * time.Hour
		if len(data) > 0 {
			ttl = 7 * 24 * time.Hour
		}
	case <-ctx.Done():
	}
	c.mu.Lock()
	e.data = data
	e.expires = time.Now().Add(ttl)
	close(e.ready)
	c.mu.Unlock()
}

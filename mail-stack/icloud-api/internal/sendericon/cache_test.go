package sendericon

import (
	"context"
	"net/netip"
	"net/url"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

func TestIconPolicy(t *testing.T) {
	if rootDomain("news.mail.Company.CO.UK") != "company.co.uk" {
		t.Fatal("registrable domain")
	}
	for _, v := range []string{"127.0.0.1", "host.local", "user@site.com", "site.com:443", "https://site.com", "site.com/path", "localhost", "sub.gmail.com", "my.github.io", "com", "foo.test", "sub..site.com"} {
		if rootDomain(v) != "" {
			t.Errorf("unexpected domain %q", v)
		}
	}
	for _, ip := range []string{"127.0.0.1", "10.1.0.1", "0.0.0.0", "100.64.1.1", "169.254.169.254", "192.168.1.1", "::ffff:10.0.0.1", "::1", "64:ff9b::1", "fd00::1", "fe80::1", "2002::1", "2001:db8::1"} {
		if publicAddress(netip.MustParseAddr(ip)) {
			t.Errorf("non-public IP %s", ip)
		}
	}
	for _, v := range []string{"http://site.com", "https://other.org", "https://site.com:8000", "https://site.com/?q=x", "https://me@site.com"} {
		u, _ := url.Parse(v)
		if validRedirect(u, "site.com") {
			t.Errorf("redirect %s", v)
		}
	}
}

func TestIconCache(t *testing.T) {
	c := New()
	var calls atomic.Int32
	c.load = func(ctx context.Context, domain string) ([]byte, bool) {
		calls.Add(1)
		if domain == "site.com" {
			return []byte("png"), false
		}
		return nil, false
	}
	var wg sync.WaitGroup
	for range 20 {
		wg.Go(func() {
			if string(c.Lookup(t.Context(), "mailer.site.com")) != "png" {
				t.Error("no logo")
			}
		})
	}
	wg.Wait()
	for range 3 {
		if c.Lookup(t.Context(), "no.net") != nil {
			t.Error("bad negative result")
		}
	}
	if calls.Load() != 2 {
		t.Fatal("duplicate requests")
	}
	c.mu.Lock()
	c.icons["no.net"].expires = time.Now().Add(-time.Hour)
	c.mu.Unlock()
	c.Lookup(t.Context(), "no.net")
	if calls.Load() != 3 {
		t.Fatal("miss did not expire")
	}
}

func TestTransientIconFailure(t *testing.T) {
	for _, recoverable := range []bool{true, false} {
		c := New()
		calls := 0
		c.load = func(context.Context, string) ([]byte, bool) {
			calls++
			if recoverable && calls == 2 {
				return []byte("png"), false
			}
			return nil, true
		}
		for range 2 {
			if (len(c.Lookup(t.Context(), "mail.site.com")) > 0) != recoverable {
				t.Fatal("retry result")
			}
		}
		if calls != 2 {
			t.Fatalf("expected one shared retry, got %d requests", calls)
		}
		ttl := time.Until(c.icons["site.com"].expires)
		if (recoverable && ttl < 24*time.Hour) || (!recoverable && (ttl > 30*time.Second || ttl < time.Second)) {
			t.Fatal(ttl)
		}
	}
}

func TestIconIdleExpiry(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		c := New()
		c.load = func(_ context.Context, domain string) ([]byte, bool) {
			switch domain {
			case "site.com":
				return []byte("png"), false
			case "wait.net":
				return nil, true
			}
			return nil, false
		}
		start := time.Now()
		for _, host := range []string{"site.com", "absent.org", "wait.net"} {
			c.Lookup(t.Context(), host)
		}
		check := func(elapsed time.Duration, count int, expired string) {
			t.Helper()
			time.Sleep(time.Until(start.Add(elapsed)))
			synctest.Wait()
			c.mu.Lock()
			defer c.mu.Unlock()
			if len(c.icons) != count || c.icons[expired] != nil ||
				(c.timer == nil) != (count == 0) {
				t.Fatalf("unexpected retained entries after %v: %v", elapsed, c.icons)
			}
		}
		check(29*time.Second, 3, "")
		check(30*time.Second, 2, "wait.net")
		check(6*time.Hour, 1, "absent.org")
		check(7*24*time.Hour, 0, "site.com")
	})
}

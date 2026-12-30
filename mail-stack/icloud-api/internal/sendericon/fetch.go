// Package sendericon fetches presentation hints only. It never takes a URL,
// a message, or a mailbox address from the reader.
package sendericon

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"time"

	"golang.org/x/net/idna"
	"golang.org/x/net/publicsuffix"
)

func rootDomain(host string) string {
	if len(host) > 253 || !strings.Contains(host, ".") || strings.ContainsAny(host, "@:/?#%\\") {
		return ""
	}
	host, err := idna.Lookup.ToASCII(strings.TrimSuffix(host, "."))
	if err != nil || len(host) > 253 || strings.Contains(host, "..") || net.ParseIP(host) != nil {
		return ""
	}
	if _, icann := publicsuffix.PublicSuffix(host); !icann {
		return ""
	}
	domain, err := publicsuffix.EffectiveTLDPlusOne(host)
	if err != nil {
		return ""
	}
	switch domain {
	case "gmail.com", "googlemail.com", "outlook.com", "live.com", "hotmail.com", "icloud.com", "mac.com", "me.com", "yahoo.com", "qq.com", "163.com", "126.com", "proton.me", "protonmail.com", "example.org", "example.com", "example.net":
		return ""
	}
	return domain
}

// IsGlobalUnicast also accepts addresses reserved for non-public uses.
// Exclude transition mechanisms and special ranges before dialing.
var special = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"), netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("192.0.0.0/24"), netip.MustParsePrefix("192.0.2.0/24"),
	netip.MustParsePrefix("192.88.99.0/24"), netip.MustParsePrefix("198.18.0.0/15"),
	netip.MustParsePrefix("198.51.100.0/24"), netip.MustParsePrefix("203.0.113.0/24"),
	netip.MustParsePrefix("240.0.0.0/4"), netip.MustParsePrefix("168.63.129.16/32"),
	netip.MustParsePrefix("2001::/23"), netip.MustParsePrefix("2001:db8::/32"),
	netip.MustParsePrefix("2002::/16"), netip.MustParsePrefix("3fff::/20"),
}
var publicV6 = netip.MustParsePrefix("2000::/3")

func publicAddress(a netip.Addr) bool {
	a = a.Unmap()
	if !a.IsGlobalUnicast() || a.IsPrivate() || (a.Is6() && !publicV6.Contains(a)) {
		return false
	}
	for _, prefix := range special {
		if prefix.Contains(a) {
			return false
		}
	}
	return true
}

var errBlocked = errors.New("icon destination rejected")

func dialPublic(ctx context.Context, network, address string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(address)
	if err != nil || port != "443" || !publicHost(host) {
		return nil, errBlocked
	}
	// Absolute DNS names avoid resolver search domains. Dial a checked literal
	// while leaving the TLS hostname and certificate checks to net/http.
	ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host+".")
	if err != nil {
		return nil, err
	}
	if len(ips) == 0 {
		return nil, errBlocked
	}
	for _, ip := range ips {
		if !publicAddress(ip) {
			return nil, errBlocked
		}
	}
	dialer := net.Dialer{Timeout: 1200 * time.Millisecond}
	for _, ip := range ips {
		var conn net.Conn
		conn, err = dialer.DialContext(ctx, network, net.JoinHostPort(ip.Unmap().String(), port))
		if err == nil {
			return conn, nil
		}
	}
	return nil, err
}

func validRedirect(u *url.URL, domain string) bool {
	return u.Scheme == "https" && u.User == nil && (u.Host == domain || u.Host == "www."+domain) &&
		u.RawQuery == "" && u.Fragment == "" && len(u.Path) < 256
}

const maxDownload = 256 << 10

// The client follows redirects synchronously. Classify transport failures
// separately from sites with no valid icon, without recording the URL.
type iconAttempt struct {
	transport http.RoundTripper
	temporary bool
}

func (a *iconAttempt) RoundTrip(r *http.Request) (*http.Response, error) {
	res, err := a.transport.RoundTrip(r)
	if (err != nil && !errors.Is(err, errBlocked)) || (res != nil && res.StatusCode >= 500) {
		a.temporary = true
	}
	return res, err
}

func fetch(ctx context.Context, domain string) ([]byte, bool) {
	transport := &http.Transport{
		DialContext: dialPublic, MaxResponseHeaderBytes: 16 << 10,
		TLSHandshakeTimeout: 2 * time.Second, ResponseHeaderTimeout: 2 * time.Second,
	}
	defer transport.CloseIdleConnections()
	attempt := &iconAttempt{transport: transport}
	data := discover(ctx, domain, attempt)
	return data, attempt.temporary
}

// The page is always the sender site's own HTTPS homepage. CDN discovery
// happens only for images. Never pass along cookies, mail headers or referrers.
func readResource(ctx context.Context, transport http.RoundTripper, target *url.URL, home string) ([]byte, *url.URL) {
	if !assetURL(target) {
		return nil, nil
	}
	client := http.Client{Transport: transport, Timeout: 2 * time.Second, CheckRedirect: func(r *http.Request, via []*http.Request) error {
		if len(via) > 2 || !assetURL(r.URL) || (home != "" && !validRedirect(r.URL, home)) {
			return errBlocked
		}
		r.Header.Del("Referer")
		return nil
	}}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target.String(), nil)
	if err != nil {
		return nil, nil
	}
	req.Header.Set("Accept", "image/png,image/svg+xml,image/x-icon,image/jpeg,image/gif")
	limit := int64(maxDownload)
	if home != "" {
		req.Header.Set("Accept", "text/html,application/xhtml+xml")
		limit = 128 << 10
	}
	res, err := client.Do(req)
	if err != nil {
		return nil, nil
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return nil, nil
	}
	ct := strings.ToLower(strings.TrimSpace(strings.SplitN(res.Header.Get("Content-Type"), ";", 2)[0]))
	if home != "" {
		if ct != "" && ct != "text/html" && ct != "application/xhtml+xml" {
			return nil, nil
		}
	} else if res.ContentLength > limit || ct == "text/html" {
		return nil, nil
	}
	data, err := io.ReadAll(io.LimitReader(res.Body, limit+1))
	if err != nil {
		if attempt, ok := transport.(*iconAttempt); ok {
			attempt.temporary = true
		}
		return nil, nil
	}
	if len(data) == 0 || (home == "" && int64(len(data)) > limit) {
		return nil, nil
	}
	return data, res.Request.URL
}

func discover(ctx context.Context, domain string, transport http.RoundTripper) []byte {
	if domain == "" || domain != rootDomain(domain) {
		return nil
	}
	root := &url.URL{Scheme: "https", Host: domain, Path: "/"}
	var targets []*url.URL
	// Reserve part of the cache worker's time budget for the icon itself.
	pages, stopPages := context.WithTimeout(ctx, 2500*time.Millisecond)
	for _, host := range []string{domain, "www." + domain} {
		page := *root
		page.Host = host
		if raw, base := readResource(pages, transport, &page, domain); base != nil {
			targets = iconLinks(raw, base)
			break
		}
	}
	stopPages()
	for _, path := range []string{"/favicon.ico", "/apple-touch-icon.png", "/favicon.png", "/favicon.svg"} {
		targets = append(targets, &url.URL{Scheme: "https", Host: domain, Path: path})
	}
	seen := map[string]bool{}
	for _, target := range targets {
		if ctx.Err() != nil || len(seen) >= 7 {
			break
		}
		if seen[target.String()] {
			continue
		}
		seen[target.String()] = true
		raw, _ := readResource(ctx, transport, target, "")
		if len(raw) == 0 {
			continue
		}
		if icon := normalizeImage(raw); len(icon) > 0 {
			return icon
		}
		if icon := normalizeSVG(raw); len(icon) > 0 {
			return icon
		}
	}
	return nil
}

// Only canonical output from the two normalizers is ever cached.
func ContentType(data []byte) string {
	if bytes.HasPrefix(data, []byte("<svg ")) {
		return "image/svg+xml"
	}
	return "image/png"
}

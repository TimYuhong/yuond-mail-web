// Package sendericon fetches presentation hints only. It never takes a URL,
// a message, or a mailbox address from the reader.
package sendericon

import (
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
	if err != nil || port != "443" || rootDomain(host) == "" {
		return nil, errBlocked
	}
	// Absolute DNS names avoid resolver search domains. Dial a checked literal
	// while leaving the TLS hostname and certificate checks to net/http.
	ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host+".")
	if err != nil || len(ips) == 0 {
		return nil, errBlocked
	}
	for _, ip := range ips {
		if !publicAddress(ip) {
			return nil, errBlocked
		}
	}
	dialer := net.Dialer{Timeout: 1200 * time.Millisecond}
	for _, ip := range ips {
		if conn, e := dialer.DialContext(ctx, network, net.JoinHostPort(ip.Unmap().String(), port)); e == nil {
			return conn, nil
		}
	}
	return nil, errBlocked
}

func validRedirect(u *url.URL, domain string) bool {
	return u.Scheme == "https" && u.User == nil && (u.Host == domain || u.Host == "www."+domain) &&
		u.RawQuery == "" && u.Fragment == "" && len(u.Path) < 256
}

const maxDownload = 256 << 10

func fetch(ctx context.Context, domain string) []byte {
	transport := &http.Transport{
		DialContext: dialPublic, DisableCompression: true, MaxResponseHeaderBytes: 16 << 10,
		TLSHandshakeTimeout: 2 * time.Second, ResponseHeaderTimeout: 2 * time.Second,
	}
	defer transport.CloseIdleConnections()
	client := http.Client{Transport: transport, CheckRedirect: func(req *http.Request, via []*http.Request) error {
		if len(via) > 2 || !validRedirect(req.URL, domain) {
			return errBlocked
		}
		req.Header.Del("Referer")
		return nil
	}}
	for _, path := range []string{"/favicon.ico", "/apple-touch-icon.png", "/favicon.png"} {
		if ctx.Err() != nil {
			break
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://"+domain+path, nil)
		if err != nil {
			return nil
		}
		req.Header.Set("Accept", "image/png,image/x-icon,image/jpeg,image/gif")
		res, err := client.Do(req)
		if err != nil {
			return nil
		}
		var buf []byte
		if res.StatusCode == http.StatusOK && res.ContentLength <= maxDownload {
			buf, err = io.ReadAll(io.LimitReader(res.Body, maxDownload+1))
		}
		res.Body.Close()
		if err == nil && len(buf) > 0 && len(buf) <= maxDownload {
			if icon := normalizeImage(buf); len(icon) > 0 {
				return icon
			}
		}
	}
	return nil
}

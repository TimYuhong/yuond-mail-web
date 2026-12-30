package sendericon

import (
	"bytes"
	"net"
	"net/url"
	"strings"

	"golang.org/x/net/html"
	"golang.org/x/net/idna"
	"golang.org/x/net/publicsuffix"
)

// An icon may be hosted on a private-suffix CDN such as cloudfront.net.
// Require a public DNS suffix even there. The dialer separately validates
// every IP and dials that exact address instead of resolving it again.
func publicHost(host string) bool {
	if len(host) > 253 || !strings.Contains(host, ".") || net.ParseIP(host) != nil || strings.Contains(host, "..") {
		return false
	}
	ascii, err := idna.Lookup.ToASCII(host)
	if err != nil || !strings.EqualFold(ascii, host) {
		return false
	}
	_, ok := publicsuffix.PublicSuffix(ascii[strings.LastIndexByte(ascii, '.')+1:])
	return ok
}

// Only the server can select URLs. The caller supplied a bare sender domain.
// A second host can be reached only via an icon link or its HTTPS redirect.
func assetURL(u *url.URL) bool {
	return u != nil && u.Scheme == "https" && u.Opaque == "" && u.User == nil &&
		u.Host == u.Hostname() && publicHost(u.Host) && !strings.Contains(u.Path, `\`) &&
		len(u.String()) <= 2048
}

func resolveLink(base *url.URL, raw string) *url.URL {
	raw = strings.TrimSpace(raw)
	if raw == "" || len(raw) > 2048 || strings.HasPrefix(raw, "#") {
		return nil
	}
	u, err := base.Parse(raw)
	if err != nil || !assetURL(u) {
		return nil
	}
	u.Fragment, u.RawFragment = "", ""
	return u
}

// Read only <head>. Never run scripts, fetch manifests or use arbitrary
// page imagery. Limit both HTML work and the number of candidate requests.
func iconLinks(data []byte, page *url.URL) []*url.URL {
	z := html.NewTokenizer(bytes.NewReader(data))
	base := page
	var regular, other []string
scan:
	for i := 0; i < 2048 && len(regular)+len(other) < 20; i++ {
		kind := z.Next()
		if kind == html.ErrorToken {
			break
		}
		if kind != html.StartTagToken && kind != html.SelfClosingTagToken && kind != html.EndTagToken {
			continue
		}
		tag, more := z.TagName()
		name := string(tag)
		if name == "body" || name == "head" && kind == html.EndTagToken {
			break
		}
		if (name != "link" && name != "base") || kind == html.EndTagToken {
			continue
		}
		var rel, href, typ string
		for more {
			k, v, m := z.TagAttr()
			more = m
			switch string(k) {
			case "rel":
				rel = strings.ToLower(string(v))
			case "href":
				href = string(v)
			case "type":
				typ = strings.ToLower(string(v))
			}
		}
		if name == "base" {
			if u := resolveLink(page, href); base == page && u != nil {
				base = u
			}
			continue
		}
		if len(href) == 0 || len(href) > 2048 || strings.HasPrefix(typ, "text/") {
			continue
		}
		for _, s := range strings.Fields(rel) {
			switch s {
			case "icon":
				regular = append(regular, href)
				continue scan
			case "apple-touch-icon", "apple-touch-icon-precomposed", "mask-icon":
				other = append(other, href)
				continue scan
			}
		}
	}
	seen := map[string]bool{}
	var icons []*url.URL
	for _, raw := range append(regular, other...) {
		u := resolveLink(base, raw)
		if u == nil || seen[u.String()] {
			continue
		}
		seen[u.String()] = true
		icons = append(icons, u)
		if len(icons) == 4 {
			break
		}
	}
	return icons
}

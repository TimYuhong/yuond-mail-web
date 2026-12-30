package sendericon

import (
	"bytes"
	"image"
	"image/png"
	"io"
	"net/http"
	"net/url"
	"strings"
	"testing"
)

type iconTransport func(*http.Request) *http.Response

func (f iconTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	res := f(r)
	res.Request = r
	return res, nil
}
func iconReply(mime, body string) *http.Response {
	return &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": {mime}}, Body: io.NopCloser(strings.NewReader(body))}
}
func TestCDNDiscovery(t *testing.T) {
	var hits int
	client := iconTransport(func(r *http.Request) *http.Response {
		hits++
		if r.Referer() != "" || r.Header.Get("Cookie") != "" || r.Header.Get("Authorization") != "" {
			t.Fatal("unexpected client data")
		}
		switch r.URL.String() {
		case "https://site.com/":
			return iconReply("text/html; charset=UTF-8", `<head>
   <base href="/static/"><link rel="stylesheet" href="bad.css">
   <link rel="apple-touch-icon" href="touch.png">
   <LINK rel="shortcut ICON" href="//edge.cloudfront.net/v2/logo.svg?v=2&amp;a=3">
   <link rel="icon" href="icon.png"></head>`)
		case "https://edge.cloudfront.net/v2/logo.svg?v=2&a=3":
			res := iconReply("", "")
			res.StatusCode = 302
			res.Header.Set("Location", "https://cdn.example.net/box.svg")
			return res
		case "https://cdn.example.net/box.svg":
			return iconReply("image/svg+xml", `<svg viewBox="0 0 64 64"><circle cx="32" cy="32" r="20" fill="blue"/></svg>`)
		}
		t.Fatal(r.URL)
		return nil
	})
	result := discover(t.Context(), "site.com", client)
	if hits != 3 || ContentType(result) != "image/svg+xml" || !bytes.Contains(result, []byte("circle")) {
		t.Fatal("CDN discovery failed", hits)
	}
}

func TestVersionedPNGAndFallback(t *testing.T) {
	if rootDomain("console.product.ai") != "product.ai" || !publicHost("product.ai") {
		t.Fatal("unexpected sender host")
	}
	var pngData bytes.Buffer
	if err := png.Encode(&pngData, image.NewRGBA(image.Rect(0, 0, 96, 96))); err != nil {
		t.Fatal(err)
	}
	for _, versioned := range []bool{true, false} {
		seen := map[string]int{}
		transport := iconTransport(func(r *http.Request) *http.Response {
			seen[r.URL.Path]++
			switch r.URL.Path {
			case "/":
				if !versioned {
					return iconReply("text/html", `<html><body></body></html>`)
				}
				return iconReply("text/html", `<head><base href="/images/"><link rel="icon" href="broken.svg">
     <link rel="icon" href="broken.svg"><link rel="icon" href="favicon-96x96-v3.png"> </head>`)
			case "/images/broken.svg":
				return iconReply("image/svg+xml", `<svg viewBox="0 0 5 5"><script>alert()</script></svg>`)
			case "/images/favicon-96x96-v3.png", "/favicon.ico":
				return iconReply("image/png", pngData.String())
			default:
				t.Fatal("unexpected asset", r.URL)
				return nil
			}
		})
		out := discover(t.Context(), "site.com", transport)
		if _, err := png.Decode(bytes.NewReader(out)); err != nil || ContentType(out) != "image/png" {
			t.Fatal("expected normalized PNG")
		}
		if versioned && (seen["/images/broken.svg"] != 1 || seen["/images/favicon-96x96-v3.png"] != 1 || seen["/favicon.ico"] != 0) {
			t.Fatal(seen)
		}
		if !versioned && seen["/favicon.ico"] != 1 {
			t.Fatal(seen)
		}
	}
}

func TestLinkBounds(t *testing.T) {
	page, _ := url.Parse("https://site.com/")
	for _, s := range []string{"http://site.com/favicon.ico", "https://user@site.com/x", "https://127.0.0.1/a", "https://[::1]/x", "https://site.com:443/img", "data:image/svg+xml,abc", "file:///tmp/icon", "https://local.internal/bad", "//foo.test/f", "https://a.local/", "#skip"} {
		if resolveLink(page, s) != nil {
			t.Errorf("unexpected URL %q", s)
		}
	}
	got := iconLinks([]byte(`<html><head><script>"<link rel=icon href='/fake'>"</script></head><body><link rel=icon href="/hidden">`), page)
	if len(got) != 0 {
		t.Fatal("unexpected document content")
	}
	transport := iconTransport(func(r *http.Request) *http.Response {
		if r.URL.Host != "site.com" {
			t.Fatal("redirect followed")
		}
		res := iconReply("", "")
		res.StatusCode = 302
		res.Header.Set("Location", "https://127.0.0.1/logo")
		return res
	})
	if body, _ := readResource(t.Context(), transport, page, ""); len(body) > 0 {
		t.Fatal("unsafe redirect")
	}
}

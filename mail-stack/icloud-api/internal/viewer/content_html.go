package viewer

import (
	"html"
	"net/http"
	"strings"

	xhtml "golang.org/x/net/html"
)

// Keep these headers on the iframe endpoint even when the message is plain text.
func HTMLHeaders() http.Header {
	return http.Header{
		"Content-Security-Policy": {"sandbox allow-popups allow-popups-to-escape-sandbox; default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src * data:; font-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'"},
		"Cache-Control":           {"no-store"},
		"X-Frame-Options":         {"SAMEORIGIN"},
		"X-Content-Type-Options":  {"nosniff"},
		"Referrer-Policy":         {"no-referrer"},
	}
}

const headPrefix = `<meta charset="utf-8"><base target="_blank">`
const plainPrefix = `<!doctype html><html><head><meta charset="utf-8"><style>body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;white-space:pre-wrap;padding:18px;font-size:14px;line-height:1.7;color:#111827;margin:0;}</style></head><body>`
const htmlPrefix = `<!doctype html><html><head>` + headPrefix + `<style>body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;padding:16px;color:#111827;line-height:1.6;margin:0;}img{max-width:100%;height:auto;}</style></head><body>`

var escaped = strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;", "'", "&#x27;", `"`, "&quot;")

func (b Body) Document() string {
	// Only the first HTML request renders a cacheable revision. Merely
	// listing OTPs never builds an HTML document. Oversized output stays
	// transient, with the reserved budget already counted in the MIME LRU.
	if r := b.rendered; r != nil && r.source == b.HTML {
		var rendered string
		r.once.Do(func() {
			rendered = b.document()
			if len(rendered) <= r.budget() {
				r.doc = rendered
			}
		})
		if r.doc != "" {
			return r.doc
		}
		if rendered != "" {
			return rendered
		}
	}
	return b.document()
}

func (b Body) document() string {
	if b.HTML == "" {
		text := b.Text
		if text == "" {
			text = "(此邮件正文已淘汰或为空)"
		}
		return plainPrefix + escaped.Replace(text) + "</body></html>"
	}
	var out strings.Builder
	out.Grow(len(b.HTML))
	tokens := xhtml.NewTokenizer(strings.NewReader(b.HTML))
	hasHead := false
	skip, depth := "", 0
	for {
		kind := tokens.Next()
		if kind == xhtml.ErrorToken {
			break
		}
		if kind == xhtml.TextToken {
			// Raw entities are already encoded. Escaping literal '<' prevents
			// raw-text contents from becoming markup after removing wrappers.
			if depth == 0 {
				out.WriteString(strings.ReplaceAll(string(tokens.Raw()), "<", "&lt;"))
			}
			continue
		}
		if kind != xhtml.StartTagToken && kind != xhtml.SelfClosingTagToken && kind != xhtml.EndTagToken {
			continue
		}
		token := tokens.Token()
		tag := token.Data
		if depth > 0 {
			if tag == skip {
				if kind == xhtml.StartTagToken {
					depth++
				} else if kind == xhtml.EndTagToken {
					depth--
				}
			}
			continue
		}
		if !validName(tag) {
			continue
		}
		switch tag {
		case "script", "iframe", "object", "applet", "form":
			if kind == xhtml.StartTagToken {
				skip, depth = tag, 1
			}
			continue
		case "embed", "meta", "base":
			continue
		}
		if kind == xhtml.EndTagToken {
			switch tag {
			case "area", "br", "col", "hr", "img", "input", "link", "param", "source", "track", "wbr":
				continue
			}
			out.WriteString("</" + tag + ">")
			continue
		}
		out.WriteByte('<')
		out.WriteString(tag)
		for _, a := range token.Attr {
			name := a.Key
			if !validName(name) || strings.HasPrefix(name, "on") || name == "srcdoc" || tag == "a" && (name == "target" || name == "rel") {
				continue
			}
			switch name {
			case "href", "src", "action", "formaction", "xlink:href", "poster", "background", "cite", "longdesc", "profile":
				if dangerousURL(a.Val) {
					continue
				}
			}
			out.WriteByte(' ')
			out.WriteString(name)
			out.WriteString(`="`)
			out.WriteString(escaped.Replace(a.Val))
			out.WriteByte('"')
		}
		if tag == "a" {
			out.WriteString(` target="_blank" rel="noopener noreferrer"`)
		}
		if kind == xhtml.SelfClosingTagToken {
			out.WriteString(" /")
		}
		out.WriteByte('>')
		if tag == "head" && !hasHead && kind == xhtml.StartTagToken {
			hasHead = true
			out.WriteString(headPrefix)
		}
	}
	if hasHead {
		return out.String()
	}
	return htmlPrefix + out.String() + "</body></html>"
}

func validName(name string) bool {
	if name == "" {
		return false
	}
	for _, c := range name {
		if c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == ':' || c == '-' || c == '_' || c == '.' {
			continue
		}
		return false
	}
	return true
}

func dangerousURL(value string) bool {
	compact := strings.Map(func(r rune) rune {
		if r <= 32 || r == 127 {
			return -1
		}
		if r >= 'A' && r <= 'Z' {
			return r + 'a' - 'A'
		}
		return r
	}, value)
	return strings.HasPrefix(compact, "javascript:") || strings.HasPrefix(compact, "vbscript:") ||
		strings.HasPrefix(compact, "data:") && !strings.HasPrefix(compact, "data:image/")
}

// Extract only visible OTP text, never codes in attributes, scripts or styles.
func visibleText(raw string) string {
	if !strings.Contains(raw, "<") {
		return html.UnescapeString(raw)
	}
	tokens := xhtml.NewTokenizer(strings.NewReader(raw))
	var out strings.Builder
	skip := ""
	for {
		switch tokens.Next() {
		case xhtml.ErrorToken:
			return out.String()
		case xhtml.TextToken:
			if skip == "" {
				out.Write(tokens.Text())
			}
		case xhtml.StartTagToken:
			tag, _ := tokens.TagName()
			switch string(tag) {
			case "script", "style", "title", "head":
				if skip == "" {
					skip = string(tag)
				}
			}
			out.WriteByte(' ')
		case xhtml.EndTagToken:
			tag, _ := tokens.TagName()
			if string(tag) == skip {
				skip = ""
			}
			out.WriteByte(' ')
		default:
			out.WriteByte(' ')
		}
	}
}

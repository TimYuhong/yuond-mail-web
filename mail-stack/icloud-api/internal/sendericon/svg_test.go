package sendericon

import (
	"bytes"
	"strings"
	"testing"
)

func TestNormalizeSVG(t *testing.T) {
	src := `<?xml version="1.0"?>
	<svg width="32" height="32" xmlns="http://www.w3.org/2000/svg">
	<title>Example</title>
	<style type="text/css">@media(prefers-color-scheme:dark){.dark{fill:white}}</style>
	<defs>
	  <linearGradient id="g1" x1="0%" x2="100%">
	    <stop offset="0" stop-color="#567"/>
	    <stop offset="1" stop-color="rgb(25,55,75)"/>
	  </linearGradient>
	</defs>
	<g transform="translate(1 1)"><path class="dark" d="M2 5L1 9Z" fill="url(#g1)" /></g>
	</svg>`
	icon := normalizeSVG([]byte(src))
	if !bytes.HasPrefix(icon, []byte("<svg ")) || !bytes.Equal(icon, normalizeSVG(icon)) {
		t.Fatalf("invalid SVG %s", icon)
	}
	for _, v := range []string{`width="64"`, `viewBox="0 0 32 32"`, `fill="url(#g1)"`, "linearGradient", "M2 5L1 9Z"} {
		if !bytes.Contains(icon, []byte(v)) {
			t.Fatalf("lost %q: %s", v, icon)
		}
	}
	for _, v := range []string{"Example", "style", "dark", "class"} {
		if bytes.Contains(icon, []byte(v)) {
			t.Fatalf("unexpected %q: %s", v, icon)
		}
	}
}

func TestNormalizeSVGReject(t *testing.T) {
	const open = `<svg viewBox="0 0 16 16"><circle r="1"/>`
	for _, v := range []string{
		`<script/>`, `<path onload="f()"/>`, `<use href="#id"/>`, `<style><script/></style>`,
		`<image href="https://example.test/icon"/>`, `<animate/>`, `<foreignObject/>`, `<g xmlns="urn:foreign"/>`,
		`<g xml:base="https://example.test"/>`, `<rect style="fill:url(#g)"/>`, `<rect fill="url(https://example.test)"/>`,
		`<rect fill="url(#missing)"/>`, `<defs><linearGradient id="x" href="#x"/></defs>`,
		`<path fill="red" fill="green"/>`, `</svg><svg>`, `<g>`,
		strings.Repeat("<g>", 20) + strings.Repeat("</g>", 20), strings.Repeat("<path/>", 170),
	} {
		if normalizeSVG([]byte(open+v+"</svg>")) != nil {
			t.Errorf("accepted %s", v)
		}
	}
	for _, head := range []string{`<!DOCTYPE svg>`, `<?xml-stylesheet href="x"?>`, strings.Repeat(" ", maxSVGBytes)} {
		if normalizeSVG([]byte(head+open+"</svg>")) != nil {
			t.Error("accepted invalid preamble")
		}
	}
}

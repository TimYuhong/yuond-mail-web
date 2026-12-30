package sendericon

import (
	"bytes"
	"encoding/xml"
	"io"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

const (
	maxSVGBytes = 32 << 10
	svgNS       = "http://www.w3.org/2000/svg"
)

var (
	svgShape     = regexp.MustCompile(`^(path|rect|circle|ellipse|line|polygon|polyline)$`)
	svgID        = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,64}$`)
	svgPaint     = regexp.MustCompile(`^(#[a-fA-F0-9]{3,8}|[a-zA-Z]{1,24}|(rgb|hsl)a?\([0-9., %/+-]{1,64}\))$`)
	svgRef       = regexp.MustCompile(`^url\(#([a-zA-Z0-9_-]{1,64})\)$`)
	svgLength    = regexp.MustCompile(`^[+-]?(?:[0-9]{1,6}(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9])?(px|%)?$`)
	svgTransform = regexp.MustCompile(`^(?:(?:matrix|translate|rotate|scale|skewX|skewY)\([0-9eE., +\-]{1,128}\)[ ,]*)+$`)
	svgPath      = regexp.MustCompile(`^[MmZzLlHhVvCcSsQqTtAa0-9eE.,+\s-]+$`)
	svgPoints    = regexp.MustCompile(`^[0-9eE.,+\s-]+$`)
)

func svgValue(key, value string, refs map[string]bool) bool {
	switch key {
	case "fill", "stroke":
		if m := svgRef.FindStringSubmatch(value); m != nil {
			refs[m[1]] = true
			return true
		}
		return svgPaint.MatchString(value)
	case "color", "stop-color":
		return svgPaint.MatchString(value)
	case "d":
		return len(value) <= 16384 && svgPath.MatchString(value)
	case "points":
		return len(value) <= 4096 && svgPoints.MatchString(value)
	case "transform", "gradientTransform":
		return len(value) <= 256 && svgTransform.MatchString(value)
	case "x", "y", "width", "height", "x1", "x2", "y1", "y2", "cx", "cy", "r", "rx", "ry", "fx", "fy",
		"opacity", "offset", "stop-opacity", "fill-opacity", "stroke-width", "stroke-opacity", "stroke-miterlimit":
		return len(value) <= 32 && svgLength.MatchString(value)
	case "fill-rule", "clip-rule", "stroke-linejoin", "stroke-linecap", "gradientUnits", "spreadMethod", "shape-rendering":
		return svgID.MatchString(value)
	}
	return false
}

func svgViewport(v string) bool {
	fields := strings.Fields(strings.ReplaceAll(v, ",", " "))
	if len(fields) != 4 {
		return false
	}
	for i, f := range fields {
		x, err := strconv.ParseFloat(f, 64)
		if err != nil || !svgLength.MatchString(f) || x < -1e6 || x > 1e6 || (i >= 2 && x <= 0) {
			return false
		}
	}
	return true
}

// Rebuild a static subset with a fresh namespace. Never copy CSS, text,
// foreign namespaces or URL-bearing attributes. Paint references can only
// target local gradients, which cannot themselves reference other elements.
func normalizeSVG(raw []byte) []byte {
	if len(raw) == 0 || len(raw) > maxSVGBytes {
		return nil
	}
	dec := xml.NewDecoder(bytes.NewReader(bytes.TrimPrefix(raw, []byte("\xef\xbb\xbf"))))
	var out bytes.Buffer
	enc := xml.NewEncoder(&out)
	gradients, refs := map[string]bool{}, map[string]bool{}
	stack := []string{""}
	nodes, attributes := 0, 0
	drawn := false
	for {
		token, err := dec.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil
		}
		parent := stack[len(stack)-1]
		skip := parent == "style" || parent == "title" || parent == "desc"
		switch t := token.(type) {
		case xml.StartElement:
			name := t.Name.Local
			nodes++
			attributes += len(t.Attr)
			if skip || len(stack) > 16 || nodes > 160 || attributes > 768 || (t.Name.Space != "" && t.Name.Space != svgNS) {
				return nil
			}
			gradient := name == "linearGradient" || name == "radialGradient"
			switch parent {
			case "":
				if name != "svg" || nodes != 1 {
					return nil
				}
			case "svg", "g", "defs":
				if svgShape.MatchString(name) {
					drawn = drawn || !slices.Contains(stack, "defs")
				} else if !gradient && name != "g" && name != "defs" && name != "style" && name != "title" && name != "desc" {
					return nil
				}
			case "linearGradient", "radialGradient":
				if name != "stop" {
					return nil
				}
			default:
				return nil
			}
			stack = append(stack, name)
			start := xml.StartElement{Name: xml.Name{Local: name}}
			add := func(k, v string) { start.Attr = append(start.Attr, xml.Attr{Name: xml.Name{Local: k}, Value: v}) }
			seen := map[string]string{}
			for _, a := range t.Attr {
				k, v := a.Name.Local, strings.TrimSpace(a.Value)
				if a.Name.Space == "xmlns" {
					continue
				}
				if _, dup := seen[k]; dup || a.Name.Space != "" {
					return nil
				}
				seen[k] = v
				switch k {
				case "type", "media":
					if name != "style" {
						return nil
					}
					continue
				case "xmlns", "version", "class", "role", "aria-hidden", "aria-label", "focusable", "preserveAspectRatio":
					continue
				case "id":
					if !gradient {
						continue
					}
					if !svgID.MatchString(v) || gradients[v] {
						return nil
					}
					gradients[v] = true
				case "viewBox":
					if name != "svg" || !svgViewport(v) {
						return nil
					}
				default:
					if (gradient || name == "stop") && (k == "fill" || k == "stroke") {
						return nil
					}
					if !svgValue(k, v, refs) {
						return nil
					}
				}
				if name != "svg" || (k != "width" && k != "height") {
					add(k, v)
				}
			}
			if name == "style" || name == "title" || name == "desc" {
				continue
			}
			if name == "svg" {
				if seen["viewBox"] == "" {
					v := "0 0 " + strings.TrimSuffix(seen["width"], "px") + " " + strings.TrimSuffix(seen["height"], "px")
					if !svgViewport(v) {
						return nil
					}
					add("viewBox", v)
				}
				add("xmlns", svgNS)
				add("width", "64")
				add("height", "64")
			}
			if enc.EncodeToken(start) != nil {
				return nil
			}
		case xml.EndElement:
			stack = stack[:len(stack)-1]
			if !skip && enc.EncodeToken(xml.EndElement{Name: xml.Name{Local: parent}}) != nil {
				return nil
			}
		case xml.CharData:
			if !skip && len(bytes.TrimSpace(t)) > 0 {
				return nil
			}
		case xml.ProcInst:
			if t.Target != "xml" || nodes != 0 {
				return nil
			}
		case xml.Comment:
		default:
			return nil
		}
	}
	for id := range refs {
		if !gradients[id] {
			return nil
		}
	}
	if !drawn || len(stack) != 1 || enc.Flush() != nil || out.Len() > maxSVGBytes {
		return nil
	}
	return out.Bytes()
}

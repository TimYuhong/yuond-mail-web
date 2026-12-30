package httpserver

import (
	"errors"
	"fmt"
	"math"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"icloud-api/internal/inbox"
)

// Preserve the viewer's scalar query defaults, last duplicate wins, and
// ordered FastAPI validation details. Values stay strings until validated.
func parseInboxQuery(v url.Values) (inbox.Query, []gin.H) {
	var issues []gin.H
	value := func(name, fallback string) string {
		if a := v[name]; len(a) > 0 {
			return a[len(a)-1]
		}
		return fallback
	}
	issue := func(name, kind, msg string, ctx gin.H) {
		e := gin.H{"type": kind, "loc": []string{"query", name}, "msg": msg, "input": value(name, "")}
		if ctx != nil {
			e["ctx"] = ctx
		}
		issues = append(issues, e)
	}
	number := func(name string, fallback, max int64) int64 {
		if !v.Has(name) {
			return fallback
		}
		return positiveQueryInt(value(name, ""), name, max, &issues)
	}
	text := func(name string, max int) string {
		raw := value(name, "")
		if utf8.RuneCountInString(raw) > max {
			issue(name, "string_too_long", fmt.Sprintf("String should have at most %d characters", max), gin.H{"max_length": max})
		}
		return raw
	}
	choice := func(name, a, b string) string {
		raw := value(name, "all")
		if !slices.Contains([]string{"all", a, b}, raw) {
			expected := fmt.Sprintf("'all', '%s' or '%s'", a, b)
			issue(name, "literal_error", "Input should be "+expected, gin.H{"expected": expected})
		}
		return raw
	}
	q := inbox.Query{Limit: int(number("limit", 30, 100)), Cursor: text("cursor", 128), After: text("after", 128),
		AccountID: number("account_id", 0, math.MaxInt64), Scope: choice("scope", "external", "vault"), State: choice("state", "read", "unread"), Q: text("q", 200)}
	return q, issues
}

func positiveQueryInt(input, name string, max int64, issues *[]gin.H) int64 {
	issue := func(name, kind, msg string, ctx gin.H) {
		e := gin.H{"type": kind, "loc": []string{"query", name}, "msg": msg, "input": input}
		if ctx != nil {
			e["ctx"] = ctx
		}
		*issues = append(*issues, e)
	}
	raw := strings.TrimSpace(input)
	if whole, fraction, ok := strings.Cut(raw, "."); ok && fraction != "" && strings.Trim(fraction, "0") == "" {
		raw = whole
	}
	if strings.Contains(raw, "_") {
		for i, ch := range raw {
			if ch == '_' && (i == 0 || i+1 == len(raw) || raw[i-1] < '0' || raw[i-1] > '9' || raw[i+1] < '0' || raw[i+1] > '9') {
				issue(name, "int_parsing", "Input should be a valid integer, unable to parse string as an integer", nil)
				return 0
			}
		}
		raw = strings.ReplaceAll(raw, "_", "")
	}
	n, err := strconv.ParseInt(raw, 10, 64)
	switch {
	case err != nil && !errors.Is(err, strconv.ErrRange):
		issue(name, "int_parsing", "Input should be a valid integer, unable to parse string as an integer", nil)
	case n < 1:
		issue(name, "greater_than_equal", "Input should be greater than or equal to 1", gin.H{"ge": 1})
	case err != nil || n > max:
		issue(name, "less_than_equal", fmt.Sprintf("Input should be less than or equal to %d", max), gin.H{"le": max})
	}
	return n
}

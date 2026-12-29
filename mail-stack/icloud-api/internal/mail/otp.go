package mail

import (
	"html"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"

	xhtml "golang.org/x/net/html"
)

var otpKeywords = []string{
	"verification code", "security code", "one-time", "one time", "otp", "verify", "code",
	"验证码", "校验码", "动态码", "安全码", "一次性密码",
}

type otpCandidate struct {
	value string
	score int
	order int
}

// ExtractOTP returns one bounded numeric code. A candidate must contain four
// through eight ASCII digits and must not touch another ASCII letter or digit.
func ExtractOTP(subject, textBody, htmlBody string) string {
	sources := []string{subject, textBody}
	if strings.TrimSpace(htmlBody) != "" {
		plain := readableHTMLText(htmlBody)
		sources = append(sources, plain)
	}
	best := otpCandidate{score: -1}
	order := 0
	for sourceIndex, source := range sources {
		for index := 0; index < len(source); {
			if source[index] < '0' || source[index] > '9' {
				_, size := utf8.DecodeRuneInString(source[index:])
				if size < 1 {
					size = 1
				}
				index += size
				continue
			}
			start := index
			for index < len(source) && source[index] >= '0' && source[index] <= '9' {
				index++
			}
			length := index - start
			if length < 4 || length > 8 || adjacentLetterOrNumber(source, start, index) || isDateOrCopyrightYear(source, start, index) {
				continue
			}
			// Case conversion can change byte lengths. Bound the original text
			// first, then measure the candidate offset in the converted window.
			prefix := strings.ToLower(otpPrefix(source, start, 64))
			windowEnd := min(index+64, len(source))
			for windowEnd > index && windowEnd < len(source) && !utf8.RuneStart(source[windowEnd]) {
				windowEnd--
			}
			window := prefix + source[start:index] + strings.ToLower(source[index:windowEnd])
			score := 100 - sourceIndex
			if distance, found := nearestOTPKeyword(window, len(prefix), len(prefix)+length); found {
				score += 10_000 - min(distance, 9_000)
			}
			candidate := otpCandidate{value: source[start:index], score: score, order: order}
			order++
			if candidate.score > best.score || candidate.score == best.score && candidate.order < best.order {
				best = candidate
			}
		}
	}
	return best.value
}

func otpPrefix(source string, end, limit int) string {
	start := max(0, end-limit)
	for start < end && !utf8.RuneStart(source[start]) {
		start++
	}
	return source[start:end]
}

const (
	englishMonth = `(jan(uary)?|feb(ruary)?|mar(ch)?|apr(il)?|may|jun(e)?|jul(y)?|aug(ust)?|sep(t(ember)?)?|oct(ober)?|nov(ember)?|dec(ember)?)\.?`
	monthDay     = `(0?[1-9]|[12][0-9]|3[01])`
)

var englishDateBeforeYear = regexp.MustCompile(`\b(` + englishMonth + `\s+` + monthDay + `|` + monthDay + `\s+` + englishMonth + `),?\s+$`)

func isDateOrCopyrightYear(source string, start, end int) bool {
	if end-start != 4 {
		return false
	}
	token := source[start:end]
	if token < "1900" || token > "2099" {
		return false
	}
	// Reject ISO / slash / dot date prefixes like 2026-12-24, 2026/12/24, 2026.12.24
	if end < len(source) {
		sep := source[end]
		if sep == '-' || sep == '/' || sep == '.' {
			if hasDatePartPairAfter(source, end, sep) {
				return true
			}
		}
		// Reject Chinese year format like 2026年
		if strings.HasPrefix(source[end:], "年") {
			return true
		}
	}
	// Reject date suffixes like 24-12-2026, 12/24/2026, 24.12.2026
	if start > 0 {
		sep := source[start-1]
		if sep == '-' || sep == '/' || sep == '.' {
			if hasDatePartPairBefore(source, start-1, sep) {
				return true
			}
		}
	}
	prefix := strings.ToLower(otpPrefix(source, start, 24))
	if englishDateBeforeYear.MatchString(prefix) {
		return true
	}
	// Reject copyright notices like "Copyright 2026", "Copyright (c) 2026", "© 2026"
	if (strings.Contains(prefix, "copyright") || strings.Contains(prefix, "©") || strings.Contains(prefix, "(c)")) &&
		!containsOTPKeyword(prefix) {
		return true
	}
	return false
}

func hasDatePartPairAfter(source string, sepIdx int, sep byte) bool {
	// Expect <sep><1..2 digits><sep><1..2 digits> not followed by an ASCII digit.
	i := sepIdx + 1
	d1 := countASCIIDigits(source, i)
	if d1 < 1 || d1 > 2 {
		return false
	}
	i += d1
	if i >= len(source) || source[i] != sep {
		return false
	}
	i++
	d2 := countASCIIDigits(source, i)
	if d2 < 1 || d2 > 2 {
		return false
	}
	i += d2
	return i >= len(source) || source[i] < '0' || source[i] > '9'
}

func hasDatePartPairBefore(source string, sepIdx int, sep byte) bool {
	// Expect <1..2 digits><sep><1..2 digits><sep> not preceded by an ASCII digit.
	i := sepIdx
	d2 := countASCIIDigitsBack(source, i)
	if d2 < 1 || d2 > 2 {
		return false
	}
	i -= d2
	if i <= 0 || source[i-1] != sep {
		return false
	}
	i--
	d1 := countASCIIDigitsBack(source, i)
	if d1 < 1 || d1 > 2 {
		return false
	}
	i -= d1
	return i <= 0 || source[i-1] < '0' || source[i-1] > '9'
}

func countASCIIDigits(source string, idx int) int {
	n := 0
	for idx+n < len(source) && source[idx+n] >= '0' && source[idx+n] <= '9' {
		n++
	}
	return n
}

func countASCIIDigitsBack(source string, endIdx int) int {
	n := 0
	for endIdx-n > 0 && source[endIdx-n-1] >= '0' && source[endIdx-n-1] <= '9' {
		n++
	}
	return n
}

func containsOTPKeyword(lowerText string) bool {
	for _, keyword := range otpKeywords {
		if strings.Contains(lowerText, keyword) {
			return true
		}
	}
	return false
}

func adjacentLetterOrNumber(source string, start, end int) bool {
	if start > 0 {
		previous, _ := utf8.DecodeLastRuneInString(source[:start])
		if unicode.IsLetter(previous) || unicode.IsNumber(previous) {
			return true
		}
	}
	if end < len(source) {
		next, _ := utf8.DecodeRuneInString(source[end:])
		if unicode.IsLetter(next) || unicode.IsNumber(next) {
			return true
		}
	}
	return false
}

func nearestOTPKeyword(window string, candidateStart, candidateEnd int) (int, bool) {
	best := 0
	found := false
	for _, keyword := range otpKeywords {
		for offset := 0; offset <= len(window); {
			index := strings.Index(window[offset:], keyword)
			if index < 0 {
				break
			}
			start := offset + index
			end := start + len(keyword)
			distance := 0
			switch {
			case end < candidateStart:
				distance = candidateStart - end
			case start > candidateEnd:
				distance = start - candidateEnd
			}
			if !found || distance < best {
				best, found = distance, true
			}
			offset = start + 1
		}
	}
	return best, found
}

func readableHTMLText(source string) string {
	tokenizer := xhtml.NewTokenizer(strings.NewReader(source))
	var result strings.Builder
	ignoredDepth := 0
	for {
		typeValue := tokenizer.Next()
		switch typeValue {
		case xhtml.ErrorToken:
			return strings.Join(strings.Fields(html.UnescapeString(result.String())), " ")
		case xhtml.StartTagToken:
			name, _ := tokenizer.TagName()
			switch strings.ToLower(string(name)) {
			case "script", "style", "head", "template", "svg", "canvas":
				ignoredDepth++
			}
		case xhtml.EndTagToken:
			name, _ := tokenizer.TagName()
			switch strings.ToLower(string(name)) {
			case "script", "style", "head", "template", "svg", "canvas":
				if ignoredDepth > 0 {
					ignoredDepth--
				}
			}
		case xhtml.TextToken:
			if ignoredDepth == 0 {
				result.WriteByte(' ')
				result.Write(tokenizer.Text())
			}
		}
	}
}

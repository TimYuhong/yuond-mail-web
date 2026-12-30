package viewer

import (
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"
)

// The sync job already ran mail.ExtractOTP. The reader validates the stored
// candidate against rendered content, including the historical no-body fallback.
const traditionalLabel = `(?:(?:驗證|確認|認證|校驗|安全|動態|登入|登錄|臨時)(?:代)?碼|(?:一次性|單次)(?:密碼|代碼)|動態密碼)`
const positive = `验证码|校验码|动态码|安全码|登录代码|登录码|临时代码|确认码|一次性(?:密码|代码)|verification\s*code|verify\s+(?:your|this|email|account)|passcode|one[-\s]?time|security\s*code|login\s*code|sign[-\s]?in\s*code|confirm(?:ation)?\s*code|auth(?:entication)?\s*code|\botp\b|\bpin\b`
const codeLabel = `(?:验证码|校验码|动态码|安全码|登录代码|登录码|verification\s*code|one[-\s]*time\s*(?:code|password|passcode)|passcode|otp|pin|code)`
const month = `(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?`
const day = `\d{1,2}(?:st|nd|rd|th)?`

var (
	traditionalHint = regexp.MustCompile(traditionalLabel + `|確認|驗證|認證|登入|登錄`)
	traditionalCode = regexp.MustCompile(traditionalLabel + `(?:\s*(?:為|是|如下|以繼續))?[\s:：﹕「【]*([0-9０-９]{4,8})|([0-9０-９]{4,8})\s*(?:是|為)\s*(?:您|你)的(?:登入|登錄|電子郵件)?` + traditionalLabel)
	positiveSubject = regexp.MustCompile(`(?i)` + positive + `|\bcode\b|代码`)
	positiveBody    = regexp.MustCompile(`(?i)` + positive + `|输入此.*码|有效期|分钟内有效|请勿泄露|(?:enter|use|type|input)\s+(?:(?:this|the|your)\s*)?(?:temporary\s+|login\s+|sign[-\s]?in\s+|verification\s+)?code|code\s*(?:is|:|：)`)
	negativeSubject = regexp.MustCompile(`(?i)new\s+sign[-\s]?in|welcome\s+to|create\s+your\s+.*\s+profile|settings?\s+have\s+been|已邀请你使用|invoice|receipt|billing|newsletter|password\s+(?:changed|updated)|(?:secure|magic|sign[-\s]?in|login)\s+link\b|新登录|欢迎使用|账单|订阅`)
	yearCode        = regexp.MustCompile(`^(?:19\d{2}|20[0-3]\d)$`)
	yearContext     = regexp.MustCompile(`(?i)(?:验证码|校验码|动态码|登录代码|verification\s*code|one[-\s]*time\s*code|passcode|otp|pin|code)[^\d]{0,20}(\d{4})\b`)
	codeContext     = regexp.MustCompile(`(?i)` + codeLabel + `([^\d]{0,30})(\d{4,8})`)
	postalNumber    = regexp.MustCompile(`(?i)\b(?:PMB|P\.?\s*O\.?\s*Box|ZIP(?:\s+code)?|postal\s+code)(?:\s*[:#-])?\s*\d{4,8}(?:-\d{4})?\b|,\s*(?-i:[A-Z]{2})\s+\d{5}(?:-\d{4})?\b`)
	urlText         = regexp.MustCompile(`(?i)(?:https?://|mailto:|www\.)[^\s<>"'()]+`)
	emailText       = regexp.MustCompile(`[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}`)
	calendarText    = regexp.MustCompile(`(?i)\b(?:19|20)\d{2}[-/.]\d{1,2}[-/.]\d{1,2}(?:[ T]\d{1,2}:\d{2}(?::\d{2})?)?\b|\b(?:` + month + `\s+` + day + `|` + day + `\s+` + month + `),?\s+(?:19|20)\d{2}\b|(?:19|20)\d{2}\s*年|(?:©|&copy;|copyright)\s*(?:\d{4}\s*[-–]\s*)?(?:19|20)\d{2}\b`)
)

func asciiAlnum(c byte) bool {
	return c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9'
}

func hasToken(text, code string) bool {
	for from := 0; from < len(text); {
		i := strings.Index(text[from:], code)
		if i < 0 {
			return false
		}
		i += from
		end := i + len(code)
		if (i == 0 || !asciiAlnum(text[i-1])) && (end == len(text) || !asciiAlnum(text[end])) {
			return true
		}
		from = i + 1
	}
	return false
}

func traditional(text string) string {
	for len(text) > 0 {
		m := traditionalCode.FindStringSubmatchIndex(text)
		if m == nil {
			break
		}
		start, end := m[2], m[3]
		valid := true
		if start < 0 {
			start, end = m[4], m[5]
			prev, _ := utf8.DecodeLastRuneInString(text[:start])
			valid = start == 0 || !asciiAlnum(text[start-1]) && !(prev >= '０' && prev <= '９')
		} else if end < len(text) {
			after, _ := utf8.DecodeRuneInString(text[end:])
			valid = !asciiAlnum(text[end]) && after != '年' && !(after >= '０' && after <= '９')
			if strings.ContainsRune("-./", after) {
				next, _ := utf8.DecodeRuneInString(text[end+1:])
				valid = !unicode.IsDigit(next)
			}
		}
		if valid {
			return strings.Map(func(r rune) rune {
				if r >= '０' && r <= '９' {
					return r - '０' + '0'
				}
				return r
			}, text[start:end])
		}
		text = text[m[1]:]
	}
	return ""
}

func cleanOTP(raw, subject, text, html string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" && !strings.Contains(subject, "碼") && !strings.Contains(text, "碼") && !strings.ContainsAny(html, "碼&") {
		return ""
	}
	if strings.TrimSpace(text) == "" && strings.TrimSpace(html) == "" && !strings.Contains(subject, "碼") {
		return subjectOTP(raw, subject)
	}
	corpus := strings.Join([]string{subject, text, visibleText(html)}, "\n")
	if raw == "" && !strings.Contains(corpus, "碼") {
		return ""
	}
	corpus = strings.ReplaceAll(corpus, "\u00a0", " ")
	if strings.ContainsAny(corpus, ":.") {
		corpus = urlText.ReplaceAllString(corpus, " ")
	}
	if strings.Contains(corpus, "@") {
		corpus = emailText.ReplaceAllString(corpus, " ")
	}
	if strings.Contains(corpus, "19") || strings.Contains(corpus, "20") {
		corpus = calendarText.ReplaceAllString(corpus, " ")
	}
	corpus = postalNumber.ReplaceAllString(corpus, " ")
	if strings.Contains(corpus, "碼") {
		if recovered := traditional(corpus); recovered != "" {
			return recovered
		}
	}
	if raw == "" {
		return ""
	}
	if strings.TrimSpace(text) == "" && strings.TrimSpace(html) == "" {
		return subjectOTP(raw, subject)
	}
	token := hasToken(corpus, raw)
	year := yearCode.MatchString(raw)
	if token && !year && (positiveSubject.MatchString(subject) || positiveBody.MatchString(corpus)) {
		return raw
	}
	// The first labelled number is the recovery candidate. A closer, explicit
	// label for the original number takes precedence, even for a year code.
	first := ""
	for len(corpus) > 0 {
		m := codeContext.FindStringSubmatchIndex(corpus)
		if m == nil {
			break
		}
		end := m[5]
		if end == len(corpus) || !asciiAlnum(corpus[end]) {
			code := corpus[m[4]:end]
			if code == raw && utf8.RuneCountInString(corpus[m[2]:m[3]]) <= 24 {
				return raw
			}
			after, _ := utf8.DecodeRuneInString(corpus[end:])
			if first == "" && after != '_' && !unicode.IsLetter(after) && !unicode.IsDigit(after) {
				first = code
			}
		}
		corpus = corpus[m[1]:]
	}
	if !token || year {
		return first
	}
	return ""
}

func subjectOTP(raw, subject string) string {
	if yearCode.MatchString(raw) {
		for len(subject) > 0 {
			m := yearContext.FindStringSubmatchIndex(subject)
			if m == nil {
				break
			}
			if subject[m[2]:m[3]] == raw {
				return raw
			}
			subject = subject[m[1]:]
		}
		return ""
	}
	if negativeSubject.MatchString(subject) && !positiveSubject.MatchString(subject) {
		return ""
	}
	return raw
}

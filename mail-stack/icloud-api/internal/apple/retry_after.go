package apple

import (
	"net/http"
	"strconv"
	"strings"
	"time"
)

func parseRetryAfter(header http.Header, now time.Time) time.Duration {
	value := strings.TrimSpace(header.Get("Retry-After"))
	if value == "" {
		return 0
	}
	if seconds, err := strconv.ParseUint(value, 10, 63); err == nil && seconds <= uint64((1<<63-1)/int64(time.Second)) {
		return time.Duration(seconds) * time.Second
	}
	date, err := http.ParseTime(value)
	if err != nil {
		return 0
	}
	if serverDate, e := http.ParseTime(header.Get("Date")); e == nil {
		now = serverDate
	}
	delay := date.Sub(now)
	if delay < 0 {
		return 0
	}
	return delay
}

// MaxRetryAfter retains the longest explicit upstream wait in joined errors.
func MaxRetryAfter(err error) time.Duration {
	if err == nil {
		return 0
	}
	var result time.Duration
	if e, ok := err.(*Error); ok && IsRateLimited(e) {
		result = e.RetryAfter
	}
	switch e := err.(type) {
	case interface{ Unwrap() []error }:
		for _, child := range e.Unwrap() {
			if wait := MaxRetryAfter(child); wait > result {
				result = wait
			}
		}
	case interface{ Unwrap() error }:
		if wait := MaxRetryAfter(e.Unwrap()); wait > result {
			result = wait
		}
	}
	return result
}

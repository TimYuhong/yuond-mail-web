package apple

import (
	"errors"
	"net/http"
	"testing"
	"time"
)

func TestRetryAfterSecondsDateAndJoinedErrors(t *testing.T) {
	now := time.Date(2026, 9, 13, 0, 0, 0, 0, time.UTC)
	for _, tc := range []struct {
		value string
		want  time.Duration
	}{{"600", 10 * time.Minute}, {"", 0}, {"bad", 0}, {"-1", 0}, {now.Add(20 * time.Minute).Format(http.TimeFormat), 20 * time.Minute}} {
		if got := parseRetryAfter(http.Header{"Retry-After": {tc.value}, "Date": {now.Format(http.TimeFormat)}}, now.Add(time.Hour)); got != tc.want {
			t.Fatalf("%q got=%v want=%v", tc.value, got, tc.want)
		}
	}
	err := errors.Join(&Error{StatusCode: 429, RetryAfter: 15 * time.Minute}, &Error{StatusCode: 200, ServiceCode: "-41015", RetryAfter: 90 * time.Minute})
	if got := MaxRetryAfter(err); got != 90*time.Minute {
		t.Fatal("lost longest upstream wait")
	}
	e := responseError("reserve", ErrService, responseData{status: 429, header: http.Header{"Retry-After": {"1200"}}})
	if got := MaxRetryAfter(e); got != 20*time.Minute {
		t.Fatal("response header not propagated")
	}
}

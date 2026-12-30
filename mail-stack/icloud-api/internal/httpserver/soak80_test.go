package httpserver

import (
	"math"
	"testing"
	"time"
)

// A fixed-size histogram keeps the same memory cost for a smoke test or a
// multi-day run. Durations are rounded up to the next millisecond.
type soak80 struct {
	buckets [15002]uint64
	n       uint64
	maxMS   float64
}

func (h *soak80) add(x float64) {
	h.buckets[min(len(h.buckets)-1, int(math.Ceil(x)))]++
	h.n++
	h.maxMS = max(h.maxMS, x)
}
func (h *soak80) quantile(p uint64) int {
	target := (h.n*p + 99) / 100
	var sum uint64
	for i, n := range h.buckets {
		sum += n
		if sum >= target {
			return i
		}
	}
	panic("invalid histogram")
}

// Reserve one login for the revoked-session negative control.
func loginBudget80(d, interval, window time.Duration, sessions int) int {
	return 1 + sessions*int(1+(min(d, window)-1)/interval)
}

func TestSoak80LoginBudget(t *testing.T) {
	if loginBudget80(3*time.Minute, time.Minute, 10*time.Minute, 4) != 13 ||
		loginBudget80(72*time.Hour, 25*time.Minute, 10*time.Minute, 4) != 5 ||
		loginBudget80(210*time.Second, 80*time.Second, 10*time.Minute, 2) != 7 {
		t.Fatal("unexpected login count")
	}
}

func TestSoak80Quantiles(t *testing.T) {
	var h soak80
	for i := 0; i < 100; i++ {
		h.add(float64(i) + 0.3)
	}
	if h.quantile(50) != 50 || h.quantile(95) != 95 || h.quantile(99) != 99 {
		t.Fatal("bad rank")
	}
	h.add(16500)
	if h.quantile(100) != 15001 || h.maxMS != 16500 {
		t.Fatal("overflow hidden")
	}
}

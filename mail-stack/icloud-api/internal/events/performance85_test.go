package events

import (
	"fmt"
	"sync"
	"testing"
	"testing/synctest"
	"time"
)

// A quiet service can touch many route names, each with only one sample.
// Keep metric name construction outside the measured work.
func sparseSeries85(b *testing.B, snapshot bool) {
	names := make([]string, 24)
	for j := range names {
		names[j] = fmt.Sprintf("server.route_%d", j)
	}
	sample := func() *Performance {
		p := NewPerformance(true)
		for j, k := range names {
			p.Record(k, float64(j+1))
		}
		return p
	}
	p := sample()
	b.ReportAllocs()
	for b.Loop() {
		if snapshot {
			p.Snapshot(300)
		} else {
			sample()
		}
	}
}

func BenchmarkSparseRecord85(b *testing.B)   { sparseSeries85(b, false) }
func BenchmarkSparseSnapshot85(b *testing.B) { sparseSeries85(b, true) }

func TestSparseWindows85(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		const key = "server.event_wait_ms"
		p := NewPerformance(true)
		allocated := func(want int) {
			t.Helper()
			n := 0
			for _, r := range p.series[key] {
				for _, b := range r.slots {
					if b != nil {
						n++
					}
				}
			}
			if n != want {
				t.Fatalf("reservoirs %d, expected %d", n, want)
			}
		}
		metrics := func(window int) latency {
			return p.Snapshot(window)["metrics"].(map[string]latency)[key]
		}

		p.Record(key, 7)
		p.Record(key, 1)
		allocated(3)
		for _, w := range []int{300, 3600, 86400} {
			if got := metrics(w); got != (latency{2, 1, 7, 7}) {
				t.Fatal(w, got)
			}
		}
		for _, r := range p.series[key] {
			for _, b := range r.slots {
				if b != nil && b.Values[0] != 7 {
					t.Fatal("trend sort changed live reservoir")
				}
			}
		}
		time.Sleep(300 * time.Second)
		if metrics(300).Count != 2 {
			t.Fatal("exact window boundary")
		}
		time.Sleep(time.Nanosecond)
		if metrics(300).Count != 0 || metrics(3600).Count != 2 {
			t.Fatal("early expiration")
		}
		allocated(2)
		time.Sleep(24 * time.Hour)
		for _, w := range []int{300, 3600, 86400} {
			if metrics(w).Count != 0 {
				t.Fatal("stale count", w)
			}
		}
		allocated(0)
		p.Record(key, 42)
		time.Sleep(62 * 5 * time.Second)
		p.Record(key, 6)
		if got := metrics(300); got != (latency{1, 6, 6, 6}) {
			t.Fatal("wrapped stale sample", got)
		}
		if metrics(3600).Count != 2 {
			t.Fatal("wrong longer-window count")
		}
	})
}

func TestPerformanceSnapshotsDuringWrites85(t *testing.T) {
	const key = "server.event_wait_ms"
	p := NewPerformance(true)
	var wg sync.WaitGroup
	for range 4 {
		wg.Go(func() {
			for n := range 1000 {
				p.Record(key, float64(n))
			}
		})
	}
	for range 50 {
		p.Snapshot(300)
	}
	wg.Wait()
	for _, w := range []int{300, 3600, 86400} {
		if n := p.Snapshot(w)["metrics"].(map[string]latency)[key].Count; n != 4000 {
			t.Fatal("dropped records", w, n)
		}
	}
}

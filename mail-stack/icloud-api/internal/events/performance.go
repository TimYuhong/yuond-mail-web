package events

import (
	"bytes"
	"encoding/json"
	"errors"
	"math"
	"math/rand/v2"
	"regexp"
	"sort"
	"sync"
	"time"
)

const MaxBody = 4096

var clientNames = map[string]bool{
	"list_ms": true, "detail_ms": true, "cached_ms": true,
	"sse_transit_ms": true, "sse_render_ms": true, "sse_clock_rtt_ms": true,
	"island_fetch_ms": true, "island_render_ms": true, "island_ready_ms": true, "mail_to_island_ms": true,
}
var trendNames = map[string]bool{
	"server.archive_lag_ms": true, "server.event_wait_ms": true, "server.event_dispatch_ms": true,
	"client.island_ready_ms": true, "client.mail_to_island_ms": true,
}
var metricPattern = regexp.MustCompile("^[a-z][a-z0-9_.:-]{0,63}$")
var spans = map[int]int{300: 5, 3600: 60, 86400: 1800}

func ValidWindow(n int) bool { return spans[n] != 0 }

type bucket struct {
	ID     int64
	Last   time.Time
	Count  int
	Values [64]float64
}
type ring struct {
	step  int
	slots []*bucket
}
type series [3]ring
type latency struct {
	Count int     `json:"count"`
	P50   float64 `json:"p50"`
	P95   float64 `json:"p95"`
	P99   float64 `json:"p99"`
}
type diagnostic struct {
	At      int64   `json:"at_ms"`
	Stage   string  `json:"stage"`
	MS      float64 `json:"ms"`
	Channel string  `json:"channel"`
}

// Per-window reservoirs bound both sample storage and percentile cost under load.
type Performance struct {
	mu                                  sync.Mutex
	start                               time.Time
	series                              map[string]series
	enabled                             bool
	slow, normal                        []diagnostic
	processed, failed, retried, sampled int64
}

func NewPerformance(enabled bool) *Performance {
	return &Performance{start: time.Now(), series: make(map[string]series), enabled: enabled}
}
func (p *Performance) Uptime() float64 { return time.Since(p.start).Seconds() }
func millis(v float64) float64         { return math.Round(v*100) / 100 }

func (p *Performance) Record(name string, value float64) {
	if p == nil || value < 0 || math.IsNaN(value) || value > 30*24*3600000 || !metricPattern.MatchString(name) {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	now := time.Now()
	s, ok := p.series[name]
	if !ok {
		if len(p.series) >= 64 {
			return
		}
		for i, n := range []int{300, 3600, 86400} {
			step := spans[n]
			s[i] = ring{step, make([]*bucket, n/step+2)}
		}
		p.series[name] = s
	}
	for _, r := range s {
		id := now.Unix() / int64(r.step)
		// Keep a small ring of references. A quiet route normally needs only
		// one reservoir per window, not all 174 at the first observation.
		pos := id % int64(len(r.slots))
		b := r.slots[pos]
		if b == nil {
			b = &bucket{}
			r.slots[pos] = b
		}
		if b.ID != id {
			b.ID = id
			b.Count = 0
		}
		b.Last = now
		b.Count++
		j := b.Count - 1
		if j >= len(b.Values) {
			j = rand.IntN(b.Count)
		}
		if j < len(b.Values) {
			b.Values[j] = value
		}
	}
}

func (p *Performance) Delivery(name string, v float64, channel string) {
	if p == nil || !p.enabled || v < 0 || math.IsNaN(v) || v > 30*24*3600000 {
		return
	}
	switch channel {
	case "custom", "icloud", "relay":
	default:
		channel = "unknown"
	}
	switch name {
	case "server.archive_lag_ms":
		p.Record("server.archive_"+channel+"_ms", v)
	case "server.idle_wait_ms", "server.sync_request_ms", "server.event_wait_ms", "server.event_dispatch_ms", "server.mail_to_dispatch_ms":
	default:
		return
	}
	p.Record(name, v)
	slow := v >= 1000
	if !slow && rand.IntN(20) != 0 {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	p.sampled++
	diag := diagnostic{time.Now().UnixMilli(), name, millis(v), channel}
	if slow {
		p.slow = append(p.slow, diag)
	} else {
		p.normal = append(p.normal, diag)
	}
	if len(p.slow)+len(p.normal) > 200 {
		if len(p.normal) > 0 {
			p.normal = p.normal[1:]
		} else {
			p.slow = p.slow[1:]
		}
	}
}
func (p *Performance) Count(processed, failed, retried int) {
	if p == nil || !p.enabled {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	p.processed += int64(processed)
	p.failed += int64(failed)
	p.retried += int64(retried)
}

type report struct {
	Name string   `json:"name"`
	MS   *float64 `json:"ms"`
}

// Validate the entire batch before accepting any sample. Reject unknown names
// instead of ever turning a client-provided URL or message into a metric key.
func (p *Performance) Ingest(data []byte) error {
	if len(data) == 0 {
		return errors.New("invalid metric payload")
	}
	var obj map[string]json.RawMessage
	if !json.Valid(data) {
		return errors.New("invalid json payload")
	}
	if json.Unmarshal(data, &obj) != nil || obj == nil {
		return errors.New("metric payload must be an object")
	}
	invalid := errors.New("invalid metric name or value")
	var rows []report
	if raw, ok := obj["samples"]; ok {
		if obj["ms"] != nil || obj["name"] != nil {
			return errors.New("invalid metric payload")
		}
		if json.Unmarshal(raw, &rows) != nil || len(rows) < 1 || len(rows) > 16 {
			return invalid
		}
	} else {
		var sample report
		if json.Unmarshal(data, &sample) != nil || obj["ms"] == nil || obj["name"] == nil {
			return invalid
		}
		rows = []report{sample}
	}
	for _, v := range rows {
		if !clientNames[v.Name] || v.MS == nil || *v.MS < 0 || *v.MS > 600000 {
			return invalid
		}
	}
	for _, v := range rows {
		if p.enabled || !bytes.Contains([]byte(v.Name), []byte("island")) {
			p.Record("client."+v.Name, *v.MS)
		}
	}
	return nil
}

type weighted struct{ value, weight float64 }

func summarize(slots []bucket, start int64, n int, trend bool) (latency, []any) {
	var vals []weighted
	var points []any
	count := 0
	for i := range slots {
		b := &slots[i]
		size := min(b.Count, len(b.Values))
		if size == 0 {
			continue
		}
		count += b.Count
		w := float64(b.Count) / float64(size)
		for _, v := range b.Values[:size] {
			vals = append(vals, weighted{v, w})
		}
		if pos := b.ID - start; trend && pos >= 0 && pos < int64(n) {
			if points == nil {
				points = make([]any, n)
			}
			sort.Float64s(b.Values[:size])
			points[pos] = map[string]any{"count": b.Count, "p50": millis(b.Values[(size-1)/2]), "p95": millis(b.Values[(95*size-1)/100])}
		}
	}
	sort.Slice(vals, func(i, j int) bool { return vals[i].value < vals[j].value })
	quant := func(percent float64) float64 {
		if count == 0 {
			return 0
		}
		target := float64(count) * percent / 100
		cumulative := 0.0
		for _, v := range vals {
			cumulative += v.weight
			if cumulative+1e-10 >= target {
				return millis(v.value)
			}
		}
		return millis(vals[len(vals)-1].value)
	}
	return latency{count, quant(50), quant(95), quant(99)}, points
}

func (p *Performance) Snapshot(window int) map[string]any {
	step := spans[window]
	if step == 0 {
		return nil
	}
	p.mu.Lock()
	now := time.Now()
	cutoff := now.Add(-time.Duration(window) * time.Second)
	active := make(map[string][]bucket)
	for name, s := range p.series {
		for _, r := range s {
			if r.step != step {
				continue
			}
			for idx, b := range r.slots {
				if b == nil {
					continue
				}
				if b.Last.Before(cutoff) {
					r.slots[idx] = nil
					continue
				}
				// Summaries sort values after unlocking. Keep this copy deep.
				active[name] = append(active[name], *b)
			}
		}
	}
	recent := func(items []diagnostic) []diagnostic {
		result := make([]diagnostic, 0, len(items))
		for i := len(items) - 1; i >= 0; i-- {
			if items[i].At >= cutoff.UnixMilli() {
				result = append(result, items[i])
			}
		}
		return result
	}
	delivery := map[string]any{"enabled": p.enabled, "processed": p.processed, "failed": p.failed, "retried": p.retried, "sampled": p.sampled, "slow": recent(p.slow), "samples": recent(p.normal)}
	p.mu.Unlock()
	end := now.Unix()/int64(step) + 1
	n := window / step
	metrics := map[string]latency{}
	trends := map[string][]any{}
	for name, slots := range active {
		summary, pts := summarize(slots, end-int64(n), n, p.enabled && trendNames[name])
		if summary.Count > 0 {
			metrics[name] = summary
		}
		if pts != nil {
			trends[name] = pts
		}
	}
	out := map[string]any{"window": window, "metrics": metrics, "delivery": delivery}
	if len(trends) > 0 {
		out["trend"] = map[string]any{"series": trends, "step_s": step, "end_ms": end * int64(step) * 1000}
	}
	return out
}

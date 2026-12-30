package httpserver

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"maps"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"icloud-api/internal/viewer"
)

type viewer79Pair struct{ Alias, Message int }

func viewer79Flags(t *testing.T, l *lab79) map[viewer79Pair]bool {
	t.Helper()
	rows, e := l.state.Query("SELECT alias_id,message_id FROM read_messages")
	labMust79(t, e)
	defer rows.Close()
	result := map[viewer79Pair]bool{}
	for rows.Next() {
		var p viewer79Pair
		labMust79(t, rows.Scan(&p.Alias, &p.Message))
		result[p] = true
	}
	labMust79(t, rows.Err())
	return result
}

func viewer79Size(t *testing.T) int {
	t.Helper()
	size := perf79Int(t, "YUOND_ARCHIVES", 60000, 60000, 240000)
	if size != 60000 && size != 240000 {
		t.Fatal("YUOND_ARCHIVES must be 60000 or 240000")
	}
	return size
}

// The digests pin complete responses from the original independent reader.
// Keep the delivery clock relative to the test's anchor so the five-minute
// window remains live. Message dates and cursor nanoseconds are deterministic.
func viewer79Digest(t *testing.T, h http.Header, raw []byte, at time.Time) string {
	t.Helper()
	var v any
	if strings.HasPrefix(h.Get("Content-Type"), "text/html") {
		v = string(raw)
	} else {
		dec := json.NewDecoder(bytes.NewReader(raw))
		dec.UseNumber()
		labMust79(t, dec.Decode(&v))
		if obj, ok := v.(map[string]any); ok && obj["server_ms"] != nil {
			now, err := obj["server_ms"].(json.Number).Int64()
			labMust79(t, err)
			if d := time.Since(time.UnixMilli(now)); d < -15*time.Second || d > 15*time.Second {
				t.Fatal("bad recent-arrivals clock")
			}
			obj["server_ms"] = 0
			for _, item := range obj["items"].([]any) {
				row := item.(map[string]any)
				ns, e := row["archived_ms"].(json.Number).Int64()
				labMust79(t, e)
				row["archived_ms"] = ns - at.UnixMilli()
			}
		}
	}
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	labMust79(t, enc.Encode(v))
	return fmt.Sprintf("%x", sha256.Sum256(bytes.TrimSuffix(b.Bytes(), []byte("\n"))))
}

func TestViewer79Routes(t *testing.T) {
	size := viewer79Size(t)
	l := newLab79(t, size)
	at := viewer79Fixtures(t, l, size, 0)
	viewer79SQL(t, l.db, `UPDATE archived_messages SET internal_date=internal_date-$1::bigint+1800000000000000000`, at.UnixNano())
	var baseline struct {
		Headers map[string]string
		Cases   []struct {
			Mode, Path, SHA, Large, LargePath string
			Status                            int
		}
	}
	viewer79JSON(t, "routes", &baseline)
	if len(baseline.Cases) != 36 || len(baseline.Headers) != 5 {
		t.Fatal("incomplete route fixture")
	}
	base := l.base
	if os.Getenv("YUOND_NGINX") == "true" {
		base = l.edge(t)
	}
	anon := &http.Client{Timeout: l.client.Timeout, Transport: l.client.Transport}
	tmp := *l
	tmp.client, tmp.csrf = l.login(t)
	old := tmp.replay(t)
	tmp.request(t, "POST", l.api+"/auth/logout", nil, 204)

	verify := func(expected map[viewer79Pair]bool) {
		t.Helper()
		if !maps.Equal(viewer79Flags(t, l), expected) {
			t.Fatal("unexpected delivery state")
		}
	}
	initial := viewer79Flags(t, l)
	if len(initial) != 152 {
		t.Fatalf("got %d initial flags", len(initial))
	}
	stale, e := http.NewRequest("POST", base+l.mail+"/messages/59999/read?address=box233@example.test", nil)
	labMust79(t, e)
	stale.Header.Set("X-Yuond-Delivery-Alias", "239")
	stale.Header.Set("X-CSRF-Token", l.csrf)
	stale.Header.Set("Origin", base)
	response, e := l.client.Do(stale)
	labMust79(t, e)
	response.Body.Close()
	if response.StatusCode != 409 {
		t.Fatalf("stale delivery: %d", response.StatusCode)
	}
	verify(initial)

	summary := func() map[string]viewer.MailCount {
		var data viewer.UnreadResult
		raw, _ := viewer79Read(t, l.client, base+l.mail+"/unread?", 200)
		labMust79(t, json.Unmarshal(raw, &data))
		return data.Summary
	}
	var mime map[string]string
	viewer79JSON(t, "mime", &mime)
	calls := 0
	for _, item := range baseline.Cases {
		path, want := item.Path, item.SHA
		if size == 240000 {
			if item.LargePath != "" {
				path = item.LargePath
			}
			if item.Large != "" {
				want = item.Large
			}
		}
		read := func(c *http.Client) {
			t.Helper()
			raw, h := viewer79Read(t, c, base+l.mail+path, item.Status)
			if strings.HasPrefix(h.Get("Content-Type"), "text/html") {
				for name, value := range baseline.Headers {
					if h.Get(name) != value {
						t.Fatalf("%s header changed", name)
					}
				}
			}
			if got := viewer79Digest(t, h, raw, at); got != want {
				t.Fatalf("%s %s: digest=%s, want %s", item.Mode, path, got, want)
			}
			calls++
		}
		switch item.Mode {
		case "denied":
			read(anon)
			read(old.client)
		case "swap", "restore":
			source := "plain.eml"
			if item.Mode == "restore" {
				source = "alt.eml"
			}
			labMust79(t, os.WriteFile(filepath.Join(l.archive, "alt.eml"), []byte(mime[source]), 0600))
			read(l.client)
		case "open":
			opened := maps.Clone(initial)
			opened[viewer79Pair{239, 59999}] = true
			counts := summary()
			updated := maps.Clone(counts)
			const target = "box239@example.test"
			item := counts[target]
			if item.Unread < 1 {
				t.Fatal("expected an unread delivery")
			}
			item.Unread--
			updated[target] = item
			read(l.client)
			verify(opened)
			if !maps.Equal(summary(), updated) {
				t.Fatal("incorrect read delta")
			}
			read(l.client)
			verify(opened)
			if !maps.Equal(summary(), updated) {
				t.Fatal("duplicate open changed counts")
			}
			l.request(t, "POST", l.mail+"/messages/59999/unread?address=box239@example.test", nil, 204)
			if !maps.Equal(summary(), counts) {
				t.Fatal("unread failed to restore count")
			}
		case "get":
			read(l.client)
		default:
			t.Fatal("unknown fixture mode")
		}
		verify(initial)
	}
	if calls != 46 {
		t.Fatalf("route samples: %d", calls)
	}
	t.Logf("%d full-response checks, %d deliveries, 152 markers restored", calls, size+1)
}

// Independent calendar model. Count each archive once, including the message
// shared by two aliases. Recompute every bucket following a committed change.
func TestViewer79ChangingTrend(t *testing.T) {
	size := viewer79Size(t)
	l := newLab79(t, size)
	at := viewer79Fixtures(t, l, size, 0)
	base := l.base
	if os.Getenv("YUOND_NGINX") == "true" {
		base = l.edge(t)
	}
	before := l.checks.Load()
	var samples []float64
	zone := time.FixedZone("UTC+8", 8*3600)
	for i := 0; i <= 40; i++ {
		moved := i%2 == 1
		if i > 0 {
			stamp := at.Add(-time.Minute).UnixNano()
			if moved {
				stamp = 1
			}
			viewer79SQL(t, l.db, "UPDATE archived_messages SET internal_date=$1 WHERE id=59998", stamp)
		}
		start := time.Now()
		raw, _ := viewer79Read(t, l.client, base+l.mail+"/arrival-trend?", 200)
		if i > 0 {
			samples = append(samples, float64(time.Since(start))/1e6)
		}
		var got viewer.TrendResult
		labMust79(t, json.Unmarshal(raw, &got))
		wall := time.Unix(got.AsOf, 0).In(zone)
		if d := time.Since(wall); d < -15*time.Second || d > 15*time.Second {
			t.Fatal("bad trend clock")
		}
		want := viewer.TrendResult{AsOf: got.AsOf}
		day := time.Date(wall.Year(), wall.Month(), wall.Day(), 0, 0, 0, 0, zone).AddDate(0, 0, -6)
		hour := wall.Truncate(time.Hour).Add(-23 * time.Hour)
		gap := time.Duration(600000000000000 / size)
		for id := 1; id <= size; id++ {
			pos := 60000 - id
			if id > 60000 {
				pos = id - 1
			}
			when := at.Add(-time.Duration(pos) * gap)
			if id == 59998 && i > 0 {
				if moved {
					continue
				}
				when = at.Add(-time.Minute)
			}
			if !when.Before(day) {
				want.Daily[when.Sub(day)/(24*time.Hour)]++
			}
			if !when.Before(hour) {
				want.Hourly[when.Sub(hour)/time.Hour]++
			}
		}
		if got != want {
			t.Fatalf("daily/hourly mismatch at transition %d: got %+v want %+v", i, got, want)
		}
	}
	if l.checks.Load()-before != 41 {
		t.Fatal("trend bypassed authorization")
	}
	t.Logf("40 committed changes, p50/95/99_ms=%v", perf79Percentiles(samples))
}

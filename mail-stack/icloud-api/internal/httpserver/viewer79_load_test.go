package httpserver

import (
	"bytes"
	"encoding/json"
	"fmt"
	"maps"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"

	"icloud-api/internal/viewer"
)

// Match the Node driver's JSON.stringify after clearing the wall clock.
// No other response fields are ignored.
func viewer79Normalize(t *testing.T, raw []byte, field string) []byte {
	t.Helper()
	var val any
	switch field {
	case "as_of":
		var trend viewer.TrendResult
		labMust79(t, json.Unmarshal(raw, &trend))
		trend.AsOf = 0
		val = trend
	case "server_ms":
		var recent viewer.RecentResult
		labMust79(t, json.Unmarshal(raw, &recent))
		recent.ServerMS = 0
		val = recent
	default:
		return raw
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	labMust79(t, enc.Encode(val))
	return bytes.TrimSuffix(buf.Bytes(), []byte("\n"))
}

func TestViewer79Waves(t *testing.T) {
	if os.Getenv("YUOND_VIEWER_LOAD") != "true" {
		t.Skip("set YUOND_VIEWER_LOAD=true for timed reader load")
	}
	width := perf79Int(t, "YUOND_WIDTH", 32, 1, 128)
	bursts := perf79Int(t, "YUOND_BURSTS", 8, 1, 1000)
	sessions := perf79Int(t, "YUOND_SESSIONS", 4, 1, 8)
	size := viewer79Size(t)
	l := newLab79(t, size)
	count := width * (bursts + 1)
	multipart := os.Getenv("YUOND_MULTIPART") == "true"
	mimeCount := 0
	if multipart {
		mimeCount = min(9990, count+240)
	}
	type backend struct {
		lab        *lab79
		base, name string
		clients    []*http.Client
	}
	separate := os.Getenv("YUOND_OWNERS") == "true"
	nginx := os.Getenv("YUOND_NGINX") == "true"
	owners := []*lab79{l}
	if separate {
		owners = append(owners, newLab79(t, size))
	}
	var backends []backend
	at := time.Now().Truncate(time.Second)
	for i, lab := range owners {
		viewer79FixturesAt(t, lab, size, mimeCount, at)
		b := backend{lab: lab, base: lab.base, name: "direct", clients: []*http.Client{lab.client}}
		for len(b.clients) < sessions {
			c, _ := lab.login(t)
			b.clients = append(b.clients, c)
		}
		if !nginx || !separate {
			backends = append(backends, b)
		}
		if nginx {
			b.base, b.name = lab.edge(t), "nginx"
			backends = append(backends, b)
		}
		if separate {
			backends[i].name += fmt.Sprint("/owner-", i+1)
		}
	}
	order := []int{0, 0}
	if len(backends) == 2 {
		order = []int{0, 1, 1, 0}
	}
	detail := "/messages/59999?address=box239@example.test"
	endpoints := map[string]string{
		"list":    "/messages?limit=20&address=box239@example.test",
		"preview": detail + "&preview=1",
		"text":    "/messages/59998?address=box238@example.test&preview=yes",
		"detail":  detail,
		"html":    "/messages/59999/html?address=box239@example.test",
		"unread":  "/unread?",
		"trend":   "/arrival-trend?",
		"recent":  "/recent-arrivals?",
	}
	clock := map[string]string{"trend": "as_of", "recent": "server_ms"}
	groups := strings.Fields(strings.ReplaceAll(os.Getenv("YUOND_GROUPS"), ",", " "))
	if len(groups) == 0 {
		groups = []string{"mixed", "first-detail", "first-html"}
	}
	// Read the one shared message before collecting the list and unread samples.
	for _, lab := range owners {
		viewer79Read(t, lab.client, lab.base+lab.mail+detail, 200)
	}
	for _, group := range groups {
		before := viewer79Flags(t, l)
		after := maps.Clone(before)
		fresh := group == "first-detail" || group == "first-html"
		var paths, volatile, undo []string
		if fresh {
			suffix := ""
			if group == "first-html" {
				suffix = "/html"
			}
			for mid := 59990; mid > 50000 && len(paths) < count; mid-- {
				aid := 1 + (mid-1)%240
				pair := viewer79Pair{aid, mid}
				if before[pair] {
					continue
				}
				after[pair] = true
				path := l.mail + fmt.Sprintf("/messages/%d", mid)
				query := fmt.Sprintf("?address=box%d@example.test", aid)
				paths = append(paths, path+suffix+query)
				undo = append(undo, path+"/unread"+query)
			}
			if len(paths) != count {
				t.Fatal("insufficient distinct unseen messages")
			}
		} else {
			names := []string{group}
			if group == "mixed" {
				names = []string{"list", "preview", "text", "detail", "html", "unread", "trend", "recent"}
			}
			for _, name := range names {
				if endpoints[name] == "" {
					t.Fatalf("invalid reader group %q", name)
				}
				paths = append(paths, l.mail+endpoints[name])
				volatile = append(volatile, clock[name])
			}
		}
		checkAndReset := func(active *lab79) {
			t.Helper()
			for _, lab := range owners {
				want := before
				if lab == active {
					want = after
				}
				if !maps.Equal(want, viewer79Flags(t, lab)) {
					t.Fatalf("unexpected read pairs after %s", group)
				}
			}
			for _, path := range undo {
				active.request(t, "POST", path, nil, 204)
			}
			if !maps.Equal(before, viewer79Flags(t, active)) {
				t.Fatalf("unread did not restore %s", group)
			}
		}
		expected := make([][]byte, len(paths))
		for i, path := range paths {
			raw, _ := viewer79Read(t, l.client, l.base+path, 200)
			if !fresh {
				raw = viewer79Normalize(t, raw, volatile[i])
			}
			if fresh && multipart {
				if !bytes.Contains(raw, []byte("582174")) {
					t.Fatal("missing multipart code")
				}
				if group == "first-detail" {
					var m struct {
						HTML  bool              `json:"has_html"`
						Files []json.RawMessage `json:"attachments"`
					}
					labMust79(t, json.Unmarshal(raw, &m))
					if !m.HTML || len(m.Files) == 0 {
						t.Fatal("missing HTML or attachment")
					}
				}
			}
			expected[i] = raw
		}
		checkAndReset(l)
		totals := make([]perf79Run, len(backends))
		for _, side := range order {
			b := backends[side]
			run := perf79Waves(t, b.lab, b.base, b.clients, paths, expected, volatile, fresh, width, bursts)
			checkAndReset(b.lab)
			totals[side].Times = append(totals[side].Times, run.Times...)
			totals[side].ElapsedMS += run.ElapsedMS
		}
		for side := range totals {
			totals[side].log(t, group+"/"+backends[side].name)
		}
	}
}

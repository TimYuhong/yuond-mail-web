package main

import (
	"bufio"
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
)

// TestBrowserDelivery84 serves both production bundles on a temporary Nginx.
// All accounts, credentials, volumes and loopback listeners belong to this test.
func TestBrowserDelivery84(t *testing.T) {
	if os.Getenv("YUOND_BROWSER_84") != "true" {
		t.Skip("opt in with YUOND_BROWSER_84=true after building both UIs")
	}
	runCutover(t, browserDelivery)
}

func TestBrowserLatency702(t *testing.T) {
	if os.Getenv("YUOND_BROWSER_84") != "true" {
		t.Skip("build both UIs and opt in")
	}
	t.Setenv("YUOND_LATENCY_702", "true")
	runCutover(t, browserDelivery)
}

func TestPublicDelivery85(t *testing.T) {
	if os.Getenv("YUOND_BROWSER_84") != "true" {
		t.Skip("opt in with YUOND_BROWSER_84=true after building both UIs")
	}
	runCutover(t, publicDelivery)
}

func (m *maddy79) browser84(t *testing.T, root, console, links, api, password string, public bool, db *sql.DB, call func(string, string, int) []byte) {
	m.createMailbox(t, api, call)
	// Do not send before initial discovery pins the mailbox UID. During
	// measurement only the service's own IDLE/polling paths can fetch mail.
	performance := func() map[string]float64 {
		var metrics struct{ Resources map[string]float64 }
		must79(t, json.Unmarshal(call(api+"/mail-box/performance", "", 200), &metrics))
		return metrics.Resources
	}
	for deadline := time.Now().Add(30 * time.Second); ; time.Sleep(200 * time.Millisecond) {
		var ready bool
		must79(t, db.QueryRow("SELECT EXISTS(SELECT 1 FROM imap_sync_states WHERE account_id=1)").Scan(&ready))
		if ready && performance()["idle_connected_mailboxes"] == 1 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("no active IDLE session and UID state")
		}
	}
	before := performance()["idle_sync_calls"]
	ctx, cancel := context.WithTimeout(t.Context(), 150*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "node", root+"/tests/console-delivery84.mjs")
	cmd.Dir = root
	cmd.Env = []string{"HOME=" + os.Getenv("HOME"), "TMPDIR=" + os.Getenv("TMPDIR"), "PATH=" + os.Getenv("PATH")}
	for _, k := range []string{"NODE_PATH", "CHROMIUM", "DISPLAY", "XAUTHORITY", "YUOND_HEADFUL", "YUOND_LATENCY_702"} {
		if v := os.Getenv(k); v != "" {
			cmd.Env = append(cmd.Env, k+"="+v)
		}
	}
	// The browser has no DB access. Only fixed local delivery and vault commands are
	// accepted over its private pipe. Neither the password nor the random
	// admin prefix is passed on the command line or written to the log.
	input, err := cmd.StdinPipe()
	must79(t, err)
	output, err := cmd.StdoutPipe()
	must79(t, err)
	cmd.Stderr = os.Stderr
	must79(t, cmd.Start())
	defer func() {
		input.Close()
		if cmd.ProcessState == nil {
			cancel()
			cmd.Wait()
		}
	}()
	send := json.NewEncoder(input)
	maxMail, vaultAfter := 10, []int{9, 10}
	latency := os.Getenv("YUOND_LATENCY_702") == "true" && !public
	if latency {
		maxMail, vaultAfter = 12, nil
	}
	if public {
		var paths struct {
			Short string `json:"short_view_path"`
			Token string `json:"view_path"`
		}
		must79(t, json.Unmarshal(call(api+"/mail-box/view-link?address="+address79, "", 200), &paths))
		// Never pass an admin cookie or password to the guest test.
		must79(t, send.Encode(map[string]string{"guest": "http://" + links, "short": paths.Short, "token": paths.Token}))
		maxMail, vaultAfter = 4, []int{4}
	} else {
		must79(t, send.Encode(map[string]string{"base": "http://" + console + strings.TrimSuffix(api, "api/v1"), "password": password}))
	}
	n, vaultWrites := 0, 0
	done := false
	scanner := bufio.NewScanner(output)
	for scanner.Scan() {
		line := scanner.Text()
		if done {
			t.Fatal("unexpected output after browser checks")
		}
		switch line {
		case "vault":
			if vaultWrites >= len(vaultAfter) || n != vaultAfter[vaultWrites] {
				t.Fatal("unexpected vault change")
			}
			call(api+"/mail-box/vault", `{"alias_id":1,"note":"browser"}`, 200)
			vaultWrites++
			must79(t, send.Encode(map[string]bool{"vault": true}))
		case "send":
			if n >= maxMail || !latency && !public && n == 9 && vaultWrites != 1 {
				t.Fatal("unexpected delivery")
			}
			n++
			start := time.Now()
			m.deliver(t, fmt.Sprintf("Delivery %02d", n), fmt.Sprintf("%06d", 846000+n))
			smtp := time.Since(start)
			if public {
				// Let each real delivery commit before releasing a blocked
				// subscription. No manual sync or injected SSE events.
				for deadline := time.Now().Add(12 * time.Second); ; time.Sleep(40 * time.Millisecond) {
					var count int
					must79(t, db.QueryRow("SELECT count(*) FROM mail_events WHERE kind='insert' AND processed").Scan(&count))
					if count == n {
						break
					}
					if time.Now().After(deadline) {
						t.Fatal("public delivery was not consumed")
					}
				}
			}
			must79(t, send.Encode(map[string]int64{"n": int64(n), "sentUS": start.UnixMicro(), "smtpUS": smtp.Microseconds()}))
		case "verified":
			done = true
		default:
			if !strings.HasPrefix(line, "metric ") {
				t.Fatal("invalid browser response")
			}
			t.Log(line)
		}
	}
	must79(t, scanner.Err())
	must79(t, cmd.Wait())
	if !done || n != maxMail || vaultWrites != len(vaultAfter) {
		t.Fatal("incomplete browser sequence")
	}
	var ok bool
	must79(t, db.QueryRow(`SELECT (SELECT count(*) FROM archived_messages)=$1 AND
        (SELECT count(*) FROM alias_messages)=$1 AND
        (SELECT last_uid FROM imap_sync_states WHERE account_id=1)=$1 AND
        (SELECT last_sync_status FROM accounts WHERE id=1)='ok' AND
        (SELECT count(*) FROM mail_events WHERE kind='insert')=$1 AND
        (SELECT count(DISTINCT message_id) FROM mail_events WHERE kind='insert' AND processed)=$1 AND
        NOT EXISTS(SELECT 1 FROM mail_events WHERE NOT processed OR attempts<>0)`, n).Scan(&ok))
	if !ok {
		t.Fatal("delivery, UID or archive mismatch, retries or undrained events")
	}
	var traces struct {
		Traces []struct {
			UID      int
			Wake     int64 `json:"idle_batch_ms"`
			Observed int64 `json:"imap_observed_ms"`
			Fetched  int64 `json:"imap_fetched_ms"`
			Staged   int64 `json:"files_staged_ms"`
			Linked   int64 `json:"alias_linked_ms"`
			Ack      int64 `json:"commit_ack_ms"`
			Event    int64 `json:"event_start_ms"`
			Hub      int64 `json:"hub_publish_ms"`
			Streams  []struct {
				Sent   int64 `json:"sent_ms"`
				Flush  int64 `json:"flush_return_ms"`
				Client *struct {
					Ready   float64  `json:"ready_ms"`
					Transit *float64 `json:"transit_ms"`
					Upper   *float64 `json:"transit_upper_ms"`
				}
			}
		}
	}
	must79(t, json.Unmarshal(call(api+"/mail-box/performance?traces=1", "", 200), &traces))
	if len(traces.Traces) != n {
		t.Fatalf("invalid delivery sample count: %d/%d", len(traces.Traces), n)
	}
	shown, calibrated, bounded, wakes := 0, 0, 0, 0
	seen := map[int]bool{}
	for _, tr := range traces.Traces {
		if tr.UID <= 0 || seen[tr.UID] || tr.Observed <= 0 || tr.Observed > tr.Fetched || tr.Fetched > tr.Staged || tr.Staged > tr.Linked || tr.Linked > tr.Ack || tr.Linked > tr.Event || tr.Event > tr.Hub {
			t.Fatalf("invalid timeline uid=%d wake=%d observed=%d fetched=%d staged=%d linked=%d ack=%d event=%d hub=%d", tr.UID, tr.Wake, tr.Observed, tr.Fetched, tr.Staged, tr.Linked, tr.Ack, tr.Event, tr.Hub)
		}
		seen[tr.UID] = true
		if tr.Wake > 0 {
			wakes++
		}
		for _, stream := range tr.Streams {
			if stream.Sent < tr.Hub || stream.Sent > stream.Flush {
				t.Fatal("invalid SSE clock")
			}
			if stream.Client != nil {
				shown++
				if stream.Client.Transit != nil {
					calibrated++
				} else if stream.Client.Upper != nil && *stream.Client.Upper > 0 && *stream.Client.Upper <= 3000 {
					bounded++
				}
				if latency {
					t.Logf("metric uid=%d imap_to_commit_ms=%d commit_to_hub_ms=%d hub_to_emit_ms=%d client_ms=%.2f", tr.UID, tr.Ack-tr.Observed, tr.Hub-tr.Ack, stream.Sent-tr.Hub, stream.Client.Ready)
				}
			}
		}
	}
	t.Logf("metric traces=%d wake=%d visible=%d calibrated=%d upper_bounds=%d", n, wakes, shown, calibrated, bounded)
	if latency && (shown != n || wakes == 0 || calibrated+bounded != n) {
		t.Fatal("missing real browser timing")
	}
	after := performance()
	if after["idle_connected_mailboxes"] != 1 || after["idle_sync_calls"] <= before || after["idle_sync_failures"] != 0 || after["pending_events"] != 0 || after["event_backlog_probe_ok"] != 1 {
		t.Fatal("idle or event processing unavailable")
	}
	t.Logf("browser delivery verified: %d distinct inserts, pending=0 retries=0 idle_sync_delta=%.0f", n, after["idle_sync_calls"]-before)
}

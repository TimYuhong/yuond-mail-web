package main

import (
	"encoding/json"
	"fmt"
	"io/fs"
	"net"
	"net/http/cookiejar"
	"net/url"
	"path/filepath"
	"strings"
	"time"

	"icloud-api/docker/internal/light"
)

// Only the existing setup probe initializes the UID and a single read message.
// No manual sync, retry of SMTP, or synthetic clock in the measured interval.
func light83(seconds string) {
	p, ok := light.Schedule(seconds)
	if !ok {
		panic("unknown light schedule")
	}
	origin = edgeOrigin
	api := strings.TrimSuffix(read("admin-path"), "/") + "/api/v1"
	box := api + "/mail-box"
	u, err := url.Parse(origin + box + "/inbox")
	must(err)
	group := make([]*browser, light.Sessions)
	for i := range group {
		group[i] = login81(api, i)
	}
	validate81(group, u)
	other := *group[0]
	other.csrf = group[1].csrf
	other.call(api+"/auth/logout", struct{}{}, 403)
	fmt.Println(light.Ready)

	admin := group[0]
	// Production discovery may take a full minute on a fresh installation.
	deadline := time.Now().Add(75 * time.Second)
	for snapshot81(admin, box)["idle_connected_mailboxes"] != 1 {
		if time.Now().After(deadline) {
			panic("no IMAP IDLE connection")
		}
		time.Sleep(time.Second)
	}
	initial := admin.inbox(box)
	if len(initial) != 1 || initial[0].Subject != "Container A" || !initial[0].Vault || initial[0].Unread {
		panic("unexpected warmup state")
	}
	seen := map[int64]string{initial[0].ID: initial[0].Subject}

	start := time.Now()
	sample := func(phase string) {
		r := snapshot81(admin, box)
		if r["mail_events_enabled"] != 1 || r["event_backlog_probe_ok"] != 1 || r["idle_total_mailboxes"] != 1 {
			panic("consumer or mailbox missing")
		}
		// Only the isolated synthetic archive is walked, never a live volume.
		var bytes, files int64
		must(filepath.WalkDir("/app/mail-archive", func(_ string, d fs.DirEntry, err error) error {
			if err != nil || d.IsDir() {
				return err
			}
			if !d.Type().IsRegular() {
				return fmt.Errorf("unexpected archive file type")
			}
			info, err := d.Info()
			if err != nil {
				return err
			}
			files++
			bytes += info.Size()
			return nil
		}))
		r["archive_bytes"], r["archive_files"] = float64(bytes), float64(files)
		var out strings.Builder
		fmt.Fprintf(&out, "%s elapsed_ms=%d", phase, time.Since(start).Milliseconds())
		for k := range strings.FieldsSeq(light.Counters) {
			v, ok := r[k]
			if !ok {
				panic("missing counter: " + k)
			}
			fmt.Fprintf(&out, " %s=%g", k, v)
		}
		fmt.Println(out.String())
	}
	sample("start")
	for n := 1; n <= p.Count; n++ {
		time.Sleep(time.Until(start.Add(p.Due(n))))
		sample("before")
		b := group[(n-1)%len(group)]
		subject, code := fmt.Sprintf("Delivery %02d", n), fmt.Sprintf("%06d", 731800+n)
		sent := time.Now()
		send(subject, code)
		smtp := time.Since(sent)
		for {
			items := b.inbox(box)
			latency := time.Since(sent)
			if latency > 15*time.Second {
				panic("automatic delivery timeout")
			}
			if len(items) > len(seen)+1 {
				panic("extra message")
			}
			if len(items) == len(seen)+1 {
				var fresh message
				for _, m := range items {
					if m.Subject == subject {
						fresh = m
					}
				}
				if fresh.ID <= 0 || seen[fresh.ID] != "" || !fresh.Unread || !fresh.Vault {
					panic("wrong new message, UID, read state or vault")
				}
				seen[fresh.ID] = subject
				b.detail(box, fresh, code)
				fmt.Printf("mail=%d sent_ms=%d smtp_us=%d visible_us=%d\n", n, sent.Sub(start).Milliseconds(), smtp.Microseconds(), latency.Microseconds())
				break
			}
			time.Sleep(100 * time.Millisecond)
		}
	}
	// A second authenticated view must see the read receipts and exact set.
	for _, b := range group {
		items := b.inbox(box)
		found := make(map[int64]bool)
		for _, m := range items {
			if found[m.ID] || seen[m.ID] == "" || seen[m.ID] != m.Subject || !m.Vault || m.Unread {
				panic("session inbox diverged")
			}
			found[m.ID] = true
		}
		if len(found) != len(seen) {
			panic("incomplete inbox")
		}
	}
	sample("settle")
	time.Sleep(time.Until(start.Add(p.Duration)))
	sample("finish")
	for _, b := range group {
		leave81(b, api, u)
	}
	fmt.Println(light.Done)
}

// One sealed test installation, one generated admin, separate browser jars.
// Bind only to loopback in this container. No proxy headers, test-only bypass,
// configuration changes or external destination.
func login81(api string, i int) *browser {
	b := newBrowser(&net.TCPAddr{IP: net.IPv4(127, 81, 0, byte(i+1))})
	b.login(api)
	return b
}

func session81(b *browser, u *url.URL) string {
	for _, cookie := range b.client.Jar.Cookies(u) {
		if cookie.Name == "icloud_admin_session" && cookie.Value != "" {
			return cookie.Value
		}
	}
	panic("missing admin cookie")
}

func leave81(b *browser, api string, u *url.URL) {
	saved := b.client.Jar.Cookies(u)
	b.call(api+"/auth/logout", struct{}{}, 204)
	// Restore the actual old cookie to test server-side revocation.
	jar, e := cookiejar.New(nil)
	must(e)
	jar.SetCookies(u, saved)
	b.client.Jar = jar
	b.call(api+"/mail-box/inbox", nil, 401)
	b.client.CloseIdleConnections()
}

// Read process counters from the running API.
func snapshot81(b *browser, box string) map[string]float64 {
	var data struct{ Resources map[string]float64 }
	must(json.Unmarshal(b.call(box+"/performance?window=300", nil, 200), &data))
	return data.Resources
}

func validate81(group []*browser, u *url.URL) {
	cookies, csrf := map[string]bool{}, map[string]bool{}
	for _, b := range group {
		id := session81(b, u)
		if cookies[id] || b.csrf == "" || csrf[b.csrf] {
			panic("session collision")
		}
		cookies[id], csrf[b.csrf] = true, true
	}
}

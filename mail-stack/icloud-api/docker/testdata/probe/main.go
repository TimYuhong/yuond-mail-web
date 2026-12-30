// Package main is the disposable in-container client. Built into test images
// only. The endpoints are fixed; there is no arbitrary remote-target option.
package main

import (
	"bytes"
	"crypto/rand"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/smtp"
	"os"
	"regexp"
	"slices"
	"strings"
	"time"
)

const recipient = "lab@yuond.test"
const origin = "http://127.0.0.1:8080"

func must(err error) {
	if err != nil {
		panic("lab operation failed")
	} // never print URLs, headers or credentials
}

func read(key string) string {
	b, e := os.ReadFile("/app/keys/" + key)
	must(e)
	return strings.TrimSpace(string(b))
}

func send(message, code string) {
	conn, e := net.DialTimeout("tcp", "maddy:2525", 5*time.Second)
	must(e)
	defer conn.Close()
	must(conn.SetDeadline(time.Now().Add(10 * time.Second)))
	c, e := smtp.NewClient(conn, "maddy")
	must(e)
	defer c.Close()
	must(c.Hello("lab.yuond.test"))
	must(c.StartTLS(&tls.Config{MinVersion: tls.VersionTLS12, ServerName: "maddy"}))
	must(c.Mail("sender@example.test"))
	must(c.Rcpt(recipient))
	w, e := c.Data()
	must(e)
	_, e = io.WriteString(w, strings.Join([]string{
		"From: sender@example.test", "To: " + recipient, "X-Original-To: " + recipient,
		"Subject: " + message, "Message-ID: <" + rand.Text() + "@example.test>",
		"Date: " + time.Now().UTC().Format(time.RFC1123Z), "MIME-Version: 1.0",
		"Content-Type: text/html; charset=UTF-8", "Content-Transfer-Encoding: 8bit", "",
		"<p>登录验证码 <b>" + code + "</b></p>", "",
	}, "\r\n"))
	must(e)
	must(w.Close())
	must(c.Quit())
}

func wait(f func() bool) {
	deadline := time.Now().Add(30 * time.Second)
	for !f() {
		if time.Now().After(deadline) {
			panic("delivery or initial sync timed out")
		}
		time.Sleep(250 * time.Millisecond)
	}
}

type message struct {
	ID      int64
	Subject string
	Unread  bool
	Vault   bool `json:"is_vaulted"`
}

func main() {
	if len(os.Args) != 2 || !slices.Contains([]string{"current", "restored", "rollback", "upgraded", "recovered"}, os.Args[1]) {
		panic("invalid test phase")
	}
	step := os.Args[1]
	jar, e := cookiejar.New(nil)
	must(e)
	c := http.Client{Jar: jar, Transport: &http.Transport{}, Timeout: 15 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	csrf := ""
	call := func(path string, payload any, status ...int) []byte {
		method := "GET"
		var body []byte
		if payload != nil {
			method = "POST"
			body, e = json.Marshal(payload)
			must(e)
		}
		r, e := http.NewRequest(method, origin+path, bytes.NewReader(body))
		must(e)
		r.Header.Set("Origin", origin)
		if payload != nil {
			r.Header.Set("Content-Type", "application/json")
			r.Header.Set("X-CSRF-Token", csrf)
		}
		resp, e := c.Do(r)
		must(e)
		defer resp.Body.Close()
		if !slices.Contains(status, resp.StatusCode) {
			panic(fmt.Sprintf("%s status %d, expected %v", method, resp.StatusCode, status))
		}
		result, e := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
		must(e)
		return result
	}
	if !bytes.Contains(call("/healthz", nil, 200), []byte(`"mail_events":true`)) {
		panic("events offline")
	}
	if step != "rollback" {
		for _, path := range []string{"/livez", "/readyz"} {
			if !bytes.Contains(call(path, nil, 200), []byte(`"status":"ok"`)) {
				panic("service health mismatch")
			}
		}
	}
	entry := call("/html", nil, 200)
	script := regexp.MustCompile(`/viewer-assets/reader-[a-zA-Z0-9_-]+\.js`).FindString(string(entry))
	if script == "" {
		panic("reader asset absent")
	}
	js := bytes.TrimSpace(call(script, nil, 200))
	if len(js) == 0 || js[0] == '<' {
		panic("reader script invalid")
	}
	call("/viewer-assets/reader-00000000.js", nil, 404)
	token := func(b []byte) string {
		var v struct {
			Data struct {
				Token string `json:"csrf_token"`
			}
		}
		must(json.Unmarshal(b, &v))
		if v.Data.Token == "" {
			panic("session lacks CSRF")
		}
		return v.Data.Token
	}
	api := strings.TrimSuffix(read("admin-path"), "/") + "/api/v1"
	box := api + "/mail-box"
	call(box+"/inbox", nil, 401)
	csrf = token(call(api+"/auth/csrf", nil, 200))
	csrf = token(call(api+"/auth/login", map[string]string{"username": "admin", "password": read("admin-password")}, 200))
	if csrf != token(call(api+"/auth/session", nil, 200)) {
		panic("login session mismatch")
	}
	sync := func() { call(api+"/accounts/1/sync", struct{}{}, 200, 202) }
	inbox := func() []message {
		var page struct{ Items []message }
		must(json.Unmarshal(call(box+"/inbox", nil, 200), &page))
		return page.Items
	}
	detail := func(m message, code string) {
		base := fmt.Sprintf("%s/messages/%d", box, m.ID)
		query := "?address=" + recipient
		var d struct{ OTP string }
		must(json.Unmarshal(call(base+query, nil, 200), &d))
		if d.OTP != code || !bytes.Contains(call(base+"/html"+query, nil, 200), []byte(code)) {
			panic("wrong body or code")
		}
	}
	deliver := func(subject, code string, n int) {
		send(subject, code)
		sync()
		wait(func() bool {
			items := inbox()
			if len(items) > n {
				panic("duplicate delivery")
			}
			if len(items) < n {
				return false
			}
			for _, m := range items {
				if m.Subject == subject && m.Unread {
					detail(m, code)
					return true
				}
			}
			return false
		})
	}
	if step == "current" {
		raw, e := io.ReadAll(io.LimitReader(os.Stdin, 128))
		must(e)
		secret := strings.TrimSpace(string(raw))
		if len(secret) < 20 {
			panic("no lab secret")
		}
		call(api+"/accounts", map[string]any{"name": "Docker lab", "mailbox_type": "custom", "email_suffix": "yuond.test", "imap_host": "maddy", "imap_port": 1993, "imap_username": "inbox@yuond.test", "imap_password": secret}, 201)
		call(api+"/accounts/1/aliases", map[string]string{"address": recipient, "label": "容器验收"}, 201)
		sync()
		wait(func() bool {
			var r struct {
				Data struct {
					Account struct {
						Status string `json:"last_sync_status"`
					}
				}
			}
			must(json.Unmarshal(call(api+"/accounts/1", nil, 200), &r))
			return r.Data.Account.Status == "ok"
		})
		deliver("Container A", "571832", 1)
		call(box+"/vault", map[string]any{"alias_id": 1, "note": "恢复检查"}, 200)
	}
	items := inbox()
	want := 1
	if step == "upgraded" {
		want = 2
	}
	if step == "recovered" {
		want = 3
	}
	if len(items) != want || !bytes.Contains(call(box+"/vault", nil, 200), []byte("恢复检查")) {
		panic("archive or vault changed")
	}
	for i, name := range []string{"Container A", "Container B", "Container C"}[:want] {
		idx := slices.IndexFunc(items, func(m message) bool { return m.Subject == name })
		if idx < 0 || items[idx].Unread || !items[idx].Vault {
			panic("mail, read receipt or vault changed")
		}
		detail(items[idx], []string{"571832", "942531", "173548"}[i])
	}
	switch step {
	case "rollback":
		deliver("Container B", "942531", 2)
	case "upgraded":
		deliver("Container C", "173548", 3)
	}
	call(api+"/auth/logout", struct{}{}, 204)
	call(box+"/inbox", nil, 401)
	fmt.Println("probe passed", step)
}

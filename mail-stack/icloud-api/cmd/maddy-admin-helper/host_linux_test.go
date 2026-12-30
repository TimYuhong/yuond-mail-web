package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"syscall"
	"testing"
	"time"

	"icloud-api/internal/relay"
)

const template = "$(local_domains) = app.test relay.test # notes.test\r\nmsgpipeline local_routing {\r\n    destination default {}\r\n}\r\n"

func TestRelayRules(t *testing.T) {
	if got := domains(template); !reflect.DeepEqual(got, []string{"app.test", "relay.test"}) {
		t.Fatalf("domain set: %v", got)
	}
	for _, part := range []string{"", "test.run-1"} {
		d := "app.test"
		if part == "" {
			d = "new.test"
		}
		out, err := update(template, d, part)
		if err != nil || out == template {
			t.Fatal("no update", err)
		}
		if again, err := update(out, d, part); err != nil || again != out {
			t.Fatal("not idempotent", err)
		}
		if part != "" && !strings.Contains(out, "local_routing {\r\n    destination test.run-1@app.test {\r\n        deliver_to &local_mailboxes\r\n    }\r\n\r\n    destination default") {
			t.Fatal("routing order or line endings")
		}
		if part == "" && !strings.Contains(out, "relay.test new.test # notes.test\r\n") {
			t.Fatal("comment damaged")
		}
	}
	if _, err := update(template, "missing.test", "relay"); err == nil {
		t.Fatal("allowed unconfigured domain")
	}
	if _, err := update("$(local_domains) = app.test", "app.test", "relay"); err == nil {
		t.Fatal("allowed missing routing")
	}
}

func testHost(t *testing.T) *host {
	t.Helper()
	dir := t.TempDir()
	h := &host{cfg: relay.Config{SNI: "mail.test", Port: 993, Socket: filepath.Join(dir, "run", "admin.sock"), Password: "fake-private"}, container: "fake", conf: filepath.Join(dir, "maddy.conf"), lock: filepath.Join(dir, "test.lock")}
	if err := os.WriteFile(h.conf, []byte(template), 0640); err != nil {
		t.Fatal(err)
	}
	h.ready = func(context.Context) error { return nil }
	h.login = func(context.Context, string, string) (uint32, error) { return 11, nil }
	h.run = func(context.Context, string, string, ...string) (string, error) { return "", nil }
	if err := os.Chmod(h.conf, 0640); err != nil {
		t.Fatal(err)
	}
	return h
}

func TestRelayHelperRollback(t *testing.T) {
	for _, tc := range []struct {
		fail string
		want []string
	}{
		{"list", nil},
		{"verify-config", nil},
		{"creds create", nil},
		{"timeout", nil},
		{"imap-acct create", []string{"creds"}},
		{"restart", []string{"imap-acct", "creds"}},
		{"ready", []string{"imap-acct", "creds"}},
		{"login", []string{"imap-acct", "creds"}},
		{"partial", []string{"imap-acct", "creds"}},
		{"", nil},
	} {
		t.Run(tc.fail, func(t *testing.T) {
			h := testHost(t)
			var removed []string
			var pw string
			var restarts int
			h.run = func(ctx context.Context, stdin, name string, args ...string) (string, error) {
				line := strings.Join(args, " ")
				if name != "docker" || strings.Contains(line, "fake-private") || pw != "" && strings.Contains(line, pw) {
					t.Fatal("secret passed via command line")
				}
				if strings.Contains(line, "creds create") {
					if tc.fail == "timeout" {
						return "", context.DeadlineExceeded
					}
					pw = strings.TrimSuffix(stdin, "\n")
					if len(pw) < 30 {
						t.Fatal("missing generated credential")
					}
				}
				if strings.Contains(line, "remove -y") {
					if stdin != "y\n" {
						t.Fatal("bad confirmation")
					}
					removed = append(removed, args[len(args)-4])
					if tc.fail == "partial" {
						return "", errors.New("cleanup failure")
					}
				}
				if strings.HasPrefix(line, "restart ") {
					restarts++
				}
				if tc.fail != "" && strings.Contains(line, tc.fail) && restarts < 2 {
					return "", errors.New("untrusted command output: " + pw)
				}
				return "", nil
			}
			h.ready = func(context.Context) error {
				if tc.fail == "ready" && restarts == 1 {
					return errors.New("timeout")
				}
				return nil
			}
			h.login = func(_ context.Context, address, password string) (uint32, error) {
				if pw == "" || password != pw || address != "relay@app.test" {
					t.Fatal("wrong verification target")
				}
				if tc.fail == "login" || tc.fail == "partial" {
					return 0, errors.New("login failed " + password)
				}
				return 13, nil
			}
			res := h.handle(t.Context(), relay.Request{Action: "provision_relay_mailbox", Domain: "app.test", LocalPart: "relay"})
			if res.OK != (tc.fail == "") || !reflect.DeepEqual(tc.want, removed) {
				t.Fatalf("success=%v rollback=%v want=%v", res.OK, removed, tc.want)
			}
			if (tc.fail == "timeout" || tc.fail == "partial") && res.Error != relay.RollbackFailure {
				t.Fatal("missing operator warning")
			}
			if !res.OK && (res.Password != "" || pw != "" && strings.Contains(res.Error, pw)) {
				t.Fatal("credential in error")
			}
			if res.OK && (res.Password != pw || res.UIDValidity != 13 || res.Address != "relay@app.test") {
				t.Fatal("invalid trusted response")
			}
			current, err := os.ReadFile(h.conf)
			if err != nil {
				t.Fatal(err)
			}
			if res.OK == (string(current) == template) {
				t.Fatal("configuration not restored or not published")
			}
			if info, err := os.Stat(h.conf); err != nil || info.Mode().Perm() != 0640 {
				t.Fatal("mode changed")
			}
			if files, err := filepath.Glob(filepath.Join(filepath.Dir(h.conf), ".yuond-maddy-*")); err != nil || len(files) != 0 {
				t.Fatal("temporary config left behind")
			}
		})
	}
}

func TestRelayHelperPreexistingAndDomain(t *testing.T) {
	h := testHost(t)
	writes := 0
	h.run = func(_ context.Context, stdin, name string, args ...string) (string, error) {
		line := strings.Join(args, " ")
		if strings.HasSuffix(line, " list") {
			return "EXISTING@APP.TEST\r\n", nil
		}
		writes++
		if strings.Contains(line, "creds create") && stdin != "fake-private\n" {
			t.Fatal("wrong domain password")
		}
		return "", nil
	}
	for _, req := range []relay.Request{
		{Action: "remove_domain", Domain: "app.test"},
		{Action: "provision_relay_mailbox", Domain: "app.test", LocalPart: "inbox"},
		{Action: "provision_relay_mailbox", Domain: "app.test", LocalPart: "existing"},
		{Action: "add_domain", Domain: "bad name"},
	} {
		if r := h.handle(t.Context(), req); r.OK || writes != 0 {
			t.Fatal("invalid action mutated host")
		}
	}
	res := h.handle(t.Context(), relay.Request{Action: "add_domain", Domain: "New.Test"})
	if !res.OK || res.Mailbox != "inbox@new.test" || res.Password != "" || writes != 4 {
		t.Fatal("native domain add", writes)
	}
}

func TestRelayHelperSocket(t *testing.T) {
	h := testHost(t)
	l, err := listen(h.cfg.Socket, os.Getgid())
	if errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.EAFNOSUPPORT) {
		t.Skip("host forbids Unix sockets; net.Pipe covers the wire protocol")
	}
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	if info, err := os.Stat(h.cfg.Socket); err != nil || info.Mode().Perm() != 0660 {
		t.Fatal("unexpected socket mode")
	}
	done := make(chan error, 1)
	go func() {
		c, err := l.Accept()
		if err == nil {
			h.respond(t.Context(), c)
		}
		done <- err
	}()
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	r, err := h.cfg.Call(ctx, relay.Request{Action: "list_domains"})
	if err != nil || !r.OK || !reflect.DeepEqual(r.Domains, []string{"app.test", "relay.test"}) {
		t.Fatal("socket roundtrip", err)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(filepath.Dir(h.conf), 0750); err != nil {
		t.Fatal(err)
	}
	if _, err := listen(h.conf, os.Getgid()); err == nil {
		t.Fatal("replaced regular file")
	}

}
func TestRelayHelperProtocol(t *testing.T) {
	h := testHost(t)
	if err := os.Chmod(filepath.Dir(h.conf), 0750); err != nil {
		t.Fatal(err)
	}
	if _, err := listen(h.conf, os.Getgid()); err == nil {
		t.Fatal("replaced regular file")
	}
	for _, tc := range []struct {
		line string
		ok   bool
	}{
		{"{\"action\":\"list_domains\"}\n", true},
		{"{\"action\":\"delete\"}\n", false},
		{"{bad data}\n", false},
		{strings.Repeat("x", 4095) + "\n", false},
	} {
		client, server := net.Pipe()
		client.SetDeadline(time.Now().Add(2 * time.Second))
		done := make(chan struct{})
		go func() { h.respond(t.Context(), server); close(done) }()
		if _, err := client.Write([]byte(tc.line)); err != nil {
			t.Fatal(err)
		}
		var out bytes.Buffer
		if _, err := out.ReadFrom(client); err != nil {
			t.Fatal(err)
		}
		client.Close()
		<-done
		var r relay.Response
		if err := json.Unmarshal(out.Bytes(), &r); err != nil || r.OK != tc.ok || strings.Contains(out.String(), "fake-private") {
			t.Fatal("invalid response", err)
		}
		if tc.ok && !reflect.DeepEqual(r.Domains, []string{"app.test", "relay.test"}) {
			t.Fatal("unexpected list")
		}
	}
}

func TestRelayNoMutationBeforeReceipt(t *testing.T) {
	for _, proceed := range []bool{false, true} {
		h := testHost(t)
		var writes int
		h.run = func(_ context.Context, stdin, name string, args ...string) (string, error) {
			if args[len(args)-1] != "list" {
				writes++
			}
			return "", nil
		}
		client, server := net.Pipe()
		client.SetDeadline(time.Now().Add(3 * time.Second))
		done := make(chan struct{})
		go func() { h.respond(t.Context(), server); close(done) }()
		req := relay.Request{Action: "provision_relay_mailbox", Domain: "app.test", LocalPart: "relay", StageFirst: true}
		enc, dec := json.NewEncoder(client), json.NewDecoder(client)
		if err := enc.Encode(req); err != nil {
			t.Fatal(err)
		}
		var first, last relay.Response
		if err := dec.Decode(&first); err != nil || !first.Preparing || first.OK || first.Password == "" {
			t.Fatal("missing prepare", err)
		}
		if err := enc.Encode(map[string]bool{"staged": proceed}); err != nil {
			t.Fatal(err)
		}
		if err := dec.Decode(&last); err != nil || last.OK != proceed || last.Password != "" {
			t.Fatal("unexpected receipt response", err)
		}
		client.Close()
		<-done
		if proceed != (writes > 0) {
			t.Fatal("unacknowledged host mutation")
		}
	}
}

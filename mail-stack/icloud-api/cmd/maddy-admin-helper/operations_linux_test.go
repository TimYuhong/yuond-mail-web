package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"math/big"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"icloud-api/internal/relay"
)

func put(t *testing.T, name string, data []byte, mode os.FileMode) {
	t.Helper()
	if err := os.WriteFile(name, data, mode); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(name, mode); err != nil {
		t.Fatal(err)
	}
}

func TestMaintenanceCLI(t *testing.T) {
	h := testHost(t)
	// The only executable on PATH is this disposable protocol fixture.
	bin := t.TempDir()
	put(t, filepath.Join(bin, "docker"), []byte(`#!/bin/sh
set -eu
[ -z "${MADDY_IMAP_PASSWORD:-}" ] || exit 3
case "$*" in
  'exec stub maddy creds list'|'exec stub maddy imap-acct list')
    printf 'INBOX@app.test\r\n' ;;
  'inspect -f {{.State.StartedAt}} stub')
    printf '2999-01-01T00:00:00Z\n' ;;
  *) exit 4 ;;
esac
`), 0700)
	t.Setenv("PATH", bin)
	t.Setenv("MADDY_ADMIN_GID", strconv.Itoa(os.Getgid()))
	t.Setenv("MADDY_CONF_PATH", h.conf)
	t.Setenv("MADDY_IMAP_PASSWORD", h.cfg.Password)
	t.Setenv("MADDY_IMAP_PASSWORD_FILE", "")
	t.Setenv("MADDY_CONTAINER", "stub")
	t.Setenv("MADDY_LOCK_FILE", h.lock)
	t.Setenv("MADDY_ADMIN_SOCKET", h.cfg.Socket)
	t.Setenv("MADDY_IMAP_SNI", "mail.test")
	t.Setenv("MADDY_IMAP_PORT", "993")
	for _, tc := range [][]string{{"add-domain"}, {"add-domain", "a.test", "b.test"}, {"add-domain", "../app.test"}, {"add-domain", "app.test;hostname"}, {"sync-cert", "/tmp"}} {
		var buf bytes.Buffer
		if run(t.Context(), tc, &buf) == nil || buf.Len() != 0 {
			t.Fatal("accepted malformed maintenance request")
		}
	}
	for range 2 {
		var buf bytes.Buffer
		if err := run(t.Context(), []string{"add-domain", "@APP.TEST."}, &buf); err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(buf.String(), "inbox@app.test") || strings.Contains(buf.String(), h.cfg.Password) {
			t.Fatal("invalid operator response")
		}
	}
	current, err := os.ReadFile(h.conf)
	if err != nil || string(current) != template {
		t.Fatal("modified already present domain")
	}
}

func TestPrivateCredentialFile(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "secret")
	t.Setenv("MADDY_IMAP_PASSWORD_FILE", path)
	for _, tc := range []struct {
		value string
		mode  os.FileMode
		valid bool
	}{
		{"", 0600, false}, {"test", 0640, false}, {"test\nextra", 0600, false},
		{"test\x00", 0600, false}, {strings.Repeat("x", 4097), 0600, false}, {"test\r\n", 0600, true},
	} {
		put(t, path, []byte(tc.value), tc.mode)
		value, err := hostPassword("older")
		if (err == nil) != tc.valid || tc.valid && value != "test" || !tc.valid && value != "" {
			t.Fatal("incorrect file validation")
		}
	}
	if err := os.Symlink(path, path+".link"); err != nil {
		t.Fatal(err)
	}
	t.Setenv("MADDY_IMAP_PASSWORD_FILE", path+".link")
	if _, err := hostPassword("older"); err == nil {
		t.Fatal("accepted symlink")
	}
}

func TestLockRelease(t *testing.T) {
	path := filepath.Join(t.TempDir(), "add-domain.lock")
	lock, err := acquire(t.Context(), path)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 25*time.Millisecond)
	defer cancel()
	if _, err = acquire(ctx, path); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal("lock allowed a competing write")
	}
	lock.Close()
	if _, err = acquire(ctx, path); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal("expired owner got lock")
	}
	fresh, err := acquire(t.Context(), path)
	if err != nil {
		t.Fatal(err)
	}
	fresh.Close()
}

func createPair(t *testing.T, name string, at time.Time) ([]byte, []byte) {
	t.Helper()
	pub, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	spec := &x509.Certificate{SerialNumber: big.NewInt(1), DNSNames: []string{name}, NotBefore: at.Add(-time.Hour), NotAfter: at.Add(time.Hour)}
	raw, err := x509.CreateCertificate(rand.Reader, spec, spec, pub, key)
	if err != nil {
		t.Fatal(err)
	}
	return pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}), pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: raw})
}

func TestCertificateReload(t *testing.T) {
	h := testHost(t)
	src := t.TempDir()
	dst := filepath.Join(filepath.Dir(h.conf), "tls")
	if err := os.Mkdir(dst, 0700); err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(dst, ".yuond-reload-pending")
	private, chain := createPair(t, h.cfg.SNI, time.Now())
	oldKey, oldChain := createPair(t, h.cfg.SNI, time.Now())
	put(t, filepath.Join(dst, "privkey.pem"), oldKey, 0600)
	put(t, filepath.Join(dst, "fullchain.pem"), oldChain, 0644)
	restart := 0
	fail := true
	h.run = func(_ context.Context, in, name string, args ...string) (string, error) {
		if in != "" || name != "docker" || !slices.Equal(args, []string{"restart", "fake"}) {
			t.Fatal("unexpected command")
		}
		restart++
		if fail {
			fail = false
			return "", errors.New("restart failed")
		}
		return "", nil
	}
	verify := func(k, c []byte) {
		t.Helper()
		for _, file := range []struct {
			name    string
			content []byte
			mode    os.FileMode
		}{{"privkey.pem", k, 0600}, {"fullchain.pem", c, 0644}} {
			path := filepath.Join(dst, file.name)
			if got, err := os.ReadFile(path); err != nil || !bytes.Equal(got, file.content) {
				t.Fatal("wrong TLS content", file.name)
			}
			if info, err := os.Stat(path); err != nil || info.Mode().Perm() != file.mode {
				t.Fatal("wrong TLS mode", file.name)
			}
		}
	}
	if err := h.syncCert(t.Context(), src); err != nil || restart != 0 {
		t.Fatal("empty renewal changed host")
	}
	for _, invalid := range []struct {
		host string
		at   time.Time
	}{{"other.test", time.Now()}, {h.cfg.SNI, time.Now().Add(-24 * time.Hour)}, {h.cfg.SNI, time.Now().Add(24 * time.Hour)}} {
		key, badChain := createPair(t, invalid.host, invalid.at)
		put(t, filepath.Join(src, "privkey.pem"), key, 0600)
		put(t, filepath.Join(src, "fullchain.pem"), badChain, 0644)
		if h.syncCert(t.Context(), src) == nil || restart != 0 {
			t.Fatal("accepted certificate with invalid hostname or date")
		}
		verify(oldKey, oldChain)
	}
	put(t, filepath.Join(src, "privkey.pem"), private, 0600)
	put(t, filepath.Join(src, "fullchain.pem"), oldChain, 0644)
	if h.syncCert(t.Context(), src) == nil || restart != 0 {
		t.Fatal("accepted mismatched key")
	}
	verify(oldKey, oldChain)
	put(t, filepath.Join(src, "fullchain.pem"), chain, 0644)
	if h.syncCert(t.Context(), src) == nil || restart != 2 {
		t.Fatal("missing compensating restart")
	}
	verify(oldKey, oldChain)
	if _, err := os.Stat(marker); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := h.syncCert(t.Context(), src); err != nil || restart != 3 {
			t.Fatal("renewal failed or duplicated", err)
		}
		verify(private, chain)
	}
	// Crash immediately before restart, with both new files already present.
	put(t, marker, nil, 0600)
	if err := h.syncCert(t.Context(), src); err != nil || restart != 4 {
		t.Fatal("lost pending renewal", err)
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatal("pending marker not cleared")
	}
	if err := os.Remove(filepath.Join(dst, "privkey.pem")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(src, "privkey.pem"), filepath.Join(dst, "privkey.pem")); err != nil {
		t.Fatal(err)
	}
	if h.syncCert(t.Context(), src) == nil || restart != 4 {
		t.Fatal("accepted symlink")
	}
}

func TestLocalRouteScope(t *testing.T) {
	const addr = "test@app.test"
	const rule = "    destination " + addr + " { deliver_to &local_mailboxes }"
	for _, tc := range []struct {
		block        string
		found, valid bool
	}{
		{"# " + rule + "\n}", false, true},
		{"nested {\n" + rule + "\n}\n}", false, true},
		{"reject 550 \"don't close } yet\" # }\n" + rule + "\n}", true, true},
		{"}\n" + rule, false, true},
		{rule + "\n", false, false},
	} {
		found, err := hasDestination(tc.block, addr)
		if (err == nil) != tc.valid || found != tc.found {
			t.Fatal("incorrect route recognition", tc.block, err)
		}
	}
}

func TestRefuseLockAliasAndExcessiveOutput(t *testing.T) {
	h := testHost(t)
	if err := os.Symlink(h.conf, h.lock); err != nil {
		t.Fatal(err)
	}
	if lock, err := acquire(t.Context(), h.lock); err == nil {
		lock.Close()
		t.Fatal("accepted a lock symlink")
	}
	var out commandOutput
	if _, err := out.Write(make([]byte, 4<<20)); err != nil {
		t.Fatal(err)
	}
	if n, err := out.Write([]byte("x")); n != 0 || err == nil {
		t.Fatal("output limit exceeded")
	}
}

func FuzzNativeDomainRules(f *testing.F) {
	f.Add("Mail.Test", "relay.1", true)
	f.Add("@APP.test.", "guest2", false)
	f.Add("x\r\n.test", "abuse", true)
	f.Fuzz(func(t *testing.T, raw, local string, crlf bool) {
		d, e := relay.Domain(raw)
		part, err := relay.LocalPart(local)
		if e != nil || err != nil {
			return
		}
		conf := template
		if !crlf {
			conf = strings.ReplaceAll(template, "\r", "")
		}
		added, err := update(conf, d, "")
		if err != nil || !slices.Contains(domains(added), d) {
			t.Fatal("domain missing", err)
		}
		if again, err := update(added, d, ""); err != nil || again != added {
			t.Fatal("duplicate domain")
		}
		rule := "destination " + part + "@" + d + " {"
		withOther := added + "\nsmtp tcp://127.0.0.1:25 {\n    " + rule + "}\n}\n"
		routed, err := update(withOther, d, part)
		if err != nil || strings.Count(routed, rule) != 2 || strings.Index(routed, rule) > strings.Index(routed, "destination default") {
			t.Fatal("SMTP rule hid local route", err)
		}
		if again, err := update(routed, d, part); err != nil || again != routed {
			t.Fatal("duplicate destination")
		}
	})
}

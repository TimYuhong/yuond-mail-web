package main

import (
	"context"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"

	"icloud-api/internal/domain"
	mail "icloud-api/internal/mail"
)

// Run this opt-in comparison independently so the Go process loads only
// this fixture's temporary TLS trust anchor. Both readers fetch the exact
// same UID. Durations are diagnostic, never a hardware-dependent CI gate.
// YUOND_MADDY_PAIR_702=true go test ./cmd/icloud-api -run '^TestMaddyWarmReader702$' -count=1 -v
func TestMaddyWarmReader702(t *testing.T) {
	if os.Getenv("YUOND_MADDY_PAIR_702") != "true" {
		t.Skip("set YUOND_MADDY_PAIR_702=true and MADDY_BIN for the loopback comparison")
	}
	root, e := filepath.Abs("../../../../")
	must79(t, e)
	dir := t.TempDir()
	m := startMaddy79(t, root, dir)
	t.Setenv("SSL_CERT_FILE", m.cert)
	host, p, e := net.SplitHostPort(m.imap)
	must79(t, e)
	port, e := strconv.Atoi(p)
	must79(t, e)
	a := domain.Account{
		ID: 1, IMAPHost: host, IMAPUsername: "inbox@yuond.test", IMAPPort: port,
		Enabled: true, MailboxType: domain.MailboxTypeCustom, PasswordCiphertext: "synthetic",
	}
	aliases := []domain.Alias{{ID: 1, AccountID: 1, Address: address79, Enabled: true}}
	open := func() *mail.Fetcher {
		f := mail.NewFetcher()
		f.ArchiveTempDir = dir
		f.MaddyCatchall = domain.MaddyCatchall{Host: host, ServerName: host, Port: port}
		return f
	}
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	f := open()
	defer f.Close()
	prev, e := f.FetchIncremental(ctx, a, m.password, aliases, nil, nil)
	must79(t, e)
	for range 5 {
		m.deliver(t, "reader", "781234")
		t0 := time.Now()
		next, e := f.FetchIncremental(ctx, a, m.password, aliases, &prev.State, nil)
		warm := time.Since(t0)
		must79(t, e)
		if len(next.ArchivedMessages) != 1 || next.State.LastUID != prev.State.LastUID+1 {
			t.Fatalf("got %d, cursor %d", len(next.ArchivedMessages), next.State.LastUID)
		}
		msg := next.ArchivedMessages[0]
		if msg.IMAPObservedAt.Before(t0) || msg.IMAPFetchedAt.Before(msg.IMAPObservedAt) || msg.IMAPFetchedAt.After(time.Now()) {
			t.Fatal("invalid per-UID capture")
		}
		cold := open()
		t0 = time.Now()
		again, e := cold.FetchIncremental(ctx, a, m.password, aliases, &prev.State, nil)
		elapsed := time.Since(t0)
		cold.Close()
		must79(t, e)
		if len(again.ArchivedMessages) != 1 || msg.RawSHA256 == "" || msg.RawSHA256 != again.ArchivedMessages[0].RawSHA256 {
			t.Fatal("reader divergence")
		}
		t.Logf("uid %d warm=%s cold=%s", msg.UID, warm, elapsed)
		prev = next
	}
	// Changing the configured secret must force real authentication even
	// when the same mailbox has a healthy parked connection.
	invalid, err := f.FetchIncremental(ctx, a, m.password+"!", aliases, &prev.State, nil)
	if err == nil || invalid.State.LastUID != prev.State.LastUID {
		t.Fatal("auth failure reused an idle reader or advanced the cursor")
	}
	m.deliver(t, "recovered", "654321")
	last, err := f.FetchIncremental(ctx, a, m.password, aliases, &prev.State, nil)
	must79(t, err)
	if len(last.ArchivedMessages) != 1 || last.State.LastUID != prev.State.LastUID+1 {
		t.Fatal("recovery skipped the next UID")
	}
}

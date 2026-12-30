package relay

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"icloud-api/internal/domain"
	"icloud-api/internal/secure"
	"icloud-api/internal/store"
)

func testService(t *testing.T, dsn string) *Service {
	t.Helper()
	archive, err := store.Open(dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { archive.Close() })
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "reads.db")+"?_pragma=busy_timeout(3000)")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	_, err = db.Exec(`PRAGMA journal_mode=WAL;
 CREATE TABLE staged_maddy_relays(address TEXT PRIMARY KEY,account_id INTEGER NOT NULL,imap_host TEXT NOT NULL,imap_port INTEGER NOT NULL,
 password_ciphertext TEXT NOT NULL,created_at INTEGER NOT NULL,version TEXT NOT NULL DEFAULT '',state TEXT NOT NULL DEFAULT 'ready');
 CREATE UNIQUE INDEX staged_maddy_relays_address_uq ON staged_maddy_relays(lower(address));`)
	if err != nil {
		t.Fatal(err)
	}
	cipher, err := secure.NewCipher(make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	svc := New(Config{SNI: "mail.example.test", Host: "127.0.0.1", Port: 993}, archive, db, cipher)
	svc.Helper = syntheticHelper
	svc.Login = func(context.Context, string, string) (uint32, error) { return 18, nil }
	svc.Find = func(context.Context, string, string, time.Time) (Code, error) {
		return Code{}, errors.New("unconfigured fake")
	}
	svc.MX = func(context.Context, string) ([]*net.MX, error) { return nil, errors.New("unconfigured fake") }
	svc.Now = func() time.Time { return time.Unix(1_800_000_000, 0) }
	return svc
}

func syntheticHelper(_ context.Context, r Request) (Response, error) {
	if r.Action != "provision_relay_mailbox" {
		return Response{}, errors.New("unexpected action")
	}
	return Response{OK: true, Address: r.LocalPart + "@" + r.Domain, Password: "generated-test-secret", Host: "mail.example.test", Port: 993}, nil
}
func createAccount(t *testing.T, svc *Service, email string) domain.Account {
	t.Helper()
	enc, err := svc.Cipher.Encrypt("original-test-password")
	if err != nil {
		t.Fatal(err)
	}
	a, err := svc.Store.CreateAccount(t.Context(), domain.Account{Name: "测试", Email: email, IMAPUsername: email, IMAPHost: "imap.example.invalid", IMAPPort: 993, Enabled: true, PasswordCiphertext: enc})
	if err != nil {
		t.Fatal(err)
	}
	return a
}

func requireStatus(t *testing.T, err error, status int) {
	t.Helper()
	if err == nil {
		t.Fatalf("expected failure %d", status)
	}
	if got, detail := PublicError(err); got != status || strings.Contains(detail, "secret") {
		t.Fatalf("error got status %d (%v), expected %d", got, err, status)
	}
}

func TestRelayBinding(t *testing.T) {
	exerciseBinding(t, testService(t, ":memory:"))
}

func TestRelayPostgres(t *testing.T) {
	// Opt-in isolated cluster from tests/console-pg.py only. Never inherit
	// PGHOST, database name or DATABASE_URL as a test target.
	port, err := strconv.Atoi(os.Getenv("YUOND_RELAY_TEST_PORT"))
	password := os.Getenv("YUOND_RELAY_TEST_PASSWORD")
	if err != nil || port < 1024 || port > 65535 || len(password) < 32 {
		t.Skip("isolated synthetic PostgreSQL not started")
	}
	u := url.URL{Scheme: "postgres", Host: net.JoinHostPort("127.0.0.1", strconv.Itoa(port)), User: url.UserPassword("synthetic", password), Path: "/yuond_console_test", RawQuery: "sslmode=disable"}
	exerciseBinding(t, testService(t, u.String()))
}

func exerciseBinding(t *testing.T, s *Service) {
	ctx := t.Context()
	a := createAccount(t, s, "person@example.test")
	other := createAccount(t, s, "other@example.test")
	aliasCounts, err := s.Store.RelayAliasCounts(ctx)
	if err != nil || len(aliasCounts) != 0 {
		t.Fatalf("expected empty test archive: %v", err)
	}
	_, err = s.Store.CreateAlias(ctx, domain.Alias{AccountID: other.ID, Address: "Taken@YUOND.test", APIKeyHash: secure.HashToken("synthetic-existing-key"), Enabled: true})
	if err != nil {
		t.Fatal(err)
	}
	_, err = s.Provision(ctx, a.ID, "yuond.test", "taken")
	if !errors.Is(err, store.ErrRelayAlias) {
		t.Fatal("alias collision not blocked", err)
	}
	aliasCounts, err = s.Store.RelayAliasCounts(ctx)
	if err != nil || aliasCounts["yuond.test"] != 1 {
		t.Fatal("alias count", err)
	}
	db := s.Store.DB()
	exec := func(q string) {
		t.Helper()
		if _, err := db.ExecContext(ctx, fmt.Sprintf(q, a.ID)); err != nil {
			t.Fatal(err)
		}
	}
	exec(`INSERT INTO archived_messages(account_id,uid_validity,upstream_uid,internal_date,synced_at,created_at,subject) VALUES (%d,17,2,1,1,1,'保留历史')`)
	exec(`INSERT INTO imap_sync_states(account_id,uid_validity,last_uid,updated_at) VALUES (%d,17,2,1)`)
	exec(`INSERT INTO imap_seen_tasks(account_id,uid_validity,uid,created_at) VALUES (%d,17,2,1)`)
	p, err := s.Provision(ctx, a.ID, "@Yuond.TEST.", "HME46")
	if err != nil {
		t.Fatal(err)
	}
	if p.Address != "hme46@yuond.test" || p.Status != "provisioned" || p.Version == "" {
		t.Fatal("provision contract")
	}
	raw, err := json.Marshal(p)
	if err != nil || strings.Contains(string(raw), "secret") || strings.Contains(string(raw), "password") {
		t.Fatal("HTTP projection leaked credentials")
	}
	stage, err := s.staged(ctx, a.ID, p.Address, p.Version)
	if err != nil || !strings.HasPrefix(stage.secret, "v1.") {
		t.Fatal("expected encrypted staging")
	}
	s.Helper = func(context.Context, Request) (Response, error) { t.Fatal("must reuse stage"); return Response{}, nil }
	if again, err := s.Provision(ctx, a.ID, "yuond.test", "hme46"); err != nil || again != p {
		t.Fatal("reuse", err)
	}
	_, err = s.Provision(ctx, other.ID, "yuond.test", "hme46")
	requireStatus(t, err, 409)
	_, _, err = s.Bind(ctx, a.ID, p.Address, "old")
	requireStatus(t, err, 409)
	_, _, err = s.Bind(ctx, a.ID, "other@yuond.test", p.Version)
	requireStatus(t, err, 409)
	_, err = s.Verification(ctx, a.ID, p.Address, "wrong")
	requireStatus(t, err, 409)
	s.Find = func(ctx context.Context, addr, pw string, since time.Time) (Code, error) {
		if addr != p.Address || pw != "generated-test-secret" || !since.Equal(s.Now().Add(-60*time.Second)) {
			t.Fatalf("unexpected verification target or cutoff")
		}
		return Code{Found: true, Code: "123456", Address: addr}, nil
	}
	if f, err := s.Verification(ctx, a.ID, p.Address, p.Version); err != nil || !f.Found || f.Code != "123456" {
		t.Fatal("verification failed", err)
	}
	s.Login = func(context.Context, string, string) (uint32, error) { return 0, errors.New("fake secret from IMAP") }
	_, _, err = s.Bind(ctx, a.ID, p.Address, p.Version)
	requireStatus(t, err, 502)
	s.Login = func(context.Context, string, string) (uint32, error) { return 17, nil }
	_, _, err = s.Bind(ctx, a.ID, p.Address, p.Version)
	requireStatus(t, err, 409)
	if !errors.Is(err, store.ErrRelayUID) {
		t.Fatal("expected archived UID collision")
	}
	old, err := s.Store.GetAccount(ctx, a.ID)
	if err != nil || old.PasswordCiphertext != a.PasswordCiphertext || old.IMAPHost != a.IMAPHost {
		t.Fatal("account changed after rejected bind")
	}
	check := func(wantCursor int) {
		t.Helper()
		var messages, synced, seen int
		if err := db.QueryRow(`SELECT (SELECT count(*) FROM archived_messages WHERE subject='保留历史'),(SELECT count(*) FROM imap_sync_states),(SELECT count(*) FROM imap_seen_tasks)`).Scan(&messages, &synced, &seen); err != nil || messages != 1 || synced != wantCursor || seen != wantCursor {
			t.Fatalf("archive=%d cursor=%d seen=%d err=%v", messages, synced, seen, err)
		}
	}
	check(1)
	s.Login = func(context.Context, string, string) (uint32, error) { return 18, nil }
	// Simulate local cleanup failing after authoritative PG commit.
	if _, err = s.State.Exec(`CREATE TRIGGER block_cleanup BEFORE DELETE ON staged_maddy_relays BEGIN SELECT RAISE(ABORT,'test');END;`); err != nil {
		t.Fatal(err)
	}
	bound, updated, err := s.Bind(ctx, a.ID, p.Address, p.Version)
	if err != nil || !updated || bound != p.Target {
		t.Fatalf("bind failed %v", err)
	}
	check(0)
	fresh, err := s.Store.GetAccount(ctx, a.ID)
	if err != nil || fresh.IMAPUsername != p.Address || fresh.PasswordCiphertext != stage.secret || fresh.LastSyncStatus != "pending" {
		t.Fatal("binding state invalid", err)
	}
	if _, err = s.State.Exec("DROP TRIGGER block_cleanup"); err != nil {
		t.Fatal(err)
	}
	exec(`INSERT INTO imap_sync_states(account_id,uid_validity,last_uid,updated_at) VALUES (%d,18,5,1)`)
	exec(`INSERT INTO imap_seen_tasks(account_id,uid_validity,uid,created_at) VALUES (%d,18,5,1)`)
	s.Login = func(context.Context, string, string) (uint32, error) {
		t.Fatal("reconciliation should not replay login")
		return 0, nil
	}
	for range 2 {
		if b, updated, err := s.Bind(ctx, a.ID, p.Address, p.Version); err != nil || updated || b != bound {
			t.Fatal("retry not idempotent", err)
		}
	}
	check(1)
	if _, err = s.staged(ctx, a.ID, p.Address, p.Version); !errors.Is(err, sql.ErrNoRows) {
		t.Fatal("stale stage not removed", err)
	}
	if b, err := s.Provision(ctx, a.ID, "yuond.test", "hme46"); err != nil || b.Status != "already_bound" || b.Version != "" {
		t.Fatal("already bound projection", err)
	}
	_, err = s.Provision(ctx, other.ID, "yuond.test", "hme46")
	requireStatus(t, err, 409)
}

func TestRelayReservationConcurrency(t *testing.T) {
	s := testService(t, ":memory:")
	ctx := t.Context()
	a := createAccount(t, s, "one@icloud.test")
	b := createAccount(t, s, "two@icloud.test")
	var calls atomic.Int32
	entered, release := make(chan struct{}), make(chan struct{})
	s.Helper = func(ctx context.Context, r Request) (Response, error) {
		if calls.Add(1) == 1 {
			close(entered)
			<-release
		}
		return syntheticHelper(ctx, r)
	}
	done := make(chan error, 1)
	go func() { _, err := s.Provision(ctx, a.ID, "yuond.test", "same"); done <- err }()
	select {
	case <-entered:
	case err := <-done:
		t.Fatal(err)
	case <-time.After(3 * time.Second):
		t.Fatal("missing producer")
	}
	_, err := s.Provision(ctx, b.ID, "yuond.test", "same")
	requireStatus(t, err, 409)
	_, err = s.Provision(ctx, a.ID, "yuond.test", "different")
	requireStatus(t, err, 409)
	close(release)
	if err := <-done; err != nil || calls.Load() != 1 {
		t.Fatal("concurrent reservation failed", err)
	}
}

func TestRelayFailuresPreserveReady(t *testing.T) {
	ctx := t.Context()
	s := testService(t, ":memory:")
	a := createAccount(t, s, "one@icloud.test")
	p, err := s.Provision(ctx, a.ID, "yuond.test", "first")
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		response Response
		err      error
		status   int
	}{
		{Response{}, errors.New("failed to send secret"), 503},
		{Response{Error: "failed secret"}, nil, 502},
		{Response{Error: "mailbox_already_exists"}, nil, 409},
		{Response{Error: "domain not configured"}, nil, 400},
		{Response{OK: true, Address: "malformed@yuond.test", Password: "secret"}, nil, 502},
	} {
		s.Helper = func(context.Context, Request) (Response, error) { return tc.response, tc.err }
		_, err := s.Provision(ctx, a.ID, "yuond.test", "second")
		requireStatus(t, err, tc.status)
		if _, err = s.staged(ctx, a.ID, p.Address, p.Version); err != nil {
			t.Fatal(err)
		}
		if _, err = s.staged(ctx, a.ID, "second@yuond.test", ""); !errors.Is(err, sql.ErrNoRows) {
			t.Fatal("leaked reservation")
		}
	}
	stale, err := s.reserve(ctx, a.ID, "second@yuond.test")
	if err != nil {
		t.Fatal(err)
	}
	s.Now = func() time.Time { return time.Unix(1_800_000_121, 0) }
	s.Helper = syntheticHelper
	next, err := s.Provision(ctx, a.ID, "yuond.test", "second")
	if err != nil || next.Version == stale.version {
		t.Fatal("stale lease not reclaimed", err)
	}
	s.clear(ctx, stale)
	if _, err = s.staged(ctx, a.ID, next.Address, next.Version); err != nil {
		t.Fatal("stale callback cleared new lease")
	}
}

func TestRelayLostHelperResponse(t *testing.T) {
	s := testService(t, ":memory:")
	a := createAccount(t, s, "original@example.test")
	b := createAccount(t, s, "other@example.test")
	ctx := t.Context()
	const pending = "pending-fake-secret"
	s.Helper = func(ctx context.Context, r Request) (Response, error) {
		if !r.StageFirst || r.onPrepare == nil {
			t.Fatal("no encryption receipt")
		}
		if err := r.onPrepare(ctx, pending); err != nil {
			t.Fatal(err)
		}
		return Response{}, errors.New("lost response after host commit")
	}
	_, err := s.Provision(ctx, a.ID, "yuond.test", "pending")
	requireStatus(t, err, 503)
	stale, err := scanStage(s.State.QueryRow(fields+"WHERE account_id=?", a.ID))
	if err != nil || !strings.HasPrefix(stale.secret, "v1.") || stale.state != "provisioning" {
		t.Fatal("lost response must leave encrypted candidate", err)
	}
	_, err = s.Provision(ctx, a.ID, "yuond.test", "pending")
	requireStatus(t, err, 409)
	s.Now = func() time.Time { return time.Unix(1_800_000_121, 0) }
	_, err = s.Provision(ctx, b.ID, "yuond.test", "pending")
	requireStatus(t, err, 409)
	s.Helper = func(context.Context, Request) (Response, error) {
		t.Fatal("host must not re-provision")
		return Response{}, nil
	}
	s.Login = func(_ context.Context, address, pw string) (uint32, error) {
		if address != "pending@yuond.test" || pw != pending {
			t.Fatal("wrong recovery credential")
		}
		return 19, nil
	}
	p, err := s.Provision(ctx, a.ID, "yuond.test", "pending")
	if err != nil || p.Status != "provisioned" || p.Version == stale.version {
		t.Fatal("failed to reconcile", err)
	}
	if _, err = s.complete(ctx, stale, stale.secret); !errors.Is(err, changed) {
		t.Fatal("stale acknowledgement overwrote current version")
	}
	if _, updated, err := s.Bind(ctx, a.ID, p.Address, p.Version); err != nil || !updated {
		t.Fatal("binding recovered credential", err)
	}
}

func TestRelayStageReceipt(t *testing.T) {
	cfg := Config{Port: 993, SNI: "imap.test"}
	const candidate = "synthetic-secret"
	for _, early := range []bool{true, false} {
		client, peer := net.Pipe()
		client.SetDeadline(time.Now().Add(3 * time.Second))
		peer.SetDeadline(time.Now().Add(3 * time.Second))
		sent := make(chan error, 1)
		go func() {
			defer peer.Close()
			dec := json.NewDecoder(peer)
			enc := json.NewEncoder(peer)
			var request Request
			if err := dec.Decode(&request); err != nil || !request.StageFirst {
				sent <- errors.New("invalid request")
				return
			}
			result := Response{Address: "hme@example.test", Port: 993, Host: "imap.test", Password: candidate}
			if !early {
				result.Preparing = true
				if err := enc.Encode(result); err != nil {
					sent <- err
					return
				}
				var receipt map[string]bool
				if err := dec.Decode(&receipt); err != nil || !receipt["staged"] {
					sent <- errors.New("missing receipt")
					return
				}
				result.Preparing = false
				result.Password = ""
			}
			result.OK = true
			sent <- enc.Encode(result)
		}()
		prepared := false
		request := Request{Action: "provision_relay_mailbox", LocalPart: "hme", Domain: "example.test", StageFirst: true, onPrepare: func(_ context.Context, pw string) error {
			prepared = pw == candidate
			return nil
		}}
		r, err := cfg.exchange(t.Context(), client, request)
		client.Close()
		if err != nil || !r.OK || r.Password != candidate || prepared == early {
			t.Fatal("receipt compatibility error", err)
		}
		if err = <-sent; err != nil {
			t.Fatal(err)
		}
	}
}

func TestRelayRejectsConcurrentMutation(t *testing.T) {
	s := testService(t, ":memory:")
	ctx := t.Context()
	a := createAccount(t, s, "test@example.test")
	p, err := s.Provision(ctx, a.ID, "yuond.test", "primary")
	if err != nil {
		t.Fatal(err)
	}
	s.Login = func(ctx context.Context, addr, pw string) (uint32, error) {
		a.Name = "Changed elsewhere"
		_, err := s.Store.UpdateAccount(ctx, a)
		return 44, err
	}
	_, _, err = s.Bind(ctx, a.ID, p.Address, p.Version)
	if !errors.Is(err, store.ErrRelayChanged) {
		t.Fatal("unexpected stale snapshot result", err)
	}
	cur, err := s.Store.GetAccount(ctx, a.ID)
	if err != nil || cur.Name != a.Name || cur.IMAPUsername != a.IMAPUsername {
		t.Fatal("overwrote concurrent change")
	}
	if _, err := s.staged(ctx, a.ID, p.Address, p.Version); err != nil {
		t.Fatal("lost prepared credential", err)
	}
}

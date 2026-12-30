package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"

	"icloud-api/internal/publicimap"
	"icloud-api/internal/store"
	"icloud-api/internal/testedge"
	"icloud-api/internal/testpg"
)

// Use only disposable state, TLS and loopback listeners. The test neither
// reads existing accounts nor contacts any configured IMAP host.
func localMaddy(t *testing.T) (*imapclient.Client, string, string, string) {
	t.Helper()
	bin := os.Getenv("MADDY_BIN")
	if bin == "" {
		t.Skip("set MADDY_BIN to an absolute path to Maddy 0.9.8")
	}
	if !filepath.IsAbs(bin) {
		t.Fatal("MADDY_BIN must be absolute")
	}
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	dir, err := os.MkdirTemp("/tmp", "prune-")
	must(err)
	t.Cleanup(func() { os.RemoveAll(dir) })
	for _, name := range []string{"run", "state"} {
		must(os.Mkdir(filepath.Join(dir, name), 0700))
	}
	addrs := testedge.Addrs(t, 2)
	cert, key := dir+"/cert.pem", dir+"/key.pem"
	_, _, err = publicimap.LoadOrCreateTLSConfig(cert, key, "127.0.0.1", true)
	must(err)
	original, err := os.ReadFile("../../../maddy/maddy.conf")
	must(err)
	cfg := "state_dir " + dir + "/state\nruntime_dir " + dir + "/run\n" + strings.NewReplacer(
		"/data/tls/fullchain.pem", cert, "/data/tls/privkey.pem", key,
		"0.0.0.0:25", addrs[0], "0.0.0.0:993", addrs[1]).Replace(string(original))
	if strings.Contains(cfg, "0.0.0.0") || strings.Contains(cfg, "/data/") || strings.Count(cfg, "127.0.0.1:") != 2 {
		t.Fatal("unsafe Maddy test config")
	}
	must(os.WriteFile(dir+"/maddy.conf", []byte(cfg), 0600))
	command := func(args ...string) *exec.Cmd {
		cmd := exec.CommandContext(t.Context(), bin, append([]string{"--config", dir + "/maddy.conf"}, args...)...)
		cmd.Dir = dir
		cmd.Env = []string{"HOME=" + dir, "TMPDIR=" + dir, "PATH=/usr/bin:/bin"}
		return cmd
	}
	const user = "inbox@yuond.test"
	pass := rand.Text()
	creds := command("creds", "create", user)
	creds.Stdin = strings.NewReader(pass + "\n")
	must(creds.Run())
	must(command("imap-acct", "create", user).Run())
	server := command("run")
	must(server.Start())
	t.Cleanup(func() {
		server.Process.Kill()
		server.Wait()
	})
	pem, err := os.ReadFile(cert)
	must(err)
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(pem) {
		t.Fatal("missing test CA")
	}
	var conn *tls.Conn
	dialer := &net.Dialer{Timeout: 2 * time.Second}
	deadline := time.Now().Add(8 * time.Second)
	for {
		conn, err = tls.DialWithDialer(dialer, "tcp4", addrs[1], &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12})
		if err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal(err)
		}
		time.Sleep(50 * time.Millisecond)
	}
	c := imapclient.New(exactConn{conn}, nil)
	t.Cleanup(func() { c.Close() })
	must(c.Login(user, pass).Wait())
	_, port, err := net.SplitHostPort(addrs[1])
	must(err)
	return c, cert, port, pass
}

func seedMaddy(t *testing.T, c *imapclient.Client) (uint32, []string) {
	t.Helper()
	var messages []string
	if c.Caps().Has(imap.CapUIDPlus) || !c.Caps().Has(imap.CapMove) {
		t.Fatal("expected Maddy without UIDPLUS and with MOVE")
	}
	now := time.Now().UTC()
	for _, day := range []int{5, 5, 5, 5, 0} {
		date := now.AddDate(0, 0, -day)
		data := "Subject: " + rand.Text() + "\r\n\r\nhello\r\n"
		messages = append(messages, data)
		cmd := c.Append("INBOX", int64(len(data)), &imap.AppendOptions{Time: date})
		if _, err := cmd.Write([]byte(data)); err != nil {
			t.Fatal(err)
		}
		if err := cmd.Close(); err != nil {
			t.Fatal(err)
		}
		if _, err := cmd.Wait(); err != nil {
			t.Fatal(err)
		}
	}
	box, err := c.Select("INBOX", nil).Wait()
	if err != nil || box.UIDValidity == 0 || box.NumMessages != 5 {
		t.Fatal("invalid test INBOX", err)
	}
	if err := mark(c, imap.UIDSetNum(1)); err != nil {
		t.Fatal(err)
	}
	return box.UIDValidity, messages
}

func TestMaddyPrune(t *testing.T) {
	c, _, _, _ := localMaddy(t)
	uv, _ := seedMaddy(t, c)
	now := time.Now().UTC()
	assertUIDs := func(want string) {
		t.Helper()
		all, err := uidSearch(c, &imap.SearchCriteria{})
		if err != nil || all.String() != want {
			t.Fatalf("INBOX %v, want %s: %v", all, want, err)
		}
		deleted, err := uidSearch(c, &imap.SearchCriteria{Flag: []imap.Flag{imap.FlagDeleted}})
		if err != nil || deleted.String() != "1" {
			t.Fatalf("unrelated deleted UID lost: %v %v", deleted, err)
		}
	}
	verify := func(_ context.Context, validity uint32, _ []imap.UID) (proof, error) {
		if validity != uv {
			return proof{}, errChanged
		}
		return proof{cursor: 5, archived: map[imap.UID]bool{2: true, 4: true, 5: true}, blocked: map[imap.UID]bool{4: true}}, nil
	}
	p := policy{batch: 200, before: now.AddDate(0, 0, -3), dry: true}
	before, err := prune(t.Context(), c, p, verify)
	if err != nil || before.matched != 1 || before.retained != 3 || before.deleted != 0 {
		t.Fatalf("dry run: %+v %v", before, err)
	}
	assertUIDs("1:5")
	p.dry = false
	after, err := prune(t.Context(), c, p, verify)
	if err != nil || after.deleted != 1 || after.retained != 3 {
		t.Fatalf("apply: %+v %v", after, err)
	}
	assertUIDs("1,3:5")

	// If the archive changes between MOVE and DELETE, keep the private folder
	// and refuse further cleanup until it is explicitly reviewed.
	checks := 0
	changing := func(_ context.Context, validity uint32, _ []imap.UID) (proof, error) {
		checks++
		return proof{cursor: 5, archived: map[imap.UID]bool{3: checks == 1}}, nil
	}
	partial, err := prune(t.Context(), c, p, changing)
	if !errors.Is(err, errStage) || partial.deleted != 0 || checks != 2 {
		t.Fatalf("missing quarantine %+v %v", partial, err)
	}
	stages, err := c.List("", stagingPrefix+"*", nil).Collect()
	if err != nil || len(stages) != 1 {
		t.Fatalf("staging folder lost %v", err)
	}
	status, err := c.Status(stages[0].Mailbox, &imap.StatusOptions{NumMessages: true}).Wait()
	if err != nil || status.NumMessages == nil || *status.NumMessages != 1 {
		t.Fatalf("staged mail lost %v", err)
	}
	if _, err := prune(t.Context(), c, p, verify); !errors.Is(err, errStage) {
		t.Fatal("resumed with outstanding quarantine")
	}
	assertUIDs("1,4:5")
}

// Exercise the shipped binary, including discovery, server TLS verification,
// read-only PostgreSQL access, archive hashing, and native Maddy MOVE.
func TestMaddyPruneScheduled(t *testing.T) {
	if os.Getenv("ICLOUD_API_PRUNE_PG_TEST") != "true" {
		t.Skip("set ICLOUD_API_PRUNE_PG_TEST=true with PostgreSQL on PATH")
	}
	ctx := t.Context()
	c, cert, port, pass := localMaddy(t)
	uv, messages := seedMaddy(t, c)
	// testpg isolates HOME. Build first so the Go module cache remains outside the database sandbox.
	dir := t.TempDir()
	bin := filepath.Join(dir, "mail-prune")
	if out, err := exec.CommandContext(ctx, "go", "build", "-o", bin, ".").CombinedOutput(); err != nil {
		t.Fatalf("build: %v %s", err, out)
	}
	dsn := testpg.Start(t) + "postgres?sslmode=disable"
	db, err := store.OpenContext(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	sql := func(q string, args ...any) {
		t.Helper()
		if _, err := db.DB().ExecContext(ctx, q, args...); err != nil {
			t.Fatal(err)
		}
	}
	const user = "inbox@yuond.test"
	sql(`INSERT INTO accounts (id,name,email,imap_host,imap_port,imap_username,password_ciphertext,enabled,last_sync_status,last_synced_at,created_at,updated_at)
 VALUES(1,'test',$1::text,'127.0.0.1',$2::text::integer,$1::text,'',true,'ok',1,1,1)`, user, port)
	sql(`INSERT INTO imap_sync_states VALUES(1,$1,5,1)`, int64(uv))
	sql(`INSERT INTO aliases(id,account_id,address,api_key_hash,api_key_prefix,created_at,updated_at)
 VALUES(1,1,'test@example.test',decode(repeat('cd',32),'hex'),'a',1,1)`)
	for _, uid := range []int{2, 4, 5} {
		path := fmt.Sprintf("account-1/uidv-%d/uid-%d.eml", uv, uid)
		full := filepath.Join(dir, path)
		if err := os.MkdirAll(filepath.Dir(full), 0700); err != nil {
			t.Fatal(err)
		}
		raw := messages[uid-1]
		fixture(t, full, raw)
		sql(`INSERT INTO archived_messages(account_id,uid_validity,upstream_uid,content_state,content_path,content_bytes,content_sha256,created_at,internal_date,synced_at)
 VALUES(1,$1,$2,'available',$3,$4,$5,1,1,1)`, int64(uv), uid, path, len(raw), fmt.Sprintf("%x", sha256.Sum256([]byte(raw))))
	}
	sql(`INSERT INTO alias_messages(alias_id,message_id,mailbox_uid,created_at)
 SELECT 1,id,upstream_uid,1 FROM archived_messages`)
	sql(`INSERT INTO mail_delivery_gaps VALUES(1,$1,4,'recipient_conflict',1)`, int64(uv))
	run := func(dry bool, expect, want string) {
		t.Helper()
		cmd := exec.CommandContext(ctx, bin, "--inventory-stdin", "--days", "3")
		if dry {
			cmd.Args = append(cmd.Args, "--dry-run")
		}
		cmd.Env = []string{"ICLOUD_API_DATABASE_URL=" + dsn, "ICLOUD_API_MAIL_CONTENT_DIR=" + dir,
			"ICLOUD_API_MASTER_KEY=" + strings.Repeat("00", 32), "SSL_CERT_FILE=" + cert,
			"MADDY_IMAP_HOST=127.0.0.1", "MADDY_IMAP_SNI=127.0.0.1", "MADDY_IMAP_PORT=" + port, "MADDY_IMAP_PASSWORD=" + pass}
		cmd.Stdin = strings.NewReader(user + "\nunconfigured@yuond.test\n")
		out, err := cmd.CombinedOutput()
		log := string(out)
		if strings.Contains(log, user) || strings.Contains(log, pass) {
			t.Fatal("credentials in output")
		}
		if err != nil || !strings.Contains(log, "protected: retained=3 staged=0 unmapped=1 authenticated=1") || !strings.Contains(log, "total: "+expect) ||
			!strings.Contains(log, "skipped=0 failed=0") {
			t.Fatalf("unexpected result %v %s", err, out)
		}
		if _, err := c.Select("INBOX", nil).Wait(); err != nil {
			t.Fatal(err)
		}
		set, err := uidSearch(c, &imap.SearchCriteria{})
		if err != nil || set.String() != want {
			t.Fatalf("remaining %v want %s %v", set, want, err)
		}
	}
	run(true, "matched=1 deleted=0", "1:5")
	run(false, "matched=1 deleted=1", "1,3:5")
	run(false, "matched=0 deleted=0", "1,3:5")
}

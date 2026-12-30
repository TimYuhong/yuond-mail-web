package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"database/sql"
	"encoding/json"
	"fmt"
	"net"
	"net/smtp"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"

	"icloud-api/internal/publicimap"
	"icloud-api/internal/testedge"
)

const oldRelease79 = "f7f6a75a4390eb836fc2074fb2cb7339c1439b5c"
const address79 = "lab@yuond.test"

type maddy79 struct {
	smtp, imap, cert, password string
	outage                     func(func())
}

func must79(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

// Bind only the two ports from our own checked-in receive-only template.
// No host configuration, external DNS targets or existing mailboxes are used.
func startMaddy79(t *testing.T, root, tmp string) *maddy79 {
	t.Helper()
	bin := os.Getenv("MADDY_BIN")
	if !filepath.IsAbs(bin) {
		t.Fatal("MADDY_BIN must be an absolute path")
	}
	dir := tmp + "/maddy"
	for _, name := range []string{"", "/run", "/state"} {
		must79(t, os.Mkdir(dir+name, 0700))
	}
	ports := testedge.Addrs(t, 2)
	m := &maddy79{smtp: ports[0], imap: ports[1], cert: dir + "/cert.pem", password: rand.Text()}
	_, _, e := publicimap.LoadOrCreateTLSConfig(m.cert, dir+"/key.pem", "127.0.0.1", true)
	must79(t, e)
	original, e := os.ReadFile(root + "/mail-stack/maddy/maddy.conf")
	must79(t, e)
	cfg := "state_dir " + dir + "/state\nruntime_dir " + dir + "/run\n" + strings.NewReplacer(
		"/data/tls/fullchain.pem", m.cert, "/data/tls/privkey.pem", dir+"/key.pem",
		"0.0.0.0:25", m.smtp, "0.0.0.0:993", m.imap).Replace(string(original))
	if strings.Contains(cfg, "0.0.0.0") || strings.Contains(cfg, "/data/") || strings.Count(cfg, "127.0.0.1:") != 2 {
		t.Fatal("check changed Maddy template before running")
	}
	must79(t, os.WriteFile(dir+"/maddy.conf", []byte(cfg), 0600))
	command := func(args ...string) *exec.Cmd {
		cmd := exec.CommandContext(t.Context(), bin, append([]string{"--config", dir + "/maddy.conf"}, args...)...)
		cmd.Dir = dir
		cmd.Env = []string{"HOME=" + dir, "TMPDIR=" + dir, "PATH=/usr/bin:/bin"}
		return cmd
	}
	out, e := command("version").Output()
	must79(t, e)
	version, _, _ := strings.Cut(string(out), "\n")
	t.Log("Maddy", version)
	for _, args := range [][]string{{"verify-config"}, {"creds", "create", "inbox@yuond.test"}, {"imap-acct", "create", "inbox@yuond.test"}} {
		cmd := command(args...)
		if args[0] == "creds" {
			cmd.Stdin = strings.NewReader(m.password + "\n")
		}
		if e := cmd.Run(); e != nil {
			t.Fatalf("maddy %s: %v", args[0], e)
		}
	}
	proc := command("run")
	// No mailbox contents or authentication material go into the test report.
	must79(t, proc.Start())
	done := make(chan struct{})
	go func() { proc.Wait(); close(done) }()
	t.Cleanup(func() {
		proc.Process.Signal(os.Interrupt)
		select {
		case <-done:
		case <-time.After(3 * time.Second):
			proc.Process.Kill()
			<-done
		}
	})
	for _, a := range []string{m.imap, m.smtp} {
		until := time.Now().Add(8 * time.Second)
		for {
			c, e := net.DialTimeout("tcp4", a, 200*time.Millisecond)
			if e == nil {
				c.Close()
				break
			}
			if time.Now().After(until) {
				t.Fatal("Maddy listener unavailable")
			}
			select {
			case <-done:
				t.Fatal("Maddy exited during startup")
			case <-time.After(30 * time.Millisecond):
			}
		}
	}
	return m
}

func (m *maddy79) deliver(t *testing.T, subject, code string) {
	t.Helper()
	cert, e := os.ReadFile(m.cert)
	must79(t, e)
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(cert) {
		t.Fatal("missing test CA")
	}
	conn, e := net.DialTimeout("tcp4", m.smtp, 4*time.Second)
	must79(t, e)
	defer conn.Close()
	must79(t, conn.SetDeadline(time.Now().Add(12*time.Second)))
	client, e := smtp.NewClient(conn, "127.0.0.1")
	must79(t, e)
	defer client.Close()
	must79(t, client.Hello("lab.yuond.test"))
	must79(t, client.StartTLS(&tls.Config{ServerName: "127.0.0.1", RootCAs: roots, MinVersion: tls.VersionTLS12}))
	must79(t, client.Mail("sender@example.test"))
	must79(t, client.Rcpt(address79))
	body, e := client.Data()
	must79(t, e)
	doc := []string{
		"From: Lab <sender@example.test>", "To: " + address79, "X-Original-To: " + address79,
		"Subject: " + subject, "Message-ID: <" + rand.Text() + "@example.test>", "Date: " + time.Now().UTC().Format(time.RFC1123Z),
		"MIME-Version: 1.0", `Content-Type: multipart/alternative; boundary="yuond-lab"`, "",
		"--yuond-lab", "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: 8bit", "", "登录验证码 " + code,
		"--yuond-lab", "Content-Type: text/html; charset=UTF-8", "Content-Transfer-Encoding: 8bit", "", "<p>登录验证码 <b>" + code + "</b></p>", "--yuond-lab--", "",
	}
	_, e = body.Write([]byte(strings.Join(doc, "\r\n")))
	must79(t, e)
	must79(t, body.Close())
	must79(t, client.Quit())
}

func stop79(t *testing.T, cmd *exec.Cmd) {
	t.Helper()
	must79(t, cmd.Process.Signal(os.Interrupt))
	timer := time.AfterFunc(15*time.Second, func() { cmd.Process.Kill() })
	defer timer.Stop()
	must79(t, cmd.Wait())
}

func (m *maddy79) createMailbox(t *testing.T, api string, call func(string, string, int) []byte) {
	t.Helper()
	_, p, e := net.SplitHostPort(m.imap)
	must79(t, e)
	port, e := strconv.Atoi(p)
	must79(t, e)
	account, e := json.Marshal(map[string]any{"name": "Maddy lab", "mailbox_type": "custom", "email_suffix": "yuond.test", "imap_host": "127.0.0.1", "imap_port": port, "imap_username": "inbox@yuond.test", "imap_password": m.password})
	must79(t, e)
	call(api+"/accounts", string(account), 201)
	call(api+"/accounts/1/aliases", `{"address":"lab@yuond.test","label":"投递验收"}`, 201)
}

func (m *maddy79) exercise(t *testing.T, root, tmp string, db *sql.DB, pg, api string, app *exec.Cmd, call func(string, string, int) []byte, syncNow func() int, boot func(string, string, string) *exec.Cmd) {
	t.Helper()
	mail := api + "/mail-box"
	m.createMailbox(t, api, call)
	sync := func() {
		if status := syncNow(); status != 200 && status != 202 {
			t.Fatalf("sync request: %d", status)
		}
	}
	wait := func(query string, want int) {
		t.Helper()
		ctx, cancel := context.WithTimeout(t.Context(), 18*time.Second)
		defer cancel()
		var count int
		for {
			must79(t, db.QueryRowContext(ctx, query).Scan(&count))
			if count == want {
				return
			}
			select {
			case <-ctx.Done():
				var status, detail string
				db.QueryRow("SELECT last_sync_status,COALESCE(last_sync_error,'') FROM accounts WHERE id=1").Scan(&status, &detail)
				t.Fatalf("sync deadline: %d/%d %s %s", count, want, status, strings.ReplaceAll(detail, m.password, "[hidden]"))
			case <-time.After(50 * time.Millisecond):
			}
		}
	}
	// First sync pins UIDVALIDITY and the current head. Deliver after that
	// barrier so a newly connected mailbox does not import older messages.
	sync()
	wait("SELECT count(*) FROM imap_sync_states WHERE account_id=1", 1)
	for idx, code := range []string{"582174", "162793"} {
		start := time.Now()
		send := func() { m.deliver(t, fmt.Sprintf("Yuond test %d", idx+1), code) }
		if idx == 1 {
			m.outage(send)
		} else {
			send()
		}
		sync()
		wait("SELECT count(*) FROM alias_messages WHERE alias_id=1", idx+1)
		t.Logf("STARTTLS → IMAPS → archived delivery %d in %s", idx+1, time.Since(start))
	}
	wait("SELECT count(*) FROM mail_events WHERE kind='insert' AND processed", 2)
	var id int64
	must79(t, db.QueryRow("SELECT id FROM archived_messages WHERE subject='Yuond test 1'").Scan(&id))
	detail := fmt.Sprintf("%s/messages/%d", mail, id)
	check := func() {
		t.Helper()
		inbox := call(mail+"/inbox", "", 200)
		for _, s := range []string{"Yuond test 1", "Yuond test 2", address79} {
			if !bytes.Contains(inbox, []byte(s)) {
				t.Fatal("missing delivery " + s)
			}
		}
		var r struct {
			Text, OTP string
			HasHTML   bool `json:"has_html"`
		}
		must79(t, json.Unmarshal(call(detail+"?address="+address79, "", 200), &r))
		if !strings.Contains(r.Text, "登录验证码") || r.OTP != "582174" || !r.HasHTML {
			t.Fatalf("text=%v otp=%v html=%v", strings.Contains(r.Text, "登录验证码"), r.OTP == "582174", r.HasHTML)
		}
		if !bytes.Contains(call(detail+"/html?address="+address79, "", 200), []byte("582174")) {
			t.Fatal("HTML reader lost code")
		}
	}
	check()
	call(mail+"/vault", `{"alias_id":1,"note":"恢复演练"}`, 200)
	verify := func(want int) {
		// Check the receipt BEFORE opening the restored message could mark it.
		var page struct {
			Items []struct {
				ID     int64
				Unread bool
				Vault  bool `json:"is_vaulted"`
			}
		}
		must79(t, json.Unmarshal(call(mail+"/inbox", "", 200), &page))
		if len(page.Items) != want {
			t.Fatal("unexpected inbox cardinality")
		}
		for _, item := range page.Items {
			if !item.Vault || item.Unread == (item.ID == id) {
				t.Fatal("WAL state did not survive")
			}
		}
		if !bytes.Contains(call(mail+"/vault", "", 200), []byte("恢复演练")) {
			t.Fatal("missing note")
		}
		check()
	}
	checker := tmp + "/mail-check"
	buildDrill(t, root+"/mail-stack/icloud-api", checker, "./cmd/mail-check")
	gate := func(name, path string) {
		cmd := exec.CommandContext(t.Context(), checker)
		cmd.Env = []string{"ICLOUD_API_DATABASE_URL=" + pg + name + "?sslmode=disable", "ICLOUD_API_INBOX_STATE_PATH=" + path}
		out, err := cmd.Output()
		var report struct {
			OK       bool
			Failure  string
			Duration int64 `json:"duration_ms"`
			Aliases  int   `json:"sampled_aliases"`
			Vault    int   `json:"sampled_vault"`
		}
		if json.Unmarshal(out, &report) != nil || err != nil || !report.OK || report.Aliases != 1 || report.Vault != 1 {
			t.Fatalf("mail-check: %s (%v)", report.Failure, err)
		}
		t.Logf("mail-check passed in %d ms", report.Duration)
	}
	verify(2)
	gate("postgres", tmp+"/state/reads.db")
	const cursor = "SELECT last_uid FROM imap_sync_states WHERE account_id=1"
	wait(cursor, 2)
	stop79(t, app)
	restored, dbName, old := recovery79(t, root, tmp)
	restoredDB, e := sql.Open("pgx", pg+dbName+"?sslmode=disable")
	must79(t, e)
	defer restoredDB.Close()
	db = restoredDB
	app = boot(restored, dbName, "")
	verify(2)
	gate(dbName, restored+"/mail-viewer-reads.db")
	wait(cursor, 2)
	stop79(t, app)
	app = boot(restored, dbName, old)
	verify(2)
	// A readable snapshot alone doesn't establish that restored credentials
	// and IMAP cursors work for the next message on the older binary.
	start := time.Now()
	m.deliver(t, "Yuond test 3", "371862")
	sync()
	wait(cursor, 3)
	wait("SELECT count(*) FROM alias_messages WHERE alias_id=1", 3)
	t.Log("post-rollback delivery", time.Since(start))
	wait("SELECT count(*) FROM mail_events WHERE kind='insert' AND processed", 3)
	verify(3)
	var newID int64
	must79(t, db.QueryRow("SELECT id FROM archived_messages WHERE subject='Yuond test 3'").Scan(&newID))
	var receipt struct{ OTP string }
	must79(t, json.Unmarshal(call(fmt.Sprintf("%s/messages/%d?address=%s", mail, newID, address79), "", 200), &receipt))
	if receipt.OTP != "371862" {
		t.Fatal("post-rollback OTP mismatch")
	}
	gate(dbName, restored+"/mail-viewer-reads.db")
	stop79(t, app)
	t.Log("verified authenticated inbox, OTP, UTF-8 text, HTML, read flags and vault after rollback")

}

func buildDrill(t *testing.T, dir, dest, pkg string) {
	t.Helper()
	cmd := exec.CommandContext(t.Context(), "go", "build", "-buildvcs=false", "-mod=readonly", "-trimpath", "-o", dest, pkg)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "CGO_ENABLED=0", "GOPROXY=off")
	if b, e := cmd.CombinedOutput(); e != nil {
		t.Fatalf("build %s: %v %s", pkg, e, b)
	}
}
func recovery79(t *testing.T, root, tmp string) (string, string, string) {
	t.Helper()
	backup := tmp + "/mail-backup"
	buildDrill(t, root+"/mail-stack/icloud-api", backup, "./cmd/mail-backup")
	run := func(label string, args ...string) string {
		before := time.Now()
		c := exec.CommandContext(t.Context(), backup, args...)
		c.Env = append(os.Environ(), "ICLOUD_API_MASTER_KEY=", "TMPDIR="+tmp)
		b, e := c.CombinedOutput()
		if e != nil {
			t.Fatalf("%s: %v %s", label, e, b)
		}
		t.Log(label, time.Since(before))
		return string(b)
	}
	receipt := run("backup", "-pg-local", "-out", tmp+"/sets", "-state", tmp+"/state/reads.db", "-keys", tmp+"/keys", "-archive", tmp+"/archive")
	digest := regexp.MustCompile(`manifest-sha256=([a-f0-9]{64})`).FindStringSubmatch(receipt)
	sets, e := filepath.Glob(tmp + "/sets/*.set")
	must79(t, e)
	if len(digest) != 2 || len(sets) != 1 {
		t.Fatal("invalid backup receipt")
	}
	run("verify", "-verify", sets[0], "-digest", digest[1])
	target := tmp + "/restored"
	name := "yuond_restore_delivery"
	run("restore", "-pg-local", "-restore", sets[0], "-target", target, "-restore-db", name, "-digest", digest[1])
	old := tmp + "/previous"
	must79(t, os.Mkdir(old, 0700))
	ref := "d58b9a62ad26414f3553e8cc9fe4e9da790170b7"
	if os.Getenv("YUOND_ROLLBACK_V78") == "true" {
		ref = oldRelease79
	}
	t.Log("rollback target", ref[:7])
	cmd := exec.CommandContext(t.Context(), "git", "archive", ref+":mail-stack/icloud-api")
	cmd.Dir = root
	snapshot, e := cmd.Output()
	if e != nil {
		t.Fatal("rollback source unavailable in local Git history")
	}
	extract := exec.CommandContext(t.Context(), "tar", "-xf", "-", "-C", old)
	extract.Stdin = bytes.NewReader(snapshot)
	must79(t, extract.Run())
	buildDrill(t, old, tmp+"/rollback", "./cmd/icloud-api")
	return target, name, tmp + "/rollback"
}

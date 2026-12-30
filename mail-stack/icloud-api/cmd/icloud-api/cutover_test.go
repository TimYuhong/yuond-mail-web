package main

import (
	"bufio"
	"bytes"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/cookiejar"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"icloud-api/internal/testpg"
)

// This opt-in test runs the real entry binary, never a handler fixture or
// external DSN. Nginx serves the two versioned sets of production locations.
func TestCutover(t *testing.T) {
	if os.Getenv("ICLOUD_API_CUTOVER_TEST") != "true" {
		t.Skip("build the public reader, set ICLOUD_API_CUTOVER_TEST=true and NGINX_BIN")
	}
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	root, err := filepath.Abs("../../../..")
	must(err)
	tmp := t.TempDir()
	bin := filepath.Join(tmp, "icloud-api")
	build := exec.Command("go", "build", "-mod=readonly", "-trimpath", "-buildvcs=false", "-o", bin, ".")
	build.Env = append(os.Environ(), "CGO_ENABLED=0")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build: %s", out)
	}
	dsn := testpg.Start(t) + "postgres?sslmode=disable"
	db, err := sql.Open("pgx", dsn)
	must(err)
	defer db.Close()
	port := func() string {
		l, e := net.Listen("tcp4", "127.0.0.1:0")
		must(e)
		defer l.Close()
		return l.Addr().String()
	}
	backend, imap, console, links := port(), port(), port(), port()
	prefix := fmt.Sprintf("%x", []byte(rand.Text()[:16]))
	api := "/" + prefix + "/admin/api/v1"
	mail := api + "/mail-box"
	pass := rand.Text()
	state := tmp + "/state/reads.db"
	must(os.Mkdir(tmp+"/state", 0700))
	must(os.Mkdir(tmp+"/keys", 0700))
	nginx := os.Getenv("NGINX_BIN")
	if nginx == "" {
		nginx = "nginx"
	}
	locations := func(file, start, end string) string {
		raw, e := os.ReadFile(root + "/mail-stack/nginx/" + file + ".conf.example")
		must(e)
		_, s, ok := strings.Cut(string(raw), start)
		if !ok {
			t.Fatal(start)
		}
		s, _, ok = strings.Cut(s, end)
		if !ok {
			t.Fatal(end)
		}
		return strings.ReplaceAll(s, "__ADMIN_PATH__", prefix)
	}
	conf := fmt.Sprintf(`daemon off;master_process off;error_log stderr crit;pid test.pid;
 events { worker_connections 1024; }
 http { access_log off;client_body_temp_path client_temp;proxy_temp_path proxy_temp;
 fastcgi_temp_path fastcgi_temp;uwsgi_temp_path uwsgi_temp;scgi_temp_path scgi_temp;
 upstream backend_icloud_api {server %s;keepalive 32;}
 server {listen %s; # %s
 location / {return 404;} }
 server {listen %s; # %s
 }
 }`, backend, console, locations("console", "# Public client SSE", "# React TimYu"), links, locations("links", "# Root paste/code entry page", "    add_header Strict-Transport"))
	must(os.WriteFile(tmp+"/test.conf", []byte(conf), 0600))
	edge := exec.Command(nginx, "-e", "stderr", "-p", tmp+"/", "-c", "test.conf")
	edge.Stderr = os.Stderr
	must(edge.Start())
	defer func() { edge.Process.Signal(os.Interrupt); edge.Wait() }()

	jar, err := cookiejar.New(nil)
	must(err)
	client := &http.Client{Jar: jar, Timeout: 5 * time.Second, Transport: &http.Transport{}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	defer client.CloseIdleConnections()
	run := func(path string, reject string) *exec.Cmd {
		cmd := exec.Command(bin)
		cmd.Dir = tmp
		cmd.Env = []string{"ICLOUD_API_DATABASE_URL=" + dsn, "ICLOUD_API_MASTER_KEY_FILE=" + tmp + "/keys/master.key", "ICLOUD_API_MAIL_CONTENT_DIR=" + tmp + "/archive", "ICLOUD_API_ADMIN_PATH_FILE=" + tmp + "/keys/admin-path", "ICLOUD_API_ADMIN_PATH=/" + prefix + "/admin", "ICLOUD_API_ADMIN_USER=test-admin", "ICLOUD_API_ADMIN_PASSWORD=" + pass, "ICLOUD_API_ADDR=" + backend, "ICLOUD_API_PUBLIC_IMAP_ADDR=" + imap, "ICLOUD_API_PUBLIC_IMAP_SERVER_NAME=localhost", "ICLOUD_API_VIEWER_OWNER=true", "ICLOUD_API_INIT_EMPTY_STATE=true", "ICLOUD_API_INBOX_STATE_PATH=" + path, "ICLOUD_API_PUBLIC_DIR=" + root + "/dist-reader", "ICLOUD_API_SWAGGER_DIR=" + root + "/mail-stack/icloud-api/swagger-ui", "ICLOUD_API_EVENTS_ENABLED=true", "ICLOUD_API_IDLE_ENABLED=false", "SSE_AUTH_RECHECK_S=0.2", "TMPDIR=" + tmp}
		var stderr bytes.Buffer
		cmd.Stderr = &stderr
		must(cmd.Start())
		t.Cleanup(func() {
			if cmd.ProcessState == nil {
				cmd.Process.Kill()
				cmd.Wait()
			}
		})
		if reject != "" {
			timer := time.AfterFunc(8*time.Second, func() { cmd.Process.Kill() })
			defer timer.Stop()
			if cmd.Wait() == nil || !strings.Contains(stderr.String(), reject) {
				t.Fatalf("missing boot rejection %q: %s", reject, stderr.String())
			}
			return nil
		}
		for deadline := time.Now().Add(8 * time.Second); time.Now().Before(deadline); time.Sleep(40 * time.Millisecond) {
			resp, e := client.Get("http://" + backend + "/healthz")
			if e == nil {
				b, _ := io.ReadAll(resp.Body)
				resp.Body.Close()
				if resp.StatusCode == 200 && bytes.Contains(b, []byte(`"mail_events":true`)) {
					return cmd
				}
			}
		}
		cmd.Process.Kill()
		cmd.Wait()
		t.Fatalf("healthz: %s", stderr.String())
		return nil
	}
	app := run(state, "")
	var csrf string
	request := func(host, path, body string) *http.Request {
		method := "GET"
		if body != "" {
			method = "POST"
		}
		r, e := http.NewRequest(method, "http://"+host+path, strings.NewReader(body))
		must(e)
		r.Host = "console.test"
		if host == links {
			r.Host = "links.test"
		}
		r.Header.Set("Origin", "http://"+r.Host)
		if method == "POST" {
			r.Header.Set("Content-Type", "application/json")
			r.Header.Set("X-CSRF-Token", csrf)
		}
		return r
	}
	call := func(host, path, body string, status int) []byte {
		t.Helper()
		resp, e := client.Do(request(host, path, body))
		must(e)
		defer resp.Body.Close()
		b, e := io.ReadAll(resp.Body)
		must(e)
		if resp.StatusCode != status {
			t.Fatalf("%s: %d want %d", path, resp.StatusCode, status)
		}
		return b
	}
	token := func(b []byte) string {
		var v struct {
			Data struct {
				Token string `json:"csrf_token"`
			}
		}
		must(json.Unmarshal(b, &v))
		if v.Data.Token == "" {
			t.Fatal("missing CSRF token")
		}
		return v.Data.Token
	}
	call(console, mail+"/inbox", "", 401)
	csrf = token(call(console, api+"/auth/csrf", "", 200))
	csrf = token(call(console, api+"/auth/login", fmt.Sprintf(`{"username":"test-admin","password":"%s"}`, pass), 200))
	if csrf != token(call(console, api+"/auth/session", "", 200)) {
		t.Fatal("session mismatch")
	}
	call(links, mail+"/inbox", "", 404)
	for _, host := range []string{links, console} {
		doc := call(host, "/html", "", 200)
		refs := regexp.MustCompile(`/viewer-assets/reader-[a-zA-Z0-9_-]+\.js`).FindAllString(string(doc), -1)
		if len(refs) == 0 {
			t.Fatal("no reader assets")
		}
		for _, ref := range refs {
			if bytes.HasPrefix(bytes.TrimSpace(call(host, ref, "", 200)), []byte("<")) {
				t.Fatal("HTML returned for JS")
			}
		}
		call(host, "/viewer-assets/reader-00000000.js", "", 404)
	}
	call(links, "/", "", 200)
	_, err = db.Exec(`INSERT INTO accounts(id,name,email,imap_host,imap_port,imap_username,password_ciphertext,created_at,updated_at,enabled)
 VALUES(1,'Test','test@example.test','127.0.0.1',1,'test','unused',1,1,true);
 INSERT INTO aliases(id,account_id,address,api_key_hash,api_key_prefix,mailbox_uid_next,created_at,updated_at)
 VALUES(1,1,'box@example.test',sha256(int8send(1)),'unused',2,1,1);
 INSERT INTO archived_messages(id,account_id,uid_validity,upstream_uid,created_at,internal_date,subject,from_json,synced_at)
 VALUES(1,1,1,1,1800000000000000000,1800000000000000000,'验收','[]',1800000000000000000);
 INSERT INTO alias_messages(alias_id,message_id,mailbox_uid,created_at) VALUES(1,1,1,1800000000000000000)`)
	must(err)
	call(console, mail+"/messages/1/read?address=box@example.test", "{}", 204)
	call(console, mail+"/vault", `{"alias_id":1,"note":"切换验收"}`, 200)
	check := func() {
		if !bytes.Contains(call(console, mail+"/vault", "", 200), []byte("切换验收")) {
			t.Fatal("vault lost")
		}
		if !bytes.Contains(call(console, mail+"/inbox", "", 200), []byte("验收")) {
			t.Fatal("inbox lost")
		}
		snap, e := sql.Open("sqlite", "file:"+state+"?mode=ro")
		must(e)
		defer snap.Close()
		var count int
		must(snap.QueryRow("SELECT count(*) FROM read_messages WHERE alias_id=1 AND message_id=1").Scan(&count))
		if count != 1 {
			t.Fatal("read state lost")
		}
	}
	check()
	must(app.Process.Kill())
	app.Wait()
	run(tmp+"/state/missing.db", "nonempty mail store")
	if _, err := os.Stat(tmp + "/state/missing.db"); !os.IsNotExist(err) {
		t.Fatal("missing state replaced")
	}
	app = run(state, "")
	check()
	stream := func() *http.Response {
		resp, e := client.Do(request(console, mail+"/events", ""))
		must(e)
		if resp.StatusCode != 200 {
			t.Fatalf("events: %d", resp.StatusCode)
		}
		scanner := bufio.NewScanner(resp.Body)
		for scanner.Scan() {
			if scanner.Text() == "event: ready" {
				return resp
			}
		}
		t.Fatal("missing SSE ready")
		return nil
	}
	stream().Body.Close()
	seconds, _ := strconv.Atoi(os.Getenv("YUOND_SOAK_SECONDS"))
	routes := []string{"/inbox", "/vault", "/performance", "/unread", "/messages?address=box@example.test"}
	if seconds < 0 || seconds > 8*60 {
		t.Fatal("choose 0–480 seconds")
	}
	var samples []time.Duration
	measure := func() {
		// Optional Linux diagnostics. Never read /proc for any other process.
		dir := fmt.Sprintf("/proc/%d/", app.Process.Pid)
		fds, e := os.ReadDir(dir + "fd")
		if e != nil {
			return
		}
		stats, e := os.ReadFile(dir + "status")
		if e != nil {
			return
		}
		for line := range strings.Lines(string(stats)) {
			if strings.HasPrefix(line, "VmRSS:") {
				t.Logf("after %d requests: fds=%d %s", len(samples), len(fds), strings.TrimSpace(line))
			}
		}
	}
	measure()
	start := time.Now()
	for i := 0; i < len(routes) || time.Since(start) < time.Duration(seconds)*time.Second; i++ {
		before := time.Now()
		call(console, mail+routes[i%len(routes)], "", 200)
		samples = append(samples, time.Since(before))
		if i%5000 == 4999 {
			measure()
		}
		if i%250 == 249 {
			stream().Body.Close()
		}
		time.Sleep(8 * time.Millisecond)
	}
	measure()
	slices.Sort(samples)
	t.Logf("elapsed=%s requests=%d p50=%s p99=%s max=%s", time.Since(start), len(samples), samples[len(samples)/2], samples[len(samples)*99/100], samples[len(samples)-1])
	check()
	resp := stream()
	call(console, api+"/auth/logout", "{}", 204)
	call(console, mail+"/inbox", "", 401)
	_, err = io.Copy(io.Discard, resp.Body)
	resp.Body.Close()
	must(err)
	must(app.Process.Signal(os.Interrupt))
	must(app.Wait())
}

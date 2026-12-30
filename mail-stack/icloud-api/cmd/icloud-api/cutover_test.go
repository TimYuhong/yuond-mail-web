package main

import (
	"bufio"
	"bytes"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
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

	"icloud-api/internal/testedge"
	"icloud-api/internal/testpg"
)

// This opt-in test runs the real entry binary, never a handler fixture or
// external DSN. Nginx serves the two versioned sets of production locations.
func TestCutover(t *testing.T) {
	if os.Getenv("ICLOUD_API_CUTOVER_TEST") != "true" {
		t.Skip("build the public reader, set ICLOUD_API_CUTOVER_TEST=true and NGINX_BIN")
	}
	runCutover(t, cutoverOnly)
}

func TestMaddyDelivery(t *testing.T) {
	if os.Getenv("MADDY_BIN") == "" {
		t.Skip("set MADDY_BIN to the absolute path to Maddy for the isolated delivery and rollback drill")
	}
	runCutover(t, deliveryAndRollback)
}

type cutoverMode int

const (
	cutoverOnly cutoverMode = iota
	deliveryAndRollback
	browserDelivery
	publicDelivery
)

func runCutover(t *testing.T, mode cutoverMode) {
	deliver := mode != cutoverOnly
	browser := mode == browserDelivery || mode == publicDelivery
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	root, err := filepath.Abs("../../../..")
	must(err)
	tmp, err := filepath.Abs(t.TempDir())
	must(err)
	bin := filepath.Join(tmp, "icloud-api")
	build := exec.Command("go", "build", "-mod=readonly", "-trimpath", "-buildvcs=false", "-o", bin, ".")
	build.Env = append(os.Environ(), "CGO_ENABLED=0")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build: %s", out)
	}
	if deliver {
		// Preserve offline build caches before testpg isolates HOME.
		for _, key := range []string{"GOCACHE", "GOMODCACHE"} {
			out, e := exec.CommandContext(t.Context(), "go", "env", key).Output()
			must(e)
			t.Setenv(key, strings.TrimSpace(string(out)))
		}
	}
	pg, crash := testpg.StartWithCrash(t)
	dsn := pg + "postgres?sslmode=disable"
	home := tmp
	var maddy *maddy79
	if deliver {
		maddy = startMaddy79(t, root, tmp)
	}

	db, err := sql.Open("pgx", dsn)
	must(err)
	defer db.Close()
	ports := testedge.Addrs(t, 4)
	backend, imap, console, links := ports[0], ports[1], ports[2], ports[3]
	prefix := fmt.Sprintf("%x", []byte(rand.Text()[:16]))
	api := "/" + prefix + "/admin/api/v1"
	mail := api + "/mail-box"
	pass := rand.Text()
	state := tmp + "/state/reads.db"
	must(os.Mkdir(tmp+"/state", 0700))
	must(os.Mkdir(tmp+"/keys", 0700))
	locations := func(file, start, end string) string {
		return strings.ReplaceAll(testedge.Block(t, root, file, start, end), "__ADMIN_PATH__", prefix)
	}
	adminRoutes := locations("console", "# Public client SSE", "# React TimYu")
	if browser {
		// A random loopback port is part of the browser Origin. Keep the
		// complete authority so the normal same-origin checks still run.
		adminRoutes = strings.ReplaceAll(adminRoutes, "Host $host;", "Host $http_host;")
		assets := locations("console", "    location ^~ /__ADMIN_PATH__/admin/assets/", "    location / {")
		must(os.CopyFS(tmp+"/web", os.DirFS(root+"/dist")))
		adminRoutes += strings.ReplaceAll(assets, "/var/www/html/yuond-mail-web", "web")
	}
	conf := fmt.Sprintf(`upstream backend_icloud_api {server %s;keepalive 32;}
 server {listen %s;
 %s
 location / {return 404;} }
 server {listen %s;
 %s
 }`, backend, console, adminRoutes, links, locations("links", "# Root paste/code entry page", "    add_header Strict-Transport"))
	testedge.Start(t, tmp, console, conf)
	jar, err := cookiejar.New(nil)
	must(err)
	client := &http.Client{Jar: jar, Timeout: 5 * time.Second, Transport: &http.Transport{}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	defer client.CloseIdleConnections()
	run := func(path string, reject string) *exec.Cmd {
		cmd := exec.Command(bin)
		cmd.Dir = tmp
		cmd.Env = []string{"ICLOUD_API_DATABASE_URL=" + dsn, "ICLOUD_API_MASTER_KEY_FILE=" + home + "/keys/master.key", "ICLOUD_API_MAIL_CONTENT_DIR=" + home + "/archive", "ICLOUD_API_ADMIN_PATH_FILE=" + home + "/keys/admin-path", "ICLOUD_API_ADMIN_PATH=/" + prefix + "/admin", "ICLOUD_API_ADMIN_USER=test-admin", "ICLOUD_API_ADDR=" + backend, "ICLOUD_API_PUBLIC_IMAP_ADDR=" + imap, "ICLOUD_API_PUBLIC_IMAP_SERVER_NAME=localhost", "ICLOUD_API_VIEWER_OWNER=true", "ICLOUD_API_INIT_EMPTY_STATE=true", "ICLOUD_API_INBOX_STATE_PATH=" + path, "ICLOUD_API_PUBLIC_DIR=" + root + "/dist-reader", "ICLOUD_API_SWAGGER_DIR=" + root + "/mail-stack/icloud-api/swagger-ui", "ICLOUD_API_EVENTS_ENABLED=true", "ICLOUD_API_IDLE_ENABLED=" + strconv.FormatBool(browser), "SSE_AUTH_RECHECK_S=0.2", "TMPDIR=" + tmp}
		if maddy != nil {
			// Exercise Maddy's real catch-all rewrite. No test-only delivery headers.
			_, port, found := strings.Cut(maddy.imap, ":")
			if !found {
				t.Fatal("missing local IMAP port")
			}
			legacy := bin == tmp+"/rollback"
			cmd.Env = append(cmd.Env, "ICLOUD_API_MADDY_CATCHALL="+strconv.FormatBool(!legacy), "ICLOUD_API_ALLOW_WEAK_RECIPIENT_HEADERS="+strconv.FormatBool(legacy),
				"MADDY_IMAP_HOST=127.0.0.1", "MADDY_IMAP_SNI=127.0.0.1", "MADDY_IMAP_PORT="+port)
			cmd.Path = "/bin/sh"
			cmd.Args = []string{"/bin/sh", root + "/mail-stack/icloud-api/docker/icloud-api-entrypoint.sh"}
			cmd.Env = append(cmd.Env, "PATH=/usr/bin:/bin", "ICLOUD_API_BINARY="+bin, "ICLOUD_API_KEYS_DIR="+home+"/keys", "SSL_CERT_FILE="+maddy.cert, "ICLOUD_API_POLL_INTERVAL=10s")
		} else {
			cmd.Env = append(cmd.Env, "ICLOUD_API_ADMIN_PASSWORD="+pass)
		}
		if browser {
			cmd.Env = append(cmd.Env, "IDLE_DISCOVER_INTERVAL_S=2", "IDLE_ADAPTIVE_SYNC=1")
		}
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
	if deliver {
		secret, e := os.ReadFile(home + "/keys/admin-password")
		must(e)
		pass = strings.TrimSpace(string(secret))
	}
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
	if browser {
		maddy.browser84(t, root, console, links, api, pass, mode == publicDelivery, db, func(path, body string, status int) []byte {
			return call(console, path, body, status)
		})
		stop79(t, app)
		return
	}
	if deliver {
		maddy.outage = func(deliver func()) {
			status := func(path string) int {
				resp, e := client.Get("http://" + backend + path)
				must(e)
				defer resp.Body.Close()
				_, e = io.Copy(io.Discard, resp.Body)
				must(e)
				return resp.StatusCode
			}
			if status("/readyz") != 200 {
				t.Fatal("not ready before crash")
			}
			start := time.Now()
			crash(func() {
				if status("/livez") != 200 || status("/readyz") != 503 {
					t.Fatal("wrong availability during PostgreSQL outage")
				}
				deliver()
			})
			for status("/readyz") != 200 {
				if time.Since(start) > 20*time.Second {
					t.Fatal("API did not recover after PostgreSQL restart")
				}
				time.Sleep(50 * time.Millisecond)
			}
			t.Log("PG crash, mail accepted during outage, WAL recovery and readiness restored in", time.Since(start))
		}
		maddy.exercise(t, root, tmp, db, pg, api, app, func(path, body string, want int) []byte { return call(console, path, body, want) }, func() int {
			resp, e := client.Do(request(console, api+"/accounts/1/sync", "{}"))
			must(e)
			defer resp.Body.Close()
			_, e = io.Copy(io.Discard, resp.Body)
			must(e)
			return resp.StatusCode
		}, func(restored, dbName, binary string) *exec.Cmd {
			home = restored
			dsn = pg + dbName + "?sslmode=disable"
			if binary != "" {
				bin = binary
			}
			return run(restored+"/mail-viewer-reads.db", "")
		})
		return
	}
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

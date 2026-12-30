package testedge

import (
	"bytes"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"
)

// Use the production static locations without the system MIME mappings.
// A hostile site-wide SPA fallback and cached errors must not turn a missing
// chunk into a successful HTML response or hide a later successful upload.
func TestConsoleStatic(t *testing.T) {
	if os.Getenv("NGINX_BIN") == "" && os.Getenv("YUOND_LAB") != "true" {
		t.Skip("set NGINX_BIN to verify dist")
	}
	must := func(e error) {
		t.Helper()
		if e != nil {
			t.Fatal(e)
		}
	}
	root, e := filepath.Abs("../../../..")
	must(e)
	dir := t.TempDir()
	web := dir + "/web"
	dist := root + "/dist"
	if custom := os.Getenv("YUOND_DIST"); custom != "" {
		dist, e = filepath.Abs(custom)
		must(e)
	}
	addr := Addr(t)
	const admin = "/console-test/admin"
	base := "http://" + addr + admin
	block := Block(t, root, "console", "    location ^~ /__ADMIN_PATH__/admin/assets/", "    location / {")
	block = strings.NewReplacer("/__ADMIN_PATH__/admin", admin, "/var/www/html/yuond-mail-web", "web").Replace(block)
	_, err := os.Stat(dist + "/console-release.json")
	if err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
	sealed := err == nil
	if sealed {
		must(os.Mkdir(web, 0700))
		must(os.WriteFile(web+"/index.html", []byte("<html>old entry</html>"), 0600))
	} else {
		must(os.CopyFS(web, os.DirFS(dist)))
	}
	Start(t, dir, addr, fmt.Sprintf(`default_type application/octet-stream;
 open_file_cache max=512 inactive=1m;open_file_cache_errors on;open_file_cache_valid 1m;
 server {listen %s;
 error_page 404 =200 /fallback.html;
 location = /fallback.html {default_type text/html;return 200 "<html>fallback</html>";}
 %s
 location / {return 404;}
 }`, addr, block))
	read := func(path string) []byte { t.Helper(); b, e := os.ReadFile(path); must(e); return b }
	if sealed {
		cmd := exec.Command("node", root+"/scripts/console-release.mjs", "publish", dist, web, "--verify-base", base+"/")
		if out, e := cmd.CombinedOutput(); e != nil {
			t.Fatalf("publish: %v %s", e, out)
		}
		if !bytes.Equal(read(web+"/index.html"), read(dist+"/index.html")) {
			t.Fatal("publish changed index")
		}
	}
	client := http.Client{Timeout: 4 * time.Second, Transport: &http.Transport{DisableKeepAlives: true}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	type answer struct {
		header      http.Header
		mime, cache string
		body        []byte
	}
	get := func(path string, status int, h http.Header) answer {
		t.Helper()
		req, e := http.NewRequest("GET", base+path, nil)
		must(e)
		if h != nil {
			req.Header = h.Clone()
		}
		resp, e := client.Do(req)
		must(e)
		defer resp.Body.Close()
		if resp.StatusCode != status {
			t.Fatalf("%s: %d want %d", path, resp.StatusCode, status)
		}
		b, e := io.ReadAll(resp.Body)
		must(e)
		kind, _, _ := mime.ParseMediaType(resp.Header.Get("Content-Type"))
		return answer{resp.Header, kind, strings.ToLower(strings.Join(resp.Header.Values("Cache-Control"), ",")), b}
	}
	missing := func(path string) {
		r := get(path, 404, nil)
		if !strings.Contains(r.cache, "no-store") || strings.Contains(r.cache, "immutable") || r.mime == "text/html" || bytes.Contains(bytes.ToLower(r.body), []byte("<html")) {
			t.Fatalf("fallback or cacheable missing file %s", path)
		}
	}
	asset := func(name, query string) {
		r := get("/assets/"+name+query, 200, nil)
		ok := r.mime == "text/css"
		if strings.HasSuffix(name, ".js") {
			ok = r.mime == "application/javascript" || r.mime == "text/javascript"
		}
		if !ok || !strings.Contains(r.cache, "immutable") || strings.Contains(r.cache, "no-store") || !bytes.Equal(r.body, read(web+"/assets/"+name)) {
			t.Fatalf("stale asset, MIME or cache error: %s", name)
		}
	}
	for _, q := range []string{"", "?v=2&x=1"} {
		u, e := url.Parse(get(q, 301, nil).header.Get("Location"))
		must(e)
		if u.Path != admin+"/" || u.RawQuery != strings.TrimPrefix(q, "?") {
			t.Fatal("lost redirect query")
		}
	}
	index := web + "/index.html"
	html := read(index)
	entries, e := os.ReadDir(web + "/assets")
	must(e)
	pending := map[string]string{}
	n := 0
	for _, file := range entries {
		name := file.Name()
		ext := filepath.Ext(name)
		if ext != ".js" && ext != ".css" {
			continue
		}
		n++
		asset(name, "")
		asset(name, "?retry=1")
		if !bytes.Contains(html, []byte("./assets/"+name)) {
			pending[ext] = name
		}
	}
	match := regexp.MustCompile(`src="\./assets/([^"]+\.js)"`).FindSubmatch(html)
	if len(match) < 2 {
		t.Fatal("missing JS entry")
	}
	original := string(match[1])
	first := "0"
	if original[0] == '0' {
		first = "1"
	}
	next := first + original[1:]
	must(os.WriteFile(web+"/assets/"+next, read(web+"/assets/"+original), 0600))
	info, e := os.Stat(index)
	must(e)
	stamp := info.ModTime().UTC().Truncate(time.Second)
	lastModified := stamp.Format(http.TimeFormat)
	validators := http.Header{"If-Modified-Since": {lastModified}, "If-None-Match": {fmt.Sprintf(`"%x-%x"`, stamp.Unix(), len(html))}}
	for _, version := range [][]byte{html, bytes.ReplaceAll(html, match[1], []byte(next))} {
		tmp := index + ".next"
		must(os.WriteFile(tmp, version, 0600))
		must(os.Chtimes(tmp, stamp, stamp))
		must(os.Rename(tmp, index))
		for _, path := range []string{"/", "/index.html"} {
			for _, headers := range []http.Header{nil, validators, {"If-Modified-Since": {lastModified}}} {
				r := get(path, 200, headers)
				if !strings.Contains(r.cache, "no-store") || r.mime != "text/html" || !bytes.Equal(r.body, version) {
					t.Fatalf("stale index %s", path)
				}
			}
		}
	}
	for _, ext := range []string{".js", ".css"} {
		name := pending[ext]
		if name == "" {
			t.Fatalf("missing lazy %s", ext)
		}
		target := "pending-" + name
		missing("/assets/" + target)
		must(os.WriteFile(web+"/assets/"+target, read(web+"/assets/"+name), 0600))
		asset(target, "")
	}
	must(os.Remove(index))
	missing("/")
	missing("/index.html")
	t.Logf("%d JS/CSS files checked including retry URLs, redirects, validators and recovery", n)
}

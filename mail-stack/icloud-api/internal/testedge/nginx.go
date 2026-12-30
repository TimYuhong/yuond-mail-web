// Package testedge runs only loopback Nginx fixtures in per-test directories.
package testedge

import (
	"fmt"
	"net"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
)

func Addr(t testing.TB) string {
	t.Helper()
	return Addrs(t, 1)[0]
}

// Hold the entire group until allocation finishes so the kernel cannot
// return the same ephemeral port twice in one server configuration.
func Addrs(t testing.TB, count int) []string {
	t.Helper()
	addrs := make([]string, count)
	for i := range addrs {
		l, e := net.Listen("tcp4", "127.0.0.1:0")
		if e != nil {
			t.Fatal(e)
		}
		defer l.Close()
		addrs[i] = l.Addr().String()
	}
	return addrs
}

func Block(t testing.TB, root, file, start, end string) string {
	t.Helper()
	b, e := os.ReadFile(root + "/mail-stack/nginx/" + file + ".conf.example")
	if e != nil {
		t.Fatal(e)
	}
	i := strings.Index(string(b), start)
	if i < 0 {
		t.Fatalf("nginx block %s missing", start)
	}
	section, _, ok := strings.Cut(string(b[i:]), end)
	if !ok {
		t.Fatalf("nginx block end %s missing", end)
	}
	return section
}

// Start takes the body of http{} and waits for the server to listen before
// returning. Host files, access logs, proxy env and site includes stay unused.
func Start(t testing.TB, dir, addr, httpBody string) {
	t.Helper()
	binary := os.Getenv("NGINX_BIN")
	if binary == "" {
		binary = "nginx"
	}
	cfg := fmt.Sprintf(`daemon off;master_process off;error_log stderr crit;pid test.pid;
 events { worker_connections 4096; }
 http {access_log off;client_body_temp_path client_temp;proxy_temp_path proxy_temp;
 fastcgi_temp_path fastcgi_temp;uwsgi_temp_path uwsgi_temp;scgi_temp_path scgi_temp;
 %s
 }`, httpBody)
	if e := os.WriteFile(dir+"/test.conf", []byte(cfg), 0600); e != nil {
		t.Fatal(e)
	}
	edge := exec.Command(binary, "-e", "stderr", "-p", dir+"/", "-c", "test.conf")
	edge.Stderr = os.Stderr
	if e := edge.Start(); e != nil {
		t.Fatal(e)
	}
	done := make(chan struct{})
	go func() { edge.Wait(); close(done) }()
	t.Cleanup(func() {
		edge.Process.Signal(os.Interrupt)
		select {
		case <-done:
		case <-time.After(3 * time.Second):
			edge.Process.Kill()
			<-done
		}
	})
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); {
		conn, e := net.DialTimeout("tcp4", addr, 150*time.Millisecond)
		if e == nil {
			conn.Close()
			return
		}
		select {
		case <-done:
			t.Fatal("test nginx exited")
		case <-time.After(25 * time.Millisecond):
		}
	}
	t.Fatal("test nginx did not listen")
}

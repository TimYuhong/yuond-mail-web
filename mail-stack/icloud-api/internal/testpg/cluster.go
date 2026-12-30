// Package testpg creates disposable PostgreSQL clusters for integration tests.
package testpg

import (
	"crypto/rand"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// Start starts a private SCRAM-only cluster on loopback, sets libpq client
// variables and returns its URL prefix (append postgres?sslmode=disable).
// The caller must opt in and must not enable t.Parallel. No existing DSN,
// database, login or PostgreSQL environment settings are accepted.
func Start(t testing.TB) string {
	t.Helper()
	prefix, _ := StartWithCrash(t)
	return prefix
}

// StartWithCrash returns a drill callback scoped to the disposable data
// directory. No host PGDATA, service name or user-provided PG URL is used.
func StartWithCrash(t testing.TB) (string, func(func())) {
	t.Helper()
	return startWithStopMode(t, "immediate")
}

// StartWithRestart uses a clean shutdown for reconnect tests.
func StartWithRestart(t testing.TB) (string, func(func())) {
	t.Helper()
	return startWithStopMode(t, "fast")
}
func startWithStopMode(t testing.TB, mode string) (string, func(func())) {

	t.Helper()
	must := func(e error) {
		t.Helper()
		if e != nil {
			t.Fatal(e)
		}
	}
	write := func(path, body string) { t.Helper(); must(os.WriteFile(path, []byte(body), 0600)) }
	dir := t.TempDir()
	for _, v := range os.Environ() {
		name, _, _ := strings.Cut(v, "=")
		if strings.HasPrefix(name, "PG") {
			t.Setenv(name, "")
			must(os.Unsetenv(name))
		}
	}
	t.Setenv("HOME", dir)
	t.Setenv("LC_ALL", "C")
	run := func(name string, args ...string) {
		t.Helper()
		cmd := exec.Command(name, args...)
		cmd.Dir = dir
		if out, e := cmd.CombinedOutput(); e != nil {
			t.Fatalf("%s: %v %s", name, e, out)
		}
	}
	secret := rand.Text()
	write(filepath.Join(dir, "pw"), secret+"\n")
	run("initdb", "-D", "data", "-A", "scram-sha-256", "--pwfile=pw", "-U", "synthetic", "-E", "UTF8", "--no-locale")
	must(os.Remove(filepath.Join(dir, "pw")))
	sock, e := net.Listen("tcp4", "127.0.0.1:0")
	must(e)
	port := fmt.Sprint(sock.Addr().(*net.TCPAddr).Port)
	must(sock.Close())
	write(filepath.Join(dir, "data", "postgresql.auto.conf"), "listen_addresses='127.0.0.1'\nunix_socket_directories=''\nport="+port+"\nshared_buffers='32MB'\n")
	run("pg_ctl", "-D", "data", "-l", "pg.log", "-w", "start")
	t.Cleanup(func() { run("pg_ctl", "-D", "data", "-m", "fast", "-w", "stop") })
	for k, v := range map[string]string{"PGHOST": "127.0.0.1", "PGPORT": port, "PGUSER": "synthetic", "PGDATABASE": "postgres", "PGPASSWORD": secret, "PGSSLMODE": "disable"} {
		t.Setenv(k, v)
	}
	return "postgres://synthetic:" + secret + "@127.0.0.1:" + port + "/", func(offline func()) {
		t.Helper()
		run("pg_ctl", "-D", "data", "-m", mode, "-w", "stop")
		defer run("pg_ctl", "-D", "data", "-l", "pg.log", "-w", "start")
		offline()
	}
}

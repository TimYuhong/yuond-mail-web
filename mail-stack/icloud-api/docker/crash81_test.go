package docker

import (
	"bufio"
	"context"
	"fmt"
	"os"
	"regexp"
	"strings"
	"testing"
	"time"
)

// Hold a live authenticated probe across the actual death of PostgreSQL.
// Only the database in this test's newly created Compose project is stopped.
// An exec that outlives the outage also proves the API was not restarted.
func (l lab80) crash81(t *testing.T, parent context.Context, file string) {
	t.Helper()
	ctx, stop := context.WithTimeout(parent, 100*time.Second)
	defer stop()
	running := func(service string) string {
		b, err := l.command(ctx, append(l.flags(file), "ps", "-q", service)...).Output()
		check80(t, err)
		id := strings.TrimSpace(string(b))
		if !regexp.MustCompile("^[a-f0-9]{12,64}$").MatchString(id) {
			t.Fatal("expected exactly one running test container", service)
		}
		got, err := l.docker(ctx, "inspect", "--type", "container", "--format",
			`{{index .Config.Labels "com.docker.compose.project"}} {{index .Config.Labels "com.docker.compose.service"}} {{.State.Running}}`, id).Output()
		check80(t, err)
		if strings.TrimSpace(string(got)) != l.project+" "+service+" true" {
			t.Fatal("test container ownership mismatch", service)
		}
		return id
	}
	api, db := running(api80), running("postgres")
	client := l.docker(ctx, "exec", "-i", api, "/lab/probe", "fault")
	client.Stderr = os.Stderr
	in, err := client.StdinPipe()
	check80(t, err)
	out, err := client.StdoutPipe()
	check80(t, err)
	check80(t, client.Start())
	defer func() {
		stop()
		if client.ProcessState == nil {
			_ = client.Wait()
		}
	}()
	scanner := bufio.NewScanner(out)
	expect := func(want string) {
		t.Helper()
		if !scanner.Scan() || scanner.Text() != want {
			t.Fatal("missing probe acknowledgement:", want)
		}
	}
	signal := func(value string) {
		t.Helper()
		_, err := fmt.Fprintln(in, value)
		check80(t, err)
	}
	expect("session prepared")
	start := time.Now()
	check80(t, l.docker(ctx, "kill", "--signal=KILL", db).Run())
	state, err := l.docker(ctx, "inspect", "--type", "container", "--format", "{{.State.Status}} {{.State.ExitCode}}", db).Output()
	check80(t, err)
	if strings.TrimSpace(string(state)) != "exited 137" {
		t.Fatal("PostgreSQL was not stopped by SIGKILL")
	}
	signal("offline")
	expect("offline accepted")
	t.Log("livez=200 readyz=503 healthz=503, Maddy accepted during outage", time.Since(start))
	restart := time.Now()
	check80(t, l.docker(ctx, "start", db).Run())
	signal("restart")
	expect("session recovered")
	t.Log("restart to readiness, events and original session", time.Since(restart))
	check80(t, in.Close())
	expect("probe passed fault")
	check80(t, client.Wait())
	t.Log("kill through IMAPS, inbox, receipts and logout", time.Since(start))

	// Include dispatch, not just successful DB reconnect and API visibility.
	deadline := time.Now().Add(12 * time.Second)
	for {
		got, err := l.docker(ctx, "exec", db, "/usr/local/bin/icloud-api-postgres-entrypoint", "psql", "-XAtqc",
			"SELECT count(*),count(DISTINCT message_id) FILTER (WHERE processed) FROM mail_events WHERE kind='insert'").Output()
		check80(t, err)
		if strings.TrimSpace(string(got)) == "2|2" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("mail events missing, duplicated or pending after PostgreSQL crash")
		}
		time.Sleep(250 * time.Millisecond)
	}
}

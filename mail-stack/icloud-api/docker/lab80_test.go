package docker

import (
	"archive/tar"
	"bytes"
	"context"
	"crypto/rand"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"icloud-api/docker/internal/light"
	"icloud-api/internal/publicimap"
)

// Never build from a live directory. It may contain installation keys,
// archive files, local databases or unpublished changes.
func (l lab80) stage(t *testing.T, source, rev string) {
	t.Helper()
	dest := filepath.Join(l.root, source)
	check80(t, os.Mkdir(dest, 0700))
	// git archive implicitly applies the current subdirectory as a path
	// filter. Resolve the subtree from the checkout root, including on CI.
	src := exec.CommandContext(t.Context(), "git", "archive", rev+":mail-stack/icloud-api")
	src.Dir = "../../.."
	raw, e := src.Output()
	if e != nil {
		t.Fatalf("Git checkout must include %s", rev)
	}
	unpack := exec.CommandContext(t.Context(), "tar", "-xf", "-", "-C", dest)
	unpack.Stdin = bytes.NewReader(raw)
	check80(t, unpack.Run())
	for _, f := range []string{"go.mod", "Dockerfile", "cmd/icloud-api/main.go"} {
		st, err := os.Stat(filepath.Join(dest, f))
		if err != nil || !st.Mode().IsRegular() || st.Size() == 0 {
			t.Fatal("incomplete source archive", f)
		}
	}
	lab := dest + "/lab"
	check80(t, os.Mkdir(lab, 0755))
	for _, name := range []string{"probe", "maddy-ca.pem"} {
		data, e := os.ReadFile(l.root + "/" + name)
		check80(t, e)
		check80(t, os.WriteFile(lab+"/"+name, data, 0755))
	}
	// No private material in layers. Only the throwaway image adds these
	// files. In particular, the template's app UID and entrypoint are intact.
	reader := os.DirFS("../../../dist-reader")
	check80(t, fs.WalkDir(reader, ".", func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if !d.IsDir() && !d.Type().IsRegular() {
			return fmt.Errorf("unexpected non-file in dist-reader")
		}
		return nil
	}))
	check80(t, os.CopyFS(dest+"/lab-reader", reader))
	// Git archive and host umasks can give assets mode 0600.
	f, e := os.OpenFile(dest+"/Dockerfile", os.O_APPEND|os.O_WRONLY, 0)
	check80(t, e)
	_, e = f.WriteString("\nCOPY --chown=app:app lab/ /lab/\nCOPY --chown=app:app lab-reader/ /app/reader/\n")
	check80(t, e)
	check80(t, f.Close())
}

// The TLS private key and synthetic account password are supplied only on
// stdin. The real Maddy daemon receives the repository configuration.
func (l lab80) prepare(t *testing.T) []byte {
	t.Helper()
	cert, key := l.root+"/maddy-ca.pem", l.root+"/key.pem"
	_, _, e := publicimap.LoadOrCreateTLSConfig(cert, key, "maddy", true)
	check80(t, e)
	probe := exec.CommandContext(t.Context(), "go", "build", "-trimpath", "-buildvcs=false", "-mod=readonly", "-o", l.root+"/probe", "./testdata/probe")
	probe.Env = append(os.Environ(), "CGO_ENABLED=0", "GOOS=linux")
	probe.Stderr = os.Stderr
	check80(t, probe.Run())
	l.stage(t, "current", "HEAD")
	l.stage(t, "previous", previous80)
	var data bytes.Buffer
	w := tar.NewWriter(&data)
	for name, file := range map[string]string{"maddy.conf": "../../maddy/maddy.conf", "tls/fullchain.pem": cert, "tls/privkey.pem": key} {
		b, e := os.ReadFile(file)
		check80(t, e)
		if name == "maddy.conf" {
			cfg := strings.NewReplacer("0.0.0.0:25 ", "0.0.0.0:2525 ", "0.0.0.0:993 ", "0.0.0.0:1993 ").Replace(string(b))
			if !strings.Contains(cfg, "0.0.0.0:2525 ") || !strings.Contains(cfg, "0.0.0.0:1993 ") {
				t.Fatal("check Maddy listen addresses")
			}
			b = []byte("state_dir /data\nruntime_dir /tmp\n" + cfg)
		}
		check80(t, w.WriteHeader(&tar.Header{Name: name, Size: int64(len(b)), Mode: 0600}))
		_, e = w.Write(b)
		check80(t, e)
	}
	check80(t, w.Close())
	return data.Bytes()
}

func (l lab80) docker(ctx context.Context, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, "docker", append([]string{"--host", socket80}, args...)...)
	cmd.Env = []string{"HOME=" + l.root, "PATH=" + os.Getenv("PATH")}
	return cmd
}

func TestDockerLab80(t *testing.T) {
	if os.Getenv("YUOND_DOCKER_LAB") != "true" {
		t.Skip("set YUOND_DOCKER_LAB=true on a disposable local Docker host")
	}
	if runtime.GOOS != "linux" {
		t.Fatal("requires a local Linux daemon")
	}
	l := newLab80(t, "")
	loadArg := os.Getenv("YUOND_DOCKER_LOAD_SECONDS")
	lightArg := os.Getenv("YUOND_DOCKER_LIGHT_SECONDS")
	plan, ok := light.Schedule(lightArg)
	if lightArg != "" && (!ok || loadArg != "" || os.Getenv("YUOND_DOCKER_FAULT") != "" || os.Getenv("YUOND_RELEASE_CLI") != "") {
		t.Fatal("use a dedicated light project with 45 or 1800 seconds")
	}
	duration := plan.Duration
	var progress *os.File
	if loadArg != "" {
		seconds, err := strconv.Atoi(loadArg)
		if err != nil || seconds < 1 || seconds > 86400 {
			t.Fatal("invalid YUOND_DOCKER_LOAD_SECONDS")
		}
		duration = time.Duration(seconds) * time.Second
	}
	if duration > 0 {
		var err error
		progress, err = progress82(os.Getenv("YUOND_DOCKER_PROGRESS"))
		check80(t, err)
		if progress != nil {
			t.Cleanup(func() { check80(t, progress.Close()) })
		}
	} else if os.Getenv("YUOND_DOCKER_PROGRESS") != "" {
		t.Fatal("YUOND_DOCKER_PROGRESS requires a timed test")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 24*time.Minute+duration)
	defer cancel()
	// A missing daemon is a failure here, never a silent config-only pass.
	if err := l.docker(ctx, "version", "--format", "{{.Server.Version}}").Run(); err != nil {
		t.Fatal("local Docker daemon unavailable")
	}
	current, restored, rollback := l.plan(t, "current"), l.plan(t, "restored"), l.plan(t, "rollback")
	maddyFiles := l.prepare(t)
	password := []byte(rand.Text() + "\n")
	for _, what := range []string{"container", "network", "volume", "image"} {
		filter := "name=" + l.project
		if what == "image" {
			filter = "reference=" + l.project + "-*"
		}
		args := []string{what, "ls", "-q", "--filter", filter}
		if what == "container" {
			args = append(args, "--all")
		}
		out, e := l.docker(ctx, args...).Output()
		check80(t, e)
		if len(bytes.TrimSpace(out)) != 0 {
			t.Fatal("refusing to reuse a Docker resource")
		}
	}
	t.Log("disposable project", l.project)
	compose := func(ctx context.Context, file string, args ...string) *exec.Cmd {
		return l.command(ctx, append(l.flags(file), args...)...)
	}
	t.Cleanup(func() {
		cleanup, stop := context.WithTimeout(context.Background(), 2*time.Minute)
		defer stop()
		// All three models declare the same private project and full volume set.
		if err := compose(cleanup, current, "down", "--volumes", "--timeout", "45").Run(); err != nil {
			t.Errorf("clean up disposable project %s: %v", l.project, err)
		}
		for _, image := range []string{"postgres:current", "icloud-api:current", "icloud-api:previous"} {
			tag := l.project + "-" + image
			if l.docker(cleanup, "image", "inspect", tag).Run() == nil {
				if err := l.docker(cleanup, "image", "rm", tag).Run(); err != nil {
					t.Errorf("remove %s: %v", tag, err)
				}
			}
		}
	})
	run := func(file string, in []byte, args ...string) []byte {
		t.Helper()
		cmd := compose(ctx, file, args...)
		cmd.Stdin = bytes.NewReader(in)
		cmd.Stderr = os.Stderr
		before := time.Now()
		out, e := cmd.Output()
		if e != nil {
			// The probe and check use fixed labels and never emit secrets.
			if args[0] == "exec" && args[2] == api80 {
				t.Log(string(out))
				// No log dumps, addresses, subjects or credentials. Distinguish a
				// stalled mailbox from a skipped UID or a missing projection.
				if file == current && len(args) > 3 && args[3] == "/lab/probe" {
					diag, stop := context.WithTimeout(ctx, 5*time.Second)
					defer stop()
					counts, err := compose(diag, current, "exec", "-T", "postgres", "/usr/local/bin/icloud-api-postgres-entrypoint", "psql", "-XAtqc",
						"SELECT (SELECT max(last_uid) FROM imap_sync_states),(SELECT count(*) FROM archived_messages),(SELECT count(*) FROM alias_messages),(SELECT count(*) FROM mail_delivery_gaps),(SELECT count(*) FROM mail_events WHERE NOT processed)").Output()
					if err == nil {
						t.Logf("last_uid|archives|links|gaps|pending: %s", bytes.TrimSpace(counts))
					}
				}
			}
			t.Fatalf("Docker %s failed: %v", args[0], e)
		}
		t.Log(filepath.Base(file), args[0], time.Since(before))
		return out
	}
	run(current, nil, "build", "postgres", api80)
	if lightArg == "" {
		run(rollback, nil, "build", api80)
	}
	run(current, maddyFiles, "run", "--rm", "--no-deps", "-T", "--user", "0:0", "--entrypoint", "sh", "maddy", "-ec", "cd /data && tar -xf - && chown -R 10001:10001 /data")
	for _, args := range [][]string{{"verify-config"}, {"creds", "create", "inbox@yuond.test"}, {"imap-acct", "create", "inbox@yuond.test"}} {
		var input []byte
		if args[0] == "creds" {
			input = password
		}
		run(current, input, append([]string{"run", "--rm", "--no-deps", "-T", "maddy"}, args...)...)
	}
	up := func(file string) {
		run(file, nil, "up", "--detach", "--no-build", "--pull", "never", "--wait", "--wait-timeout", "120", "postgres", "maddy", api80)
	}
	crash := os.Getenv("YUOND_DOCKER_FAULT") == "true"
	checkDelivery := func(file, step string, n int) {
		t.Helper()
		got := run(file, nil, "exec", "-T", "postgres", "/usr/local/bin/icloud-api-postgres-entrypoint", "psql", "-XAtqc",
			"SELECT (SELECT count(*) FROM alias_messages),(SELECT count(*) FROM archived_messages),last_uid FROM imap_sync_states WHERE account_id=1")
		if strings.TrimSpace(string(got)) != fmt.Sprintf("%d|%d|%d", n, n, n) {
			t.Fatal("unexpected delivery count, archive count or UID after", step)
		}
	}
	inspect := func(file, step string) {
		if step != "rollback" {
			run(file, nil, "exec", "-T", api80, "/app/mail-check")
		}
		var input []byte
		if step == "current" {
			input = password
		}
		args := []string{"exec", "-T", api80, "/lab/probe", step}
		if crash && step != "current" {
			args = append(args, "after-crash")
		}
		b := run(file, input, args...)
		if !bytes.Contains(b, []byte("probe passed "+step)) {
			t.Fatal("container probe did not complete")
		}
		want := 1
		if step == "rollback" {
			want = 2
		} else if step == "upgraded" || step == "recovered" {
			want = 3
		}
		if crash && step != "current" {
			want++
		}
		checkDelivery(file, step, want)
		t.Log("authenticated state and delivery checks passed", step)
	}
	up(current)
	inspect(current, "current")
	if lightArg != "" {
		stack := l.stack(t, ctx, current, progress)
		stack.storage(t, ctx, l, "start")
		runLight83(t, compose(ctx, current, "exec", "-T", api80, "/lab/probe", "light", lightArg), progress, plan, stack)
		stack.identity(t, ctx, l)
		stack.storage(t, ctx, l, "finish")
		n := plan.Count + 1 // include the single setup message
		checkDelivery(current, "automatic delivery", n)
		checks := run(current, nil, "exec", "-T", "postgres", "/usr/local/bin/icloud-api-postgres-entrypoint", "psql", "-XAtqc",
			"SELECT count(*) FILTER(WHERE kind='insert'),count(DISTINCT message_id) FILTER(WHERE kind='insert'),count(*) FILTER(WHERE NOT processed),sum(attempts),(SELECT count(*) FROM admin_sessions),(SELECT last_sync_status FROM accounts WHERE id=1) FROM mail_events")
		if strings.TrimSpace(string(checks)) != fmt.Sprintf("%d|%d|0|0|0|ok", n, n) {
			t.Fatalf("unexpected events, retries, session count or sync status: %q", checks)
		}
		t.Logf("verified messages=%d archives=%d last_uid=%d insert_events=%d pending=0 retries=0 sync=ok (including setup)", n, n, n, n)
		t.Log("light delivery passed, remaining_sessions=0")
		return
	}
	if duration > 0 {
		runLoad82(t, compose(ctx, current, "exec", "-T", api80, "/lab/probe", "load", loadArg), progress, duration)
		left := run(current, nil, "exec", "-T", "postgres", "/usr/local/bin/icloud-api-postgres-entrypoint", "psql", "-XAtqc", "SELECT count(*) FROM admin_sessions")
		if strings.TrimSpace(string(left)) != "0" {
			t.Fatal("sessions remained after logout")
		}
		checkDelivery(current, "session load", 1)
		t.Log("independent login load passed, remaining_sessions=0")
	}
	if crash {
		l.crash81(t, ctx, current)
		run(current, nil, "exec", "-T", api80, "/app/mail-check")
		checkDelivery(current, "crash recovery", 2)
		t.Log("postgres crash recovery passed")
	}
	run(current, nil, "stop", api80)
	dump := run(current, nil, "exec", "-T", "postgres", "/usr/local/bin/icloud-api-postgres-entrypoint", "backup")
	if !bytes.HasPrefix(dump, []byte("PGDMP")) {
		t.Fatal("missing native backup header")
	}
	toc := run(current, dump, "exec", "-T", "postgres", "pg_restore", "--list")
	for _, table := range []string{"accounts", "alias_messages", "archived_messages", "imap_sync_states", "mail_events"} {
		if !bytes.Contains(toc, []byte("TABLE DATA public "+table+" ")) {
			t.Fatal("missing table in backup", table)
		}
	}
	run(current, nil, "stop", "postgres")
	// Cold-copy seven coherent volumes. The Maddy spool remains running.
	// Explicitly preserve volume-root modes and UID for PostgreSQL and SQLite.
	run(current, nil, "run", "--rm", "--no-deps", "-T", "snapshot", `
 test ! -e /src/postgres_data/postmaster.pid
 for src in /src/*; do
   dst="/dst/$(basename "$src")"
   test -d "$dst" && test -z "$(ls -A "$dst")" || exit 1
   cp -a "$src"/. "$dst"/
   chown "$(stat -c '%u:%g' "$src")" "$dst"
   chmod "$(stat -c '%a' "$src")" "$dst"
 done`)
	run(current, nil, "rm", "-f", api80, "postgres")
	up(restored)
	inspect(restored, "restored")
	run(restored, nil, "stop", api80)
	run(restored, nil, "rm", "-f", api80)
	up(rollback)
	inspect(rollback, "rollback")
	if cli := os.Getenv("YUOND_RELEASE_CLI"); cli != "" {
		l.release(t, ctx, rollback, cli, inspect)
	}
}

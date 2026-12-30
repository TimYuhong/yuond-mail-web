package docker

import (
	"bytes"
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"
)

// Exercise the installed host CLI, including backup and automatic rollback.
// Only opt in on a disposable daemon with direct access to named volumes.
func (l lab80) release(t *testing.T, ctx context.Context, file, cli string, inspect func(string, string)) {
	t.Helper()
	if !filepath.IsAbs(cli) {
		t.Fatal("expected absolute YUOND_RELEASE_CLI")
	}
	// Preserve the /healthz Compose check for the old version. The release CLI
	// independently requires the new readiness check and mail-check at cutover.
	doc, err := os.ReadFile(file)
	check80(t, err)
	path := l.root + "/compose.yaml"
	check80(t, os.WriteFile(path, doc, 0600))
	check80(t, l.validate(l.config(t, path), "rollback"))

	image := func(version string) string {
		b, e := l.docker(ctx, "image", "inspect", "--format", "{{.Id}}", l.project+"-"+api80+":"+version).Output()
		check80(t, e)
		id := strings.TrimSpace(string(b))
		if !regexp.MustCompile("^sha256:[0-9a-f]{64}$").MatchString(id) {
			t.Fatal("unexpected image id")
		}
		tag := "yuond-local/api:" + strings.TrimPrefix(id, "sha256:")
		existing, e := l.docker(ctx, "image", "ls", "-q", tag).Output()
		check80(t, e)
		if len(existing) > 0 {
			t.Fatal("refusing to overwrite an existing local image pin")
		}
		t.Cleanup(func() {
			cleanup, stop := context.WithTimeout(context.Background(), 30*time.Second)
			defer stop()
			got, e := l.docker(cleanup, "image", "inspect", "--format", "{{.Id}}", tag).Output()
			if e == nil && strings.TrimSpace(string(got)) == id {
				if e = l.docker(cleanup, "image", "rm", tag).Run(); e != nil {
					t.Errorf("remove lab image pin: %v", e)
				}
			}
		})
		return id
	}
	current, previous := image("current"), image("previous")
	dest := l.root + "/recovery"
	if p := os.Getenv("YUOND_RELEASE_OUT"); p != "" {
		entries, e := os.ReadDir(p)
		check80(t, e)
		if !filepath.IsAbs(p) || len(entries) != 0 {
			t.Fatal("expected empty YUOND_RELEASE_OUT")
		}
		dest = p
	}
	for _, step := range []string{"plan", "upgraded", "recovered"} {
		before := time.Now()
		id := current
		if step == "recovered" {
			id = previous
		}
		args := []string{"-production=false", "-project", l.project, "-image", id, "-out", dest}
		if step != "plan" {
			args = append(args, "-apply")
		}
		cmd := exec.CommandContext(ctx, cli, args...)
		cmd.Dir = l.root
		cmd.Env = []string{"HOME=" + l.root, "PATH=" + os.Getenv("PATH")}
		b, err := cmd.CombinedOutput()
		if step == "recovered" {
			if err == nil || !bytes.Contains(b, []byte("readiness failed")) || !bytes.Contains(b, []byte("rolled back to previous image")) {
				t.Fatalf("expected rollback of incompatible release: %v %s", err, b)
			}
		} else if err != nil {
			t.Fatalf("release %s: %v %s", step, err, b)
		}
		expected := current
		if step == "plan" {
			expected = previous
		}
		if (step != "plan") != bytes.Contains(b, []byte("verified recovery set ")) {
			t.Fatal("unexpected backup status", step)
		}
		container, e := l.command(ctx, append(l.flags(path), "ps", "-q", api80)...).Output()
		check80(t, e)
		actual, e := l.docker(ctx, "inspect", "--type", "container", "--format", "{{.Image}}", strings.TrimSpace(string(container))).Output()
		check80(t, e)
		if strings.TrimSpace(string(actual)) != expected {
			t.Fatal("running image mismatch", step)
		}
		t.Log("release phase", step, time.Since(before))
		if step != "plan" {
			inspect(path, step)
		}
	}
}

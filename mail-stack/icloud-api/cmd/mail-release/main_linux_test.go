package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
)

// Inspect the real merged project and the exact stdin override used by
// the updater. No daemon, operator .env or Docker context is consulted.
func TestReleaseCompose(t *testing.T) {
	bin := os.Getenv("DOCKER_COMPOSE_BIN")
	if bin == "" {
		t.Skip("set DOCKER_COMPOSE_BIN")
	}
	if !filepath.IsAbs(bin) {
		t.Fatal("absolute Compose path required")
	}
	dir, _ := filepath.Abs("../..")
	r := release{project: "yuond80", production: true}
	password := "lab$password"
	r.run = func(ctx context.Context, stdin []byte, args ...string) ([]byte, error) {
		argv := args[2:]
		if !slices.Contains(argv, "--env-file") {
			argv = append([]string{"--env-file", os.DevNull}, argv...)
		}
		c := exec.CommandContext(ctx, bin, argv...)
		c.Dir = dir
		c.Env = []string{"HOME=" + t.TempDir(), "PATH=" + os.Getenv("PATH"), "PUBLIC_SHORT_ORIGIN=https://links.example.test", "MADDY_IMAP_PASSWORD=" + password}
		c.Stdin = bytes.NewReader(stdin)
		return c.Output()
	}
	image := tag("sha256:" + strings.Repeat("b", 64))
	data, err := r.compose(t.Context(), image, "config", "--format", "json")
	if err != nil {
		t.Fatal(err)
	}
	var p plan
	if json.Unmarshal(data, &p) != nil || p.Services[api].Image != image || p.Services["postgres"].Image != "icloud-api-postgres:local" || len(p.Services[api].Volumes) < 8 || p.Services[api].Environment["ICLOUD_API_COOKIE_SECURE"] != "true" {
		t.Fatal("release override changed project")
	}
	// Operator changes during the backup must not affect either image.
	r.frozen = data
	password = "changed-during-backup"
	previous := tag("sha256:" + strings.Repeat("a", 64))
	for _, id := range []string{image, previous, image} {
		b, err := r.compose(t.Context(), id, "config", "--format", "json")
		var got plan
		svc := p.Services[api]
		svc.Image = id
		p.Services[api] = svc
		if err != nil || json.Unmarshal(b, &got) != nil || !reflect.DeepEqual(p, got) {
			t.Fatal("saved project or environment changed during release")
		}
	}
}

func TestReleaseBoundaries(t *testing.T) {
	// Fail before stopping on drift, restart on failed backup, and only
	// switch images after verification. All commands here are simulated.
	for _, fail := range []string{
		"plan", "drift", "mount", "stage", "overlap", "config", "admin", "oauth", "keys", "admin-path", "admin-inline",
		"replicas", "public", "host", "privileged", "roundtrip", "stop", "forced", "backup", "verify", "pin", "start",
		"env-after", "mount-after", "db-after", "events", "ready", "check", "rollback", "ok",
	} {
		t.Run(fail, func(t *testing.T) {
			old := "sha256:" + strings.Repeat("1", 64)
			next := "sha256:" + strings.Repeat("2", 64)
			image := old
			id, pid := strings.Repeat("a", 64), strings.Repeat("b", 64)
			r := release{project: "lab", image: next, out: "/sets", apply: fail != "plan"}
			var changes []string
			blocked := errors.New("simulated failure")
			config := map[string]string{"ICLOUD_API_MASTER_KEY_FILE": "/app/keys/master.key", "ICLOUD_API_MAIL_CONTENT_DIR": "/app/mail-archive", "ICLOUD_API_INBOX_STATE_PATH": "/app/viewer/mail-viewer-reads.db", "MADDY_IMAP_PASSWORD": "synthetic-private-marker"}
			if fail == "overlap" {
				r.out = "/test/app/reader/private"
			}
			if fail == "config" {
				config["ICLOUD_API_DATABASE_CONFIG_DIR"] = "/other"
			}
			if fail == "admin" {
				config["ICLOUD_API_ADMIN_PASSWORD"] = "synthetic-private-marker"
			}
			if fail == "oauth" {
				config["ICLOUD_API_OAUTH_TOKEN"] = "synthetic-private-marker"
			}
			switch fail {
			case "keys":
				config["ICLOUD_API_KEYS_DIR"] = "/other"
			case "admin-path":
				config["ICLOUD_API_ADMIN_PATH_FILE"] = "/other/admin-path"
			case "admin-inline":
				config["ICLOUD_API_ADMIN_PATH"] = "/synthetic-private-marker/admin/"
			}
			var env []string
			for k, v := range config {
				env = append(env, k+"="+v)
			}
			var mounts, shared []map[string]any
			for i, path := range []string{"/var/run/postgresql", "/run/icloud-api-database", "/run/icloud-api-installation", "/app/keys", "/app/mail-archive", "/app/viewer", "/app/reader"} {
				m := map[string]any{"Type": "bind", "Source": "/test" + path, "Destination": path, "Target": path, "RW": true}
				mounts = append(mounts, m)
				if i < 3 {
					shared = append(shared, m)
				}
			}
			svc := map[string]any{"image": tag(next), "environment": config, "volumes": mounts}
			switch fail {
			case "replicas":
				svc["deploy"] = map[string]int{"replicas": 2}
			case "public":
				svc["ports"] = []any{map[string]any{"host_ip": "0.0.0.0", "target": 8080}}
			case "host":
				svc["network_mode"] = "host"
			case "privileged":
				svc["privileged"] = true
			}
			project := map[string]any{"services": map[string]any{api: svc, "postgres": map[string]any{"volumes": shared}}}
			r.run = func(ctx context.Context, stdin []byte, argv ...string) ([]byte, error) {
				all := strings.Join(argv, " ")
				last := argv[len(argv)-1]
				if strings.HasPrefix(all, "docker compose") && len(changes) > 0 {
					if strings.Contains(all, "compose.yaml") || !strings.Contains(all, "--env-file /dev/null -f -") ||
						!bytes.Contains(stdin, []byte("synthetic-private-marker")) || strings.Contains(all, "synthetic-private-marker") {
						t.Fatal("must use only saved configuration over stdin")
					}
				}
				switch {
				case strings.HasPrefix(all, "docker image inspect"):
					if last == tag(old) {
						return []byte(old), nil
					}
					if last == tag(next) && fail == "pin" {
						return []byte(old), nil
					}
					return []byte(next), nil
				case strings.Contains(all, ".State.ExitCode"):
					if fail == "forced" {
						return []byte("exited 137"), nil
					}
					return []byte("exited 0"), nil
				case strings.HasPrefix(all, "docker inspect"):
					service, vols, vars := api, mounts, env
					if last == pid {
						service, vols, vars = "postgres", shared, nil
					}
					if (fail == "mount" || fail == "mount-after" && image == next) && last == id {
						vols = vols[:3]
					}
					if fail == "drift" || fail == "env-after" && image == next {
						vars = nil
					}
					return json.Marshal([]any{map[string]any{"Id": last, "Image": image, "Config": map[string]any{"Env": vars, "Labels": map[string]string{"com.docker.compose.project": "lab", "com.docker.compose.service": service}}, "Mounts": vols, "State": map[string]any{"Running": true, "Health": map[string]string{"Status": "healthy"}}}})
				case strings.Contains(all, " ps -q "):
					if last == api {
						return []byte(id), nil
					}
					if fail == "db-after" && image == next {
						return nil, blocked
					}
					return []byte(pid), nil
				case strings.Contains(all, " config --format "):
					if fail == "roundtrip" && strings.Contains(all, "--env-file") {
						return []byte("{}"), nil
					}
					return json.Marshal(project)
				case strings.HasPrefix(all, "docker image tag "):
					if fail == "stage" {
						return nil, blocked
					}
				case strings.HasPrefix(all, "docker stop "):
					if last != id {
						t.Fatal("wrong writer")
					}
					changes = append(changes, "stop")
					if fail == "stop" {
						return nil, blocked
					}
				case strings.HasPrefix(all, "docker start "):
					if last != id {
						t.Fatal("wrong restart")
					}
					changes = append(changes, "restart")
				case strings.HasPrefix(all, "mail-backup -out "):
					changes = append(changes, "backup")
					if fail == "backup" {
						return nil, blocked
					}
					return []byte("backup ok: /sets/one.set manifest-sha256=" + strings.Repeat("a", 64)), nil
				case strings.HasPrefix(all, "mail-backup -verify "):
					changes = append(changes, "verify")
					if fail == "verify" {
						return nil, blocked
					}
				case strings.Contains(all, " up "):
					if !strings.Contains(all, "--no-deps --pull never") || last != api {
						t.Fatal("unsafe recreation")
					}
					if bytes.Contains(stdin, []byte(tag(next))) {
						changes = append(changes, "switch")
						image = next
						if fail == "start" {
							return nil, blocked
						}
					} else if bytes.Contains(stdin, []byte(tag(old))) {
						changes = append(changes, "rollback")
						image = old
						if fail == "rollback" {
							return nil, blocked
						}
					} else {
						t.Fatal("unknown version")
					}
				case strings.HasSuffix(all, "/healthz"):
					if fail == "events" && image == next {
						return []byte("{}"), nil
					}
					return []byte(`{"mail_events":true}`), nil
				case strings.HasSuffix(all, "/readyz"):
					if fail == "ready" {
						return nil, blocked
					}
				case last == "/app/mail-check":
					if fail == "check" || fail == "rollback" {
						return nil, blocked
					}
				default:
					t.Fatal("unexpected command", argv[0])
				}
				return nil, nil
			}
			err := r.execute(t.Context())
			if (fail == "plan" || fail == "ok") != (err == nil) || err != nil && strings.Contains(err.Error(), "synthetic-private-marker") {
				t.Fatalf("unexpected result: %v", err)
			}
			switch fail {
			case "plan", "drift", "mount", "stage", "pin", "overlap", "config", "admin", "oauth", "keys", "admin-path", "admin-inline",
				"replicas", "public", "host", "privileged", "roundtrip":
				if len(changes) != 0 {
					t.Fatal(changes)
				}
			case "stop", "forced", "backup", "verify":
				if !slices.Contains(changes, "restart") || slices.Contains(changes, "switch") {
					t.Fatal(changes)
				}
			case "ok":
				if image != next || strings.Join(changes, ",") != "stop,backup,verify,switch" {
					t.Fatal(changes)
				}
			default:
				if image != old || strings.Join(changes, ",") != "stop,backup,verify,switch,rollback" {
					t.Fatal(changes)
				}
				if (fail == "rollback") != strings.Contains(err.Error(), "rollback failed") {
					t.Fatal(err)
				}
			}
		})
	}
}

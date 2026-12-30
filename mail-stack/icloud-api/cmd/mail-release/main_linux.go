// mail-release upgrades only the existing local Compose API. A pre-built
// candidate and the previous image are pinned before the writer is stopped.
// The recovery set and any IMAP deliveries are never overwritten on rollback.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"maps"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"syscall"
	"time"

	"icloud-api/internal/opsfs"
)

const api = "icloud-api"
const localEngine = "unix:///var/run/docker.sock"

type runner func(ctx context.Context, input []byte, args ...string) ([]byte, error)
type release struct {
	project, image, out string
	production, apply   bool
	run                 runner
	frozen              []byte
}
type target struct {
	ID, Image string
	State     struct {
		Running bool
		Health  struct{ Status string }
	}
	Config struct {
		Labels map[string]string
		Env    []string
	}
	Mounts []struct {
		Name, Source, Destination, Type string
		RW                              bool
	}
}
type snapshot struct {
	API, PG target
	next    string
	files   map[string]string
	config  []byte
	model   plan
}

var (
	pin          = regexp.MustCompile("^sha256:[0-9a-f]{64}$")
	validProject = regexp.MustCompile("^[a-z0-9][a-z0-9_-]*$")
	receipt      = regexp.MustCompile(`backup ok: ([^\r\n]+[.]set) manifest-sha256=([0-9a-f]{64})\s*$`)
)

func command(ctx context.Context, input []byte, args ...string) ([]byte, error) {
	c := exec.CommandContext(ctx, args[0], args[1:]...)
	c.Stdin = bytes.NewReader(input)
	// Neither Docker inspect nor expanded Compose JSON may go to stdout or
	// error logs. mail-backup inherits this same, explicitly local engine.
	c.Env = append(os.Environ(), "DOCKER_CONTEXT=", "DOCKER_HOST="+localEngine, "DOCKER_TLS_VERIFY=")
	return c.Output()
}

func (r release) compose(ctx context.Context, image string, args ...string) ([]byte, error) {
	argv := []string{"docker", "compose", "--project-name", r.project}
	if len(r.frozen) != 0 {
		// Backups can take hours. Never re-read operator files or .env for
		// cutover, rollback, or status queries. Keep secrets off disk/argv.
		in := r.frozen
		if image != "" {
			var doc map[string]any
			dec := json.NewDecoder(bytes.NewReader(in))
			dec.UseNumber()
			if dec.Decode(&doc) != nil {
				return nil, errors.New("invalid saved Compose configuration")
			}
			services, _ := doc["services"].(map[string]any)
			svc, _ := services[api].(map[string]any)
			if svc == nil {
				return nil, errors.New("missing saved API service")
			}
			svc["image"] = image
			var err error
			in, err = json.Marshal(doc)
			if err != nil {
				return nil, errors.New("cannot pin saved API service")
			}
		}
		argv = append(argv, "--env-file", os.DevNull, "-f", "-")
		return r.run(ctx, in, append(argv, args...)...)
	}
	argv = append(argv, "-f", "compose.yaml")
	if r.production {
		argv = append(argv, "-f", "compose.production.yaml")
	}
	var in []byte
	if image != "" {
		argv = append(argv, "-f", "-")
		in, _ = json.Marshal(map[string]any{"services": map[string]any{api: map[string]string{"image": image}}})
	}
	return r.run(ctx, in, append(argv, args...)...)
}

func (r release) current(ctx context.Context, service string) (target, error) {
	var item target
	b, err := r.compose(ctx, "", "ps", "-q", service)
	id := strings.TrimSpace(string(b))
	if err != nil || !regexp.MustCompile("^[a-f0-9]{12,64}$").MatchString(id) {
		return item, errors.New("expected a single active " + service)
	}
	b, err = r.run(ctx, nil, "docker", "inspect", "--type", "container", id)
	var got []target
	if err != nil || json.Unmarshal(b, &got) != nil || len(got) != 1 {
		return item, errors.New("cannot inspect " + service)
	}
	item = got[0]
	if item.Config.Labels["com.docker.compose.project"] != r.project || item.Config.Labels["com.docker.compose.service"] != service ||
		!item.State.Running || item.State.Health.Status != "healthy" || !strings.HasPrefix(item.ID, id) || !pin.MatchString(item.Image) {
		return item, errors.New("project ownership or health check failed: " + service)
	}
	return item, nil
}

type plan struct {
	Services map[string]struct {
		Image       string
		Privileged  bool
		NetworkMode string `json:"network_mode"`
		Scale       *int
		Deploy      struct{ Replicas *int }
		Ports       []struct {
			HostIP    string `json:"host_ip"`
			Published string
			Target    int
		}
		Environment map[string]string
		Volumes     []struct {
			Source, Target, Type string
			ReadOnly             bool `json:"read_only"`
		}
	}
	Volumes map[string]struct{ Name string }
}

func (p plan) check(service string, live target) (map[string]string, error) {
	wanted, ok := p.Services[service]
	if !ok {
		return nil, errors.New("missing Compose service")
	}
	if wanted.Privileged || wanted.NetworkMode == "host" ||
		(wanted.Scale != nil && *wanted.Scale != 1) ||
		(wanted.Deploy.Replicas != nil && *wanted.Deploy.Replicas != 1) {
		return nil, errors.New("expected an unprivileged single instance of " + service)
	}
	for _, port := range wanted.Ports {
		if service == "postgres" || (port.HostIP != "127.0.0.1" && port.HostIP != "::1") {
			return nil, errors.New("unexpected port exposure on " + service)
		}
	}
	for k, v := range wanted.Environment {
		// Compose escapes literal dollar signs when emitting reusable config.
		if !slices.Contains(live.Config.Env, k+"="+strings.ReplaceAll(v, "$$", "$")) {
			return nil, errors.New("configuration drift; review environment before image upgrade")
		}
	}
	for _, kv := range live.Config.Env {
		key, _, _ := strings.Cut(kv, "=")
		if _, known := wanted.Environment[key]; !known && (strings.HasPrefix(key, "ICLOUD_API_") || strings.HasPrefix(key, "MADDY_")) {
			return nil, errors.New("unmanaged deployment variable on " + service)
		}
	}
	paths := map[string]string{}
	for _, m := range wanted.Volumes {
		source := m.Source
		if m.Type == "volume" {
			source = p.Volumes[m.Source].Name
		}
		for _, v := range live.Mounts {
			if m.Target != v.Destination || m.Type != v.Type || m.ReadOnly == v.RW {
				continue
			}
			if source == "" || m.Type == "volume" && source != v.Name || m.Type == "bind" && source != v.Source {
				continue
			}
			paths[m.Target] = v.Source
		}
		if !filepath.IsAbs(paths[m.Target]) {
			return nil, errors.New("mount drift on " + service)
		}
	}
	for _, mount := range live.Mounts {
		if mount.Type == "tmpfs" && mount.Destination == "/tmp" {
			continue
		}
		if paths[mount.Destination] == "" {
			return nil, errors.New("unmanaged mount on " + service)
		}
	}
	return paths, nil
}

func (r release) inspect(ctx context.Context) (snapshot, error) {
	var s snapshot
	if !validProject.MatchString(r.project) || !pin.MatchString(r.image) {
		return s, errors.New("specify local project and immutable sha256 image ID")
	}
	b, err := r.run(ctx, nil, "docker", "image", "inspect", "--format", "{{.Id}}", r.image)
	if err != nil || strings.TrimSpace(string(b)) != r.image {
		return s, errors.New("candidate image not present locally")
	}
	s.next = tag(r.image)
	s.API, err = r.current(ctx, api)
	if err != nil {
		return s, err
	}
	s.PG, err = r.current(ctx, "postgres")
	if err != nil {
		return s, err
	}
	b, err = r.compose(ctx, s.next, "config", "--format", "json")
	if err != nil || json.Unmarshal(b, &s.model) != nil || s.model.Services[api].Image != s.next {
		return s, errors.New("cannot validate composed configuration")
	}
	s.config = b
	p := s.model
	r.frozen = s.config
	replayed, err := r.compose(ctx, s.next, "config", "--format", "json")
	var check plan
	if err != nil || json.Unmarshal(replayed, &check) != nil || !reflect.DeepEqual(check, p) {
		return s, errors.New("saved Compose configuration did not round-trip")
	}
	s.files, err = p.check(api, s.API)
	if err != nil {
		return s, err
	}
	pg, err := p.check("postgres", s.PG)
	if err != nil {
		return s, err
	}
	for _, path := range []string{"/var/run/postgresql", "/run/icloud-api-database", "/run/icloud-api-installation"} {
		if pg[path] == "" || pg[path] != s.files[path] {
			return s, errors.New("unmatched PostgreSQL installation")
		}
	}
	for _, path := range []string{"/app/keys", "/app/viewer", "/app/mail-archive", "/app/reader"} {
		if s.files[path] == "" {
			return s, errors.New("missing required API mount")
		}
	}
	for _, service := range []string{api, "postgres"} {
		vars := p.Services[service].Environment
		for k, expected := range map[string]string{"ICLOUD_API_DATABASE_CONFIG_DIR": "/run/icloud-api-database", "ICLOUD_API_INSTALLATION_STATE_DIR": "/run/icloud-api-installation"} {
			if v := vars[k]; v != "" && v != expected {
				return s, errors.New("custom credential paths are not supported")
			}
		}
	}
	vars := p.Services[api].Environment
	for k, path := range map[string]string{
		"ICLOUD_API_KEYS_DIR":        "/app/keys",
		"ICLOUD_API_ADMIN_PATH_FILE": "/app/keys/admin-path",
	} {
		if v := vars[k]; v != "" && v != path {
			return s, errors.New("automatic backup requires the active key directory and admin path")
		}
	}
	if vars["ICLOUD_API_INBOX_STATE_PATH"] != "/app/viewer/mail-viewer-reads.db" || vars["ICLOUD_API_MAIL_CONTENT_DIR"] != "/app/mail-archive" ||
		vars["ICLOUD_API_MASTER_KEY_FILE"] != "/app/keys/master.key" || vars["ICLOUD_API_DATABASE_URL"] != "" || vars["ICLOUD_API_MASTER_KEY"] != "" ||
		vars["ICLOUD_API_ADMIN_PATH"] != "" || vars["ICLOUD_API_ADMIN_PASSWORD"] != "" || vars["ICLOUD_API_OAUTH_TOKEN"] != "" {
		return s, errors.New("automatic backup requires standard volumes and self-contained keys")
	}
	if s.API.Image == r.image {
		return s, errors.New("candidate is already running")
	}
	return s, nil
}
func tag(id string) string { return "yuond-local/api:" + strings.TrimPrefix(id, "sha256:") }

func (r release) pinned(ctx context.Context, id string) error {
	b, err := r.run(ctx, nil, "docker", "image", "inspect", "--format", "{{.Id}}", tag(id))
	if err != nil || strings.TrimSpace(string(b)) != id {
		return errors.New("pinned image changed")
	}
	return nil
}
func (r release) start(ctx context.Context, s snapshot, id string, check bool) error {
	if err := r.pinned(ctx, id); err != nil {
		return err
	}
	if _, err := r.compose(ctx, tag(id), "up", "--no-build", "--no-deps", "--pull", "never", "--wait", "--wait-timeout", "120", api); err != nil {
		return errors.New("API did not become healthy")
	}
	c, err := r.current(ctx, api)
	if err != nil || c.Image != id {
		return errors.New("unexpected API after switch")
	}
	actual, err := s.model.check(api, c)
	if err != nil {
		return err
	}
	if !maps.Equal(actual, s.files) {
		return errors.New("API volume sources changed during release")
	}
	pg, err := r.current(ctx, "postgres")
	if err != nil || pg.ID != s.PG.ID {
		return errors.New("database container changed during release")
	}
	body, err := r.run(ctx, nil, "docker", "exec", c.ID, "wget", "-q", "-O", "-", "-T", "4", "http://127.0.0.1:8080/healthz")
	var h struct {
		Events bool `json:"mail_events"`
	}
	if err != nil || json.Unmarshal(body, &h) != nil || !h.Events {
		return errors.New("mail events unavailable")
	}
	if check {
		if _, err = r.run(ctx, nil, "docker", "exec", c.ID, "wget", "-q", "-O", "/dev/null", "-T", "4", "http://127.0.0.1:8080/readyz"); err != nil {
			return errors.New("readiness failed")
		}
		if _, err = r.run(ctx, nil, "docker", "exec", c.ID, "/app/mail-check"); err != nil {
			return errors.New("database check failed")
		}
	}
	return nil
}

func (r release) backup(ctx context.Context, s snapshot) error {
	raw, err := r.run(ctx, nil, "mail-backup", "-out", r.out, "-container", s.PG.ID, "-state", filepath.Join(s.files["/app/viewer"], "mail-viewer-reads.db"),
		"-keys", s.files["/app/keys"], "-archive", s.files["/app/mail-archive"])
	m := receipt.FindSubmatch(raw)
	if err != nil || len(m) != 3 || filepath.Dir(string(m[1])) != r.out {
		return errors.New("failed to obtain recovery set")
	}
	if _, err = r.run(ctx, nil, "mail-backup", "-verify", string(m[1]), "-digest", string(m[2])); err != nil {
		return errors.New("recovery set verification failed")
	}
	fmt.Printf("verified recovery set %s manifest-sha256=%s\n", filepath.Base(string(m[1])), m[2])
	return nil
}

func verifyOutput(path string, s snapshot) error {
	if err := opsfs.Disjoint(path); err != nil {
		return err
	}
	for _, container := range []target{s.API, s.PG} {
		for _, m := range container.Mounts {
			if m.Source != "" {
				if err := opsfs.Disjoint(path, m.Source); err != nil {
					return err
				}
			}
		}
	}
	if _, e := os.Lstat(path); !os.IsNotExist(e) {
		return opsfs.PrivateDir(path)
	}
	return nil
}
func (r release) execute(ctx context.Context) error {
	s, err := r.inspect(ctx)
	if err != nil {
		return err
	}
	fmt.Printf("project=%s previous=%s candidate=%s apply=%t\n", r.project, s.API.Image, r.image, r.apply)
	if r.out != "" || r.apply {
		if err = verifyOutput(r.out, s); err != nil {
			return err
		}
	}
	if !r.apply {
		return nil
	}
	r.frozen = s.config
	for _, id := range []string{s.API.Image, r.image} {
		if _, err = r.run(ctx, nil, "docker", "image", "tag", id, tag(id)); err != nil {
			return errors.New("pinning images failed")
		}
		if err = r.pinned(ctx, id); err != nil {
			return err
		}
	}
	// No background upgrade, second writer, down -v, or restore over live data.
	_, err = r.run(ctx, nil, "docker", "stop", "--time", "45", s.API.ID)
	if err != nil {
		err = errors.New("could not confirm writer shutdown")
	} else if exit, e := r.run(ctx, nil, "docker", "inspect", "--type", "container", "--format", "{{.State.Status}} {{.State.ExitCode}}", s.API.ID); e != nil || strings.TrimSpace(string(exit)) != "exited 0" {
		err = errors.New("writer shutdown was not clean")
	} else {
		err = r.backup(ctx, s)
	}
	if err != nil {
		restore, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
		defer cancel()
		if _, e := r.run(restore, nil, "docker", "start", s.API.ID); e != nil {
			return errors.Join(err, errors.New("previous container restart failed; keep traffic drained"))
		}
		return errors.Join(err, errors.New("previous container restarted; verify health before restoring traffic"))
	}
	if err = r.start(ctx, s, r.image, true); err != nil {
		restore, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
		defer cancel()
		if e := r.start(restore, s, s.API.Image, false); e != nil {
			return errors.Join(err, errors.New("rollback failed; keep traffic drained"), e)
		}
		return errors.Join(err, errors.New("rolled back to previous image; verify before restoring traffic"))
	}
	fmt.Printf("API ready and mail-check passed; YUOND_API_IMAGE=%s\n", tag(r.image))
	return nil
}

func main() {
	var r release
	flag.StringVar(&r.project, "project", "", "existing local Compose project")
	flag.StringVar(&r.image, "image", "", "candidate image ID (sha256:...)")
	flag.StringVar(&r.out, "out", "", "dedicated 0700 backup root")
	flag.BoolVar(&r.production, "production", true, "include compose.production.yaml")
	flag.BoolVar(&r.apply, "apply", false, "upgrade the API after external traffic and writers have been drained")
	flag.Parse()
	if flag.NArg() != 0 {
		flag.Usage()
		os.Exit(2)
	}
	r.run = command
	if err := runRelease(r); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
func runRelease(r release) error {
	if os.Getenv("ICLOUD_API_MASTER_KEY") != "" {
		return errors.New("external master key is incompatible with full recovery sets")
	}
	if r.apply {
		if _, err := exec.LookPath("mail-backup"); err != nil {
			return errors.New("install mail-backup first")
		}
		f, err := os.OpenFile("/run/lock/yuond-mail-maintenance.lock", os.O_CREATE|os.O_RDWR|syscall.O_NOFOLLOW, 0600)
		if err != nil {
			return err
		}
		defer f.Close()
		if err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
			return errors.New("maintenance already running")
		}
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	ctx, cancel := context.WithTimeout(ctx, 2*time.Hour)
	defer cancel()
	return r.execute(ctx)
}

package docker

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

const previous80 = "d58b9a62ad26414f3553e8cc9fe4e9da790170b7"
const socket80 = "unix:///var/run/docker.sock"
const api80 = "icloud-api"

type fields = map[string]any
type lab80 struct {
	root, project, compose string
}

func check80(t *testing.T, e error) {
	t.Helper()
	if e != nil {
		t.Fatal(e)
	}
}

func newLab80(t *testing.T, compose string) lab80 {
	t.Helper()
	dir, err := filepath.Abs(t.TempDir())
	check80(t, err)
	if compose != "" && !filepath.IsAbs(compose) {
		t.Fatal("use an absolute DOCKER_COMPOSE_BIN")
	}
	return lab80{dir, "yuond80" + strings.ToLower(rand.Text()[:16]), compose}
}

// No operator context, .env, project, remote engine address or credentials.
// Config-only mode also supports the standalone Compose binary.
func (l lab80) command(ctx context.Context, args ...string) *exec.Cmd {
	exe := l.compose
	if exe == "" {
		exe = "docker"
		args = append([]string{"--host", socket80, "compose"}, args...)
	}
	cmd := exec.CommandContext(ctx, exe, args...)
	cmd.Env = []string{"HOME=" + l.root, "PATH=" + os.Getenv("PATH"), "PUBLIC_SHORT_ORIGIN=https://links.example.test"}
	return cmd
}

func (l lab80) flags(files ...string) []string {
	args := []string{"--env-file", os.DevNull, "--project-name", l.project}
	for _, f := range files {
		args = append(args, "-f", f)
	}
	return args
}

func (l lab80) config(t *testing.T, files ...string) fields {
	t.Helper()
	cmd := l.command(t.Context(), append(l.flags(files...), "config", "--format", "json")...)
	b, e := cmd.Output()
	if x, ok := e.(*exec.ExitError); ok {
		t.Fatalf("Compose config %v: %s", files, x.Stderr)
	}
	check80(t, e)
	var out fields
	check80(t, json.Unmarshal(b, &out))
	return out
}

var durable80 = []string{"postgres_data", "postgres_config", "installation_state", "icloud_api_data", "icloud_api_keys", "icloud_api_mail_archive", "viewer_state"}

// Generate a minimum allow-list from the production model. No host settings
// propagate, including fixed container names, DNS, device access and binds.
func (l lab80) plan(t *testing.T, step string) string {
	prod := l.config(t, "../compose.yaml", "../compose.production.yaml", "../../maddy/compose.yaml")["services"].(fields)
	volumes := fields{"maddy_data": fields{}, "reader": fields{}, "restored_reader": fields{}, "postgres_socket": fields{}, "restored_postgres_socket": fields{}}
	var snapshots []string
	for _, v := range durable80 {
		volumes[v] = fields{}
		volumes["restored_"+v] = fields{}
		snapshots = append(snapshots, v+":/src/"+v+":ro", "restored_"+v+":/dst/"+v)
	}
	services := fields{}
	needed := []string{api80, "postgres", "maddy"}
	if len(prod) != len(needed) {
		t.Fatal("unexpected production services")
	}
	for _, key := range needed {
		orig := prod[key].(fields)
		// Every HTTP request emits an access log. At several thousand requests
		// per second, an unbounded json-file driver can exhaust the host disk.
		s := fields{"restart": "no", "logging": fields{
			"driver": "json-file", "options": fields{"max-size": "8m", "max-file": "3"},
		}}
		services[key] = s
		for _, k := range []string{"environment", "depends_on", "read_only", "cap_drop", "security_opt", "tmpfs", "stop_grace_period", "mem_limit", "memswap_limit", "deploy"} {
			if orig[k] != nil {
				s[k] = orig[k]
			}
		}
		if key == "maddy" {
			if orig["image"] != "foxcpp/maddy:0.9.8" {
				t.Fatal("review Maddy image change")
			}
			s["image"] = orig["image"]
			s["user"] = "10001:10001"
			s["entrypoint"] = []string{"/bin/maddy", "--config", "/data/maddy.conf"}
			s["command"] = []string{"run"}
			s["volumes"] = []string{"maddy_data:/data"}
			continue
		}
		source := "current"
		if key == api80 && step == "rollback" {
			source = "previous"
		}
		s["image"] = l.project + "-" + key + ":" + source
		b := fields{"context": filepath.Join(l.root, source), "dockerfile": "Dockerfile", "args": fields{
			"DOCKER_HUB_MIRROR": "docker.io", "GOPROXY": "https://proxy.golang.org,direct", "ALPINE_MIRROR": "dl-cdn.alpinelinux.org",
		}}
		s["build"] = b
		var mounts []fields
		for _, entry := range orig["volumes"].([]any) {
			v := entry.(fields)
			if v["type"] == "bind" && (v["target"] == "/app/reader" || v["target"] == "/run/maddy-admin") {
				continue
			}
			name, _ := v["source"].(string)
			if v["type"] != "volume" || volumes[name] == nil {
				t.Fatal("unexpected deployment mount")
			}
			if step != "current" {
				name = "restored_" + name
			}
			ro, _ := v["read_only"].(bool)
			mounts = append(mounts, fields{"source": name, "target": v["target"], "type": "volume", "read_only": ro})
		}
		if key == api80 {
			// Like production, the reader is a separate read-only mount. A fresh
			// volume is populated once from the isolated image, never from a bind.
			name := "reader"
			if step != "current" {
				name = "restored_reader"
			}
			mounts = append(mounts, fields{"source": name, "target": "/app/reader", "type": "volume", "read_only": true})
		}
		s["volumes"] = mounts
		if key == "postgres" {
			b["target"] = "postgres-runtime"
			s["network_mode"] = "none"
			s["command"] = orig["command"]
			s["healthcheck"] = orig["healthcheck"]
		} else {
			env := s["environment"].(fields)
			env["MADDY_IMAP_HOST"], env["MADDY_IMAP_SNI"], env["MADDY_IMAP_PORT"] = "maddy", "maddy", "1993"
			// The historical rollback binary predates scoped matching.
			env["ICLOUD_API_MADDY_CATCHALL"] = strconv.FormatBool(step != "rollback")
			env["ICLOUD_API_ALLOW_WEAK_RECIPIENT_HEADERS"] = strconv.FormatBool(step == "rollback")
			env["ICLOUD_API_IDLE_ENABLED"] = "false"
			if seconds := os.Getenv("YUOND_DOCKER_LIGHT_SECONDS"); seconds != "" && step == "current" {
				env["ICLOUD_API_IDLE_ENABLED"] = "true"
				if seconds == "45" {
					env["IDLE_DISCOVER_INTERVAL_S"] = "5"
				}
			}
			env["ICLOUD_API_COOKIE_SECURE"] = "false" // authenticated in-container loopback only
			env["SSL_CERT_FILE"] = "/lab/maddy-ca.pem"
			if step != "current" {
				env["ICLOUD_API_INIT_EMPTY_STATE"] = "false"
			}
			interval := "2s"
			if os.Getenv("YUOND_DOCKER_LIGHT_SECONDS") == "1800" && step == "current" {
				interval = "30s"
			}
			path := "/readyz"
			if step == "rollback" {
				path = "/healthz"
			}
			s["healthcheck"] = fields{"test": []string{"CMD", "wget", "-q", "-O", "/dev/null", "http://127.0.0.1:8080" + path}, "interval": interval, "timeout": "3s", "retries": 20}
		}
	}
	services["snapshot"] = fields{"image": services["postgres"].(fields)["image"], "entrypoint": []string{"sh", "-eu", "-c"}, "network_mode": "none", "volumes": snapshots}
	doc := fields{"services": services, "networks": fields{"default": fields{"internal": true}}, "volumes": volumes}
	data, e := json.Marshal(doc)
	check80(t, e)
	file := filepath.Join(l.root, step+".json")
	check80(t, os.WriteFile(file, data, 0600))
	check80(t, l.validate(l.config(t, file), step))
	return file
}

func (l lab80) validate(doc fields, step string) error {
	deny := fmt.Errorf("unexpected Docker project boundary at %s", step)
	nets := doc["networks"].(fields)
	net := nets["default"].(fields)
	if doc["name"] != l.project || len(nets) != 1 || net["internal"] != true || net["name"] != l.project+"_default" || net["external"] == true {
		return deny
	}
	vols := doc["volumes"].(fields)
	for name, v := range vols {
		spec := v.(fields)
		if spec["name"] != l.project+"_"+name || spec["external"] == true || spec["driver_opts"] != nil {
			return deny
		}
	}
	services := doc["services"].(fields)
	if len(services) != 4 {
		return deny
	}
	for name, v := range services {
		s := v.(fields)
		if name != "snapshot" {
			logging, _ := s["logging"].(fields)
			opts, _ := logging["options"].(fields)
			if logging["driver"] != "json-file" || opts["max-size"] != "8m" || opts["max-file"] != "3" {
				return deny
			}
		}
		if s["container_name"] != nil || s["ports"] != nil || s["privileged"] == true || s["extra_hosts"] != nil || s["devices"] != nil || s["dns"] != nil {
			return deny
		}
		if name == "postgres" || name == "snapshot" {
			if s["network_mode"] != "none" {
				return deny
			}
		} else if s["network_mode"] != nil || len(s["networks"].(fields)) != 1 {
			return deny
		}
		if name != "maddy" && !strings.HasPrefix(s["image"].(string), l.project+"-") {
			return deny
		}
		for _, entry := range s["volumes"].([]any) {
			x := entry.(fields)
			src, _ := x["source"].(string)
			if x["type"] != "volume" || vols[src] == nil {
				return deny
			}
			switch name {
			case "snapshot":
				target := x["target"].(string)
				if !(target == "/src/"+src && x["read_only"] == true || strings.HasPrefix(src, "restored_") && target == "/dst/"+strings.TrimPrefix(src, "restored_")) {
					return deny
				}
			case api80, "postgres":
				if (step == "current") == strings.HasPrefix(src, "restored_") {
					return deny
				}
			case "maddy":
				if src != "maddy_data" {
					return deny
				}
			}
		}
	}
	return nil
}

func TestDockerPlan80(t *testing.T) {
	bin := os.Getenv("DOCKER_COMPOSE_BIN")
	if bin == "" && os.Getenv("YUOND_DOCKER_LAB") != "true" {
		t.Skip("set DOCKER_COMPOSE_BIN to validate the isolated project offline")
	}
	l := newLab80(t, bin)
	if os.Getenv("YUOND_DOCKER_STAGE") == "true" {
		if len(l.prepare(t)) == 0 {
			t.Fatal("empty Docker payload")
		}
		t.Log("built the isolated client and staged both Git revisions without a daemon")
	}
	for _, step := range []string{"current", "restored", "rollback"} {
		file := l.plan(t, step)
		doc := l.config(t, file)
		api := doc["services"].(fields)[api80].(fields)
		api["ports"] = []string{"8080:8080"}
		if l.validate(doc, step) == nil {
			t.Fatal("published ports accepted")
		}
		delete(api, "ports")
		logging := api["logging"]
		delete(api, "logging")
		if l.validate(doc, step) == nil {
			t.Fatal("unbounded access logs accepted")
		}
		api["logging"] = logging
		api["volumes"].([]any)[0].(fields)["type"] = "bind"
		if l.validate(doc, step) == nil {
			t.Fatal("bind accepted")
		}
		t.Log("validated", step)
	}
}

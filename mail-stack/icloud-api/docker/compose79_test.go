package docker

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// Inspect Compose's merged configuration, without reading the operator's
// .env, opening a Docker socket, publishing ports or modifying any project.
func TestCompose79(t *testing.T) {
	bin := os.Getenv("DOCKER_COMPOSE_BIN")
	if bin == "" {
		t.Skip("set DOCKER_COMPOSE_BIN to the Compose executable")
	}
	if !filepath.IsAbs(bin) {
		t.Fatal("expected an absolute path to Compose")
	}
	type service struct {
		Image   string
		Network string `json:"network_mode"`
		Ports   []struct {
			Host   string `json:"host_ip"`
			Target int
		}
		Volumes []struct {
			Source, Target string
			ReadOnly       bool `json:"read_only"`
		}
		Environment map[string]string
		Deploy      struct{ Replicas int }
	}
	read := func(files ...string) map[string]service {
		t.Helper()
		args := []string{"--project-name", "yuond79", "--env-file", os.DevNull}
		for _, f := range files {
			args = append(args, "-f", f)
		}
		cmd := exec.CommandContext(t.Context(), bin, append(args, "config", "--format", "json")...)
		cmd.Env = []string{"HOME=" + t.TempDir(), "PATH=" + os.Getenv("PATH"), "PUBLIC_SHORT_ORIGIN=https://links.example.test"}
		data, err := cmd.Output()
		if err != nil {
			t.Fatalf("Compose config %v: %v", files, err)
		}
		var cfg struct{ Services map[string]service }
		if err := json.Unmarshal(data, &cfg); err != nil {
			t.Fatal(err)
		}
		for _, s := range cfg.Services {
			for _, v := range s.Volumes {
				if strings.Contains(v.Source, "docker.sock") || strings.Contains(v.Target, "docker.sock") {
					t.Fatal("unexpected docker socket")
				}
			}
		}
		return cfg.Services
	}
	for _, prod := range []bool{false, true} {
		files := []string{"../compose.yaml"}
		if prod {
			files = append(files, "../compose.production.yaml")
		}
		api := read(files...)
		a, p := api["icloud-api"], api["postgres"]
		if len(api) != 2 || p.Network != "none" || len(p.Ports) != 0 || a.Deploy.Replicas != 1 || a.Environment["ICLOUD_API_VIEWER_OWNER"] != "true" {
			t.Fatal("expected one owner and a private database")
		}
		if len(a.Ports) != 2 || a.Network == "host" {
			t.Fatal("unexpected API ports")
		}
		seen := map[int]bool{}
		for _, port := range a.Ports {
			if port.Host != "127.0.0.1" {
				t.Fatal("public API bind")
			}
			seen[port.Target] = true
		}
		if !seen[8080] || !seen[1993] {
			t.Fatal("missing API or IMAPS port")
		}
		mounts := map[string]bool{"/var/run/postgresql": true, "/run/icloud-api-database": true, "/app/keys": false, "/app/viewer": false, "/app/mail-archive": false, "/app/reader": true}
		if prod {
			mounts["/run/maddy-admin"] = true
			if a.Environment["ICLOUD_API_COOKIE_SECURE"] != "true" || a.Environment["PUBLIC_SHORT_ORIGIN"] != "https://links.example.test" {
				t.Fatal("production overlay missing")
			}
		}
		for _, v := range a.Volumes {
			if ro, ok := mounts[v.Target]; ok && v.ReadOnly == ro {
				delete(mounts, v.Target)
			}
		}
		if len(mounts) > 0 {
			t.Fatalf("missing mounts or wrong access: %v", mounts)
		}
	}
	services := read("../../maddy/compose.yaml")
	m := services["maddy"]
	if len(services) != 1 || m.Image != "foxcpp/maddy:0.9.8" || m.Network != "host" || len(m.Volumes) != 1 || m.Volumes[0].Target != "/data" || m.Volumes[0].ReadOnly {
		t.Fatal("unexpected Maddy deployment layout")
	}
}

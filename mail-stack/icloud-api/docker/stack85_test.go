package docker

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"
)

// The edge only sees loopback traffic in the disposable API network
// namespace. Preserve the eight real loopback sources without trusting a
// forwarded header. No bind mounts, host ports, access logs or TLS secrets.
const edge85 = `daemon off;
worker_processes 1;
pid /tmp/nginx.pid;
error_log stderr warn;
events { worker_connections 256; }
http {
  access_log off;
  client_body_temp_path /tmp/client;
  proxy_temp_path /tmp/proxy;
  fastcgi_temp_path /tmp/fastcgi;
  scgi_temp_path /tmp/scgi;
  uwsgi_temp_path /tmp/uwsgi;
  server {
    listen 127.0.0.1:18085;
    location / {
      proxy_bind $remote_addr;
      proxy_http_version 1.1;
      proxy_set_header Connection "";
      proxy_set_header Host $http_host;
      proxy_pass http://127.0.0.1:8080;
      proxy_buffering off;
      add_header X-Yuond-Lab-Edge nginx always;
    }
  }
}`

var id85 = regexp.MustCompile("^[0-9a-f]{64}$")

type container85 struct {
	name, id, start string
	cpu             uint64
}

type stack85 struct {
	containers []*container85
	http       *http.Client
	file       *os.File
	zero       time.Time
	samples    int
}

func (l lab80) stack(t *testing.T, ctx context.Context, project string, progress *os.File) *stack85 {
	t.Helper()
	s := &stack85{}
	tr := &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", strings.TrimPrefix(socket80, "unix://"))
	}}
	s.http = &http.Client{Transport: tr, Timeout: 6 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	t.Cleanup(s.http.CloseIdleConnections)
	if progress != nil {
		f, err := progress82(filepath.Join(filepath.Dir(progress.Name()), "stack.csv"))
		check80(t, err)
		s.file = f
		t.Cleanup(func() { check80(t, f.Close()) })
		_, err = fmt.Fprintln(f, "sample,phase,host_ms,service,cpu_ns,memory_bytes,working_bytes,read_bytes,write_bytes,pids,io_reported")
		check80(t, err)
	}
	for _, name := range []string{api80, "postgres", "maddy"} {
		raw, e := l.command(ctx, append(l.flags(project), "ps", "--no-trunc", "-q", name)...).Output()
		check80(t, e)
		id := strings.TrimSpace(string(raw))
		if !id85.MatchString(id) {
			t.Fatal("missing unique service", name)
		}
		s.containers = append(s.containers, &container85{name: name, id: id})
	}
	cmd := l.docker(ctx, "run", "--detach", "--rm", "--network=container:"+s.containers[0].id,
		"--cap-drop=ALL", "--security-opt=no-new-privileges", "--user=10001:10001", "--read-only",
		"--tmpfs=/tmp:rw,noexec,nosuid,size=8m,mode=1777", "--log-driver=json-file", "--log-opt=max-size=1m", "--log-opt=max-file=2",
		"--entrypoint=/bin/sh", "nginx:1.30-alpine", "-ec",
		"printf '%s\\n' \"$1\" >/tmp/lab.conf; exec nginx -p /tmp/ -c /tmp/lab.conf -e stderr", "edge", edge85)
	cmd.Stderr = os.Stderr
	raw, err := cmd.Output()
	check80(t, err)
	edge := strings.TrimSpace(string(raw))
	if !id85.MatchString(edge) {
		t.Fatal("missing edge id")
	}
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		check80(t, l.docker(cleanup, "stop", "-t", "5", edge).Run())
	})
	s.containers = append(s.containers, &container85{name: "nginx", id: edge})
	for deadline := time.Now().Add(15 * time.Second); ; time.Sleep(250 * time.Millisecond) {
		if l.docker(ctx, "exec", edge, "wget", "-q", "-O", "/dev/null", "http://127.0.0.1:18085/readyz").Run() == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("lab edge unavailable")
		}
	}
	s.identity(t, ctx, l)
	return s
}

func (s *stack85) identity(t *testing.T, ctx context.Context, l lab80) {
	t.Helper()
	for _, c := range s.containers {
		raw, e := l.docker(ctx, "inspect", "--type", "container", "--format", "{{.Id}} {{.State.Running}} {{.RestartCount}} {{.State.StartedAt}}", c.id).Output()
		check80(t, e)
		got := strings.TrimSpace(string(raw))
		if !strings.HasPrefix(got, c.id+" true 0 ") || (c.start != "" && got != c.start) {
			t.Fatal("container restarted", c.name)
		}
		c.start = got
	}
}

type stats85 struct {
	ID  string `json:"id"`
	CPU struct {
		Usage struct {
			Total uint64 `json:"total_usage"`
		} `json:"cpu_usage"`
	} `json:"cpu_stats"`
	Memory struct {
		Usage uint64            `json:"usage"`
		Stats map[string]uint64 `json:"stats"`
	} `json:"memory_stats"`
	PIDs struct {
		Current uint64 `json:"current"`
	} `json:"pids_stats"`
	Block struct {
		Bytes []struct {
			Op    string
			Value uint64
		} `json:"io_service_bytes_recursive"`
	} `json:"blkio_stats"`
}

func (v stats85) record(c *container85, index int, phase string, ms int64) (string, error) {
	working := v.Memory.Usage
	inactive, ok := v.Memory.Stats["total_inactive_file"]
	if !ok {
		inactive = v.Memory.Stats["inactive_file"]
	}
	if inactive < working {
		working -= inactive
	}
	cpu := v.CPU.Usage.Total
	// Moby 28's one-shot response omits ID on running Linux containers.
	// The local socket URL selects one full ID without redirects; inspect
	// verifies that ID, start time and restart count on both sides of the run.
	if v.ID != "" && v.ID != c.id {
		return "", fmt.Errorf("wrong container for %s", c.name)
	}
	if cpu == 0 || cpu < c.cpu || working == 0 || v.PIDs.Current == 0 {
		return "", fmt.Errorf("invalid or reset sample for %s (cpu=%d last=%d working=%d pids=%d)", c.name, cpu, c.cpu, working, v.PIDs.Current)
	}
	c.cpu = cpu
	var read, write uint64
	reported := 0
	for _, io := range v.Block.Bytes {
		switch strings.ToLower(io.Op) {
		case "read":
			read += io.Value
			reported = 1
		case "write":
			write += io.Value
			reported = 1
		}
	}
	return fmt.Sprintf("%d,%s,%d,%s,%d,%d,%d,%d,%d,%d,%d", index, phase, ms, c.name, cpu, v.Memory.Usage, working, read, write, v.PIDs.Current, reported), nil
}

// The authenticated in-container scheduler never waits on telemetry. Docker
// counters include the light client in the API container; separate process
// counters in windows.log exclude it. Never publish the raw engine response.
func (s *stack85) sample(t *testing.T, ctx context.Context, phase string) {
	t.Helper()
	if s.zero.IsZero() {
		s.zero = time.Now()
	}
	for _, c := range s.containers {
		req, e := http.NewRequestWithContext(ctx, "GET", "http://docker/v1.45/containers/"+c.id+"/stats?stream=false&one-shot=true", nil)
		check80(t, e)
		resp, e := s.http.Do(req)
		check80(t, e)
		var v stats85
		e = json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&v)
		resp.Body.Close()
		check80(t, e)
		if resp.StatusCode != http.StatusOK {
			t.Fatal("Docker stats unavailable", c.name)
		}
		record, e := v.record(c, s.samples, phase, time.Since(s.zero).Milliseconds())
		check80(t, e)
		if s.file != nil {
			_, e = fmt.Fprintln(s.file, record)
			check80(t, e)
		}
	}
	if s.file != nil {
		check80(t, s.file.Sync())
	}
	s.samples++
}

// Do the database and spool size checks outside the timed interval so a
// psql/du process is never charged to a measured idle window.
func (s *stack85) storage(t *testing.T, ctx context.Context, l lab80, phase string) {
	t.Helper()
	pg, e := l.docker(ctx, "exec", s.containers[1].id, "/usr/local/bin/icloud-api-postgres-entrypoint", "psql", "-XAtqc",
		"SELECT pg_database_size(current_database()),pg_total_relation_size('mail_events'),count(*) FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()").Output()
	check80(t, e)
	cols := strings.Split(strings.TrimSpace(string(pg)), "|")
	if len(cols) != 3 {
		t.Fatal("database size unavailable")
	}
	spool, e := l.docker(ctx, "exec", s.containers[2].id, "du", "-sk", "/data").Output()
	check80(t, e)
	info := strings.Fields(string(spool))
	if len(info) != 2 || info[1] != "/data" {
		t.Fatal("spool size unavailable")
	}
	vals := make([]uint64, 4)
	for i, raw := range append(cols, info[0]) {
		vals[i], e = strconv.ParseUint(raw, 10, 64)
		check80(t, e)
	}
	t.Logf("storage=%s pg_bytes=%d events_bytes=%d pg_clients=%d maddy_kib=%d", phase, vals[0], vals[1], vals[2], vals[3])
}

func TestStackCounters85(t *testing.T) {
	var v stats85
	check80(t, json.Unmarshal([]byte(`{"id":"test","cpu_stats":{"cpu_usage":{"total_usage":42}},"memory_stats":{"usage":300,"stats":{"inactive_file":75}},"blkio_stats":{"io_service_bytes_recursive":[{"op":"read","value":11},{"op":"Write","value":17}]},"pids_stats":{"current":2}}`), &v))
	c := &container85{name: "nginx", id: "test"}
	line, e := v.record(c, 1, "before", 123)
	if e != nil || line != "1,before,123,nginx,42,300,225,11,17,2,1" {
		t.Fatal(line, e)
	}
	v.ID = ""
	if _, e = v.record(c, 2, "before", 124); e != nil {
		t.Fatal("one-shot counters rejected", e)
	}
	if _, e = (stats85{}).record(c, 2, "before", 124); e == nil {
		t.Fatal("empty response accepted")
	}
	v.CPU.Usage.Total = 1
	if _, e = v.record(c, 1, "before", 124); e == nil {
		t.Fatal("reset accepted")
	}
	v.ID = "other"
	v.CPU.Usage.Total = 44
	if _, e = v.record(c, 1, "before", 125); e == nil {
		t.Fatal("replacement accepted")
	}
}

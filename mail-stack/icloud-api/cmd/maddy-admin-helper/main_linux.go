// Command maddy-admin-helper is the privileged, local-only Maddy controller.
// Install on the Maddy host, never alongside the public web process.
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"log"
	"net"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"sync"
	"syscall"
	"time"

	"icloud-api/internal/relay"
)

func env(name, def string) string {
	if value := os.Getenv(name); value != "" {
		return value
	}
	return def
}

func main() {
	cfg := relay.FromEnv()
	cfg.Host = env("MADDY_IMAP_CONNECT_HOST", "127.0.0.1")
	defaultGroup, err := strconv.Atoi(env("MADDY_ADMIN_GID", "10001"))
	if err != nil {
		log.Fatal("invalid MADDY_ADMIN_GID")
	}
	group := flag.Int("gid", defaultGroup, "socket group")
	flag.StringVar(&cfg.Socket, "socket", cfg.Socket, "Unix socket")
	conf := flag.String("conf", env("MADDY_CONF_PATH", "/opt/maddy/data/maddy.conf"), "Maddy configuration mounted in /data")
	script := flag.String("add-script", os.Getenv("MADDY_ADD_DOMAIN_SCRIPT"), "optional legacy add-domain executable (absolute path)")
	flag.Parse()
	if *group < 0 || cfg.Port < 1 || cfg.Port > 65535 || !filepath.IsAbs(*conf) || !filepath.IsAbs(cfg.Socket) || (*script != "" && !filepath.IsAbs(*script)) {
		log.Fatal("invalid helper configuration")
	}
	h := &host{cfg: cfg, conf: *conf, lock: env("MADDY_LOCK_FILE", filepath.Join(filepath.Dir(cfg.Socket), "add-domain.lock")),
		container: env("MADDY_CONTAINER", "maddy"), script: *script, run: command, login: cfg.Verify}
	h.ready = h.waitReady
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	if err := serve(ctx, h, *group); err != nil {
		log.Fatal(err)
	}
}

func listen(path string, gid int) (*net.UnixListener, error) {
	dir := filepath.Dir(path)
	// Never chmod/chown an existing parent, even if a misconfigured
	// --socket points directly into a shared system directory.
	if err := os.Mkdir(dir, 0750); err == nil {
		if err := os.Chown(dir, -1, gid); err != nil {
			return nil, err
		}
		if err := os.Chmod(dir, 0750); err != nil {
			return nil, err
		}
	} else if !os.IsExist(err) {
		return nil, err
	}
	info, err := os.Lstat(dir)
	if err != nil || !info.IsDir() || info.Mode().Perm() != 0750 {
		return nil, errors.New("socket requires a dedicated directory with mode 0750")
	}
	st := info.Sys().(*syscall.Stat_t)
	if st.Uid != uint32(os.Geteuid()) || st.Gid != uint32(gid) {
		return nil, errors.New("unexpected socket directory owner or group")
	}
	// A running helper owns its socket. Only unlink a definitely stale socket,
	// never a regular file, symlink, inaccessible endpoint or busy listener.
	if info, err := os.Lstat(path); err == nil {
		if info.Mode()&os.ModeSocket == 0 {
			return nil, errors.New("refusing to replace non-socket")
		}
		c, err := net.DialTimeout("unix", path, 250*time.Millisecond)
		if err == nil {
			c.Close()
			return nil, errors.New("helper already listening")
		}
		if !errors.Is(err, syscall.ECONNREFUSED) {
			return nil, err
		}
		if err := os.Remove(path); err != nil {
			return nil, err
		}
	} else if !os.IsNotExist(err) {
		return nil, err
	}
	l, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		return nil, err
	}
	if err = os.Chown(path, -1, gid); err != nil {
		l.Close()
		return nil, err
	}
	if err = os.Chmod(path, 0660); err != nil {
		l.Close()
		return nil, err
	}
	return l, nil
}

func serve(ctx context.Context, h *host, gid int) error {
	l, err := listen(h.cfg.Socket, gid)
	if err != nil {
		return err
	}
	defer l.Close()
	stop := context.AfterFunc(ctx, func() { l.Close() })
	defer stop()
	workers := make(chan struct{}, 4)
	var wg sync.WaitGroup
	defer wg.Wait()
	for {
		c, err := l.Accept()
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			return err
		}
		select {
		case workers <- struct{}{}:
			wg.Go(func() { defer func() { <-workers }(); h.respond(ctx, c) })
		default:
			c.Close()
		}
	}
}
func (h *host) respond(ctx context.Context, c net.Conn) {
	defer c.Close()
	if c.SetReadDeadline(time.Now().Add(4*time.Second)) != nil {
		return
	}
	var req relay.Request
	reader := bufio.NewReaderSize(c, 4096)
	line, err := reader.ReadSlice('\n')
	resp := failure("invalid request")
	if err == nil && json.Unmarshal(line, &req) == nil {
		op := *h
		if req.StageFirst && req.Action == "provision_relay_mailbox" {
			op.beforeCreate = func(prep relay.Response) error {
				if err := c.SetDeadline(time.Now().Add(6 * time.Second)); err != nil {
					return err
				}
				if err := json.NewEncoder(c).Encode(prep); err != nil {
					return err
				}
				line, err := reader.ReadSlice('\n')
				var receipt struct {
					Staged bool `json:"staged"`
				}
				if err != nil || json.Unmarshal(line, &receipt) != nil || !receipt.Staged {
					return errors.New("no durable receipt")
				}
				return nil
			}
		}
		resp = op.handle(ctx, req)
		if req.StageFirst {
			resp.Password = ""
		}
	}
	if c.SetWriteDeadline(time.Now().Add(4*time.Second)) != nil {
		return
	}
	_ = json.NewEncoder(c).Encode(resp)
}

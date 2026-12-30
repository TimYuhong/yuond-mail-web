// Command maddy-admin-helper is the privileged, local-only Maddy controller.
// Install on the Maddy host, never alongside the public web process.
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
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
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	if err := run(ctx, os.Args[1:], os.Stdout); err != nil && !errors.Is(err, flag.ErrHelp) {
		log.Fatal(err)
	}
}

// Maintenance commands are host-local only. The Unix protocol exposes
// three fixed actions and never accepts paths, container names or executables.
func run(ctx context.Context, args []string, out io.Writer) error {
	cfg := relay.FromEnv()
	cfg.Host = env("MADDY_IMAP_CONNECT_HOST", "127.0.0.1")
	defaultGroup, err := strconv.Atoi(env("MADDY_ADMIN_GID", "10001"))
	if err != nil {
		return errors.New("invalid MADDY_ADMIN_GID")
	}
	fs := flag.NewFlagSet("maddy-admin-helper", flag.ContinueOnError)
	fs.Usage = func() {
		fmt.Fprintln(fs.Output(), "usage: maddy-admin-helper [flags] [add-domain DOMAIN | sync-cert]")
		fs.PrintDefaults()
	}
	group := fs.Int("gid", defaultGroup, "socket group")
	fs.StringVar(&cfg.Socket, "socket", cfg.Socket, "Unix socket")
	conf := fs.String("conf", env("MADDY_CONF_PATH", "/opt/maddy/data/maddy.conf"), "Maddy configuration mounted in /data")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *group < 0 || uint64(*group) >= 1<<32-1 || cfg.Port < 1 || cfg.Port > 65535 || !filepath.IsAbs(*conf) || !filepath.IsAbs(cfg.Socket) || !containerName.MatchString(cfg.SNI) {
		return errors.New("invalid helper configuration")
	}
	h := &host{cfg: cfg, conf: *conf, lock: env("MADDY_LOCK_FILE", filepath.Join(filepath.Dir(cfg.Socket), "add-domain.lock")),
		container: env("MADDY_CONTAINER", "maddy"), run: command, login: cfg.Verify}
	if !containerName.MatchString(h.container) || !filepath.IsAbs(h.lock) || h.lock == h.conf || h.lock == cfg.Socket {
		return errors.New("invalid container or lock")
	}
	h.ready = h.waitReady
	var domain string
	switch {
	case fs.NArg() == 0:
	case fs.NArg() == 1 && fs.Arg(0) == "sync-cert":
	case fs.NArg() == 2 && fs.Arg(0) == "add-domain":
		domain, err = relay.Domain(fs.Arg(1))
		if err != nil {
			return err
		}
	default:
		return errors.New("expected add-domain DOMAIN, sync-cert or no arguments")
	}
	// Both the daemon and the wrappers use the same lock directory.
	if fs.NArg() > 0 {
		if err := socketDir(filepath.Dir(cfg.Socket), *group); err != nil {
			return err
		}
	}
	if fs.Arg(0) == "sync-cert" {
		src := env("MADDY_CERT_DIR", filepath.Join("/etc/letsencrypt/live", cfg.SNI))
		if !filepath.IsAbs(src) {
			return errors.New("invalid certificate directory")
		}
		return h.syncCert(ctx, src)
	}
	if h.cfg.Password, err = hostPassword(cfg.Password); err != nil {
		return err
	}
	if domain != "" {
		r := h.handle(ctx, relay.Request{Action: "add_domain", Domain: domain})
		if !r.OK {
			return errors.New(r.Error)
		}
		_, err = fmt.Fprintf(out, "域名 %s 已接入，IMAP 主机 %s，端口 %d，账号 %s\n", r.Domain, cfg.SNI, cfg.Port, r.Mailbox)
		return err
	}
	return serve(ctx, h, *group)
}

func hostPassword(fallback string) (string, error) {
	path := os.Getenv("MADDY_IMAP_PASSWORD_FILE")
	if path == "" && fallback != "" {
		return fallback, nil
	}
	explicit := path != ""
	if !explicit {
		path = "/etc/yuond/maddy-imap-password"
	}
	invalid := errors.New("expected a private IMAP password file")
	if !filepath.IsAbs(path) {
		return "", invalid
	}
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if errors.Is(err, os.ErrNotExist) && !explicit {
		return "", nil
	}
	if err != nil {
		return "", invalid
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil || !st.Mode().IsRegular() || st.Mode().Perm()&0077 != 0 || st.Sys().(*syscall.Stat_t).Uid != uint32(os.Geteuid()) {
		return "", invalid
	}
	data, err := io.ReadAll(io.LimitReader(f, 4097))
	value := strings.TrimSuffix(strings.TrimSuffix(string(data), "\n"), "\r")
	if err != nil || len(data) > 4096 || value == "" || strings.ContainsAny(value, "\r\n\x00") {
		return "", invalid
	}
	return value, nil
}

func socketDir(dir string, gid int) error {
	// Never chmod/chown an existing parent, even if a misconfigured
	// --socket points directly into a shared system directory.
	if err := os.Mkdir(dir, 0750); err == nil {
		if err := os.Chown(dir, -1, gid); err != nil {
			return err
		}
		if err := os.Chmod(dir, 0750); err != nil {
			return err
		}
	} else if !os.IsExist(err) {
		return err
	}
	info, err := os.Lstat(dir)
	if err != nil || !info.IsDir() || info.Mode().Perm() != 0750 {
		return errors.New("socket requires a dedicated directory with mode 0750")
	}
	st := info.Sys().(*syscall.Stat_t)
	if st.Uid != uint32(os.Geteuid()) || st.Gid != uint32(gid) {
		return errors.New("unexpected socket directory owner or group")
	}
	return nil
}

func listen(path string, gid int) (*net.UnixListener, error) {
	if err := socketDir(filepath.Dir(path), gid); err != nil {
		return nil, err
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
			// Preserve the legacy one-line busy response and bound a slow reader.
			if c.SetWriteDeadline(time.Now().Add(200*time.Millisecond)) == nil {
				_ = json.NewEncoder(c).Encode(failure("server busy"))
			}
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

// The helper is a Linux host binary. No container needs Docker privileges.
// The only caller-controlled inputs used by Docker are validated addresses.
package main

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"

	"icloud-api/internal/relay"
	"icloud-api/internal/secure"
)

type host struct {
	beforeCreate          func(relay.Response) error
	cfg                   relay.Config
	conf, lock, container string
	run                   func(context.Context, string, string, ...string) (string, error)
	login                 func(context.Context, string, string) (uint32, error)
	ready                 func(context.Context) error
}

var (
	containerName = regexp.MustCompile("^[a-zA-Z0-9][a-zA-Z0-9_.-]*$")
	domainsLine   = regexp.MustCompile(`(?m)^[ \t]*\$\(local_domains\)[ \t]*=[ \t]*([^\r\n#]*)`)
	routingHeader = regexp.MustCompile(`(?m)^[ \t]*msgpipeline[ \t]+local_routing[ \t]*\{[ \t]*\r?\n`)
)

func domains(content string) []string {
	ds := []string{}
	seen := map[string]bool{}
	for _, m := range domainsLine.FindAllStringSubmatch(content, -1) {
		for _, name := range strings.Fields(m[1]) {
			if d, err := relay.Domain(name); err == nil && !seen[d] {
				ds = append(ds, d)
				seen[d] = true
			}
		}
	}
	return ds
}

func update(conf, d, part string) (string, error) {
	exists := slices.Contains(domains(conf), d)
	if part == "" {
		if exists {
			return conf, nil
		}
		match := domainsLine.FindStringSubmatchIndex(conf)
		if match == nil {
			return "", errors.New("missing local_domains")
		}
		prefix := strings.TrimRight(conf[:match[3]], " \t")
		return prefix + " " + d + conf[len(prefix):], nil
	}
	if !exists {
		return "", errors.New("domain not configured")
	}
	header := routingHeader.FindStringIndex(conf)
	if header == nil {
		return "", errors.New("local_routing not configured")
	}
	addr := part + "@" + d
	exists, err := hasDestination(conf[header[1]:], addr)
	if err != nil {
		return "", err
	}
	if exists {
		return conf, nil
	}
	nl := "\n"
	if strings.HasSuffix(conf[:header[1]], "\r\n") {
		nl = "\r\n"
	}
	rule := strings.Join([]string{"    destination " + addr + " {", "        deliver_to &local_mailboxes", "    }", "", ""}, nl)
	return conf[:header[1]] + rule + conf[header[1]:], nil
}

// Match only a top-level rule in local_routing. Other pipelines,
// nested rewrites, quoted delimiters and comments do not establish delivery.
func hasDestination(block, addr string) (bool, error) {
	entry := regexp.MustCompile(`(?i)^[ \t]*destination[ \t]+` + regexp.QuoteMeta(addr) + `[ \t]*\{`)
	depth := 1
	found := false
	for line := range strings.SplitSeq(block, "\n") {
		if depth == 1 && entry.MatchString(line) {
			found = true
		}
		var quote rune
		escape := false
		for _, c := range line {
			if escape {
				escape = false
				continue
			}
			if c == '\\' {
				escape = true
				continue
			}
			if quote != 0 {
				if quote == c {
					quote = 0
				}
				continue
			}
			if c == '#' {
				break
			}
			switch c {
			case '\'', '"':
				quote = c
			case '{':
				depth++
			case '}':
				depth--
				if depth == 0 {
					return found, nil
				}
			}
		}
	}
	return false, errors.New("incomplete local_routing block")
}

func failure(msg string) relay.Response { return relay.Response{Error: msg} }

func (h *host) handle(ctx context.Context, req relay.Request) relay.Response {
	switch req.Action {
	case "list_domains":
		if st, err := os.Lstat(h.conf); err != nil || !st.Mode().IsRegular() {
			return failure("invalid configuration path")
		}
		conf, err := os.ReadFile(h.conf)
		if err != nil {
			return failure("cannot read maddy.conf")
		}
		return relay.Response{OK: true, Domains: domains(string(conf))}
	case "add_domain", "provision_relay_mailbox":
	default:
		return failure("unknown action")
	}
	d, err := relay.Domain(req.Domain)
	if err != nil {
		return failure("invalid domain")
	}
	var part string
	if req.Action == "provision_relay_mailbox" {
		part, err = relay.LocalPart(req.LocalPart)
		if err != nil {
			return failure(err.Error())
		}
	}
	limit := 48 * time.Second
	if part == "" {
		limit = 27 * time.Second
	}
	ctx, cancel := context.WithTimeout(ctx, limit)
	defer cancel()
	lock, err := acquire(ctx, h.lock)
	if err != nil {
		return failure("cannot acquire maddy lock")
	}
	defer lock.Close()
	return h.apply(ctx, d, part)
}

// Shared by credential provisioning, direct host commands and certificate publication.
func acquire(ctx context.Context, path string) (*os.File, error) {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR|syscall.O_NOFOLLOW, 0600)
	if err != nil {
		return nil, err
	}
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() {
		f.Close()
		return nil, errors.New("invalid lock")
	}
	timeout, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	for {
		if err := timeout.Err(); err != nil {
			f.Close()
			return nil, err
		}
		err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
		if err == nil {
			return f, nil
		}
		if !errors.Is(err, syscall.EWOULDBLOCK) {
			f.Close()
			return nil, err
		}
		select {
		case <-timeout.Done():
			f.Close()
			return nil, timeout.Err()
		case <-time.After(80 * time.Millisecond):
		}
	}
}

func (h *host) apply(ctx context.Context, d, part string) (resp relay.Response) {
	info, err := os.Lstat(h.conf)
	if err != nil || !info.Mode().IsRegular() {
		return failure("invalid configuration path")
	}
	old, err := os.ReadFile(h.conf)
	if err != nil {
		return failure("cannot read maddy.conf")
	}
	modified, err := update(string(old), d, part)
	if err != nil {
		return failure(err.Error())
	}
	changed := modified != string(old)
	addr := "inbox@" + d
	if part != "" {
		addr = part + "@" + d
	}
	has := func(what string) (bool, error) {
		out, err := h.run(ctx, "", "docker", "exec", h.container, "maddy", what, "list")
		if err != nil {
			return false, err
		}
		for row := range strings.SplitSeq(out, "\n") {
			if strings.EqualFold(strings.TrimSpace(row), addr) {
				return true, nil
			}
		}
		return false, nil
	}
	creds, err := has("creds")
	if err != nil {
		return failure("cannot list credentials")
	}
	acct, err := has("imap-acct")
	if err != nil {
		return failure("cannot list accounts")
	}
	if part != "" && (creds || acct) {
		return failure("mailbox_already_exists")
	}
	pw := h.cfg.Password
	if part != "" {
		pw, err = secure.RandomToken(24)
		if err != nil {
			return failure("unable to generate credentials")
		}
	}
	if !creds && (pw == "" || strings.ContainsAny(pw, "\r\n\x00")) {
		return failure("IMAP password not configured")
	}
	restart := changed
	if !changed {
		// Recover interrupted publication even when the config is idempotent.
		started, err := h.run(ctx, "", "docker", "inspect", "-f", "{{.State.StartedAt}}", h.container)
		if err != nil {
			return failure("cannot check Maddy state")
		}
		stamp, err := time.Parse(time.RFC3339Nano, strings.TrimSpace(started))
		if err != nil {
			return failure("unknown Maddy state")
		}
		restart = info.ModTime().After(stamp)
	}
	if part != "" && h.beforeCreate != nil {
		if err := h.beforeCreate(relay.Response{Preparing: true, Address: addr, Host: h.cfg.SNI, Port: h.cfg.Port, Password: pw}); err != nil {
			return failure("staging not acknowledged")
		}
	}
	var published, createdCreds, createdAccount, restarted bool
	defer func() {
		if resp.OK {
			return
		}
		// Never remove an account or credential we did not create. Do not expose
		// raw Docker, IMAP or command output to the client or the system journal.
		restore, cancel := context.WithTimeout(context.WithoutCancel(ctx), 14*time.Second)
		defer cancel()
		cleanupFailed := false
		for _, op := range []struct {
			kind    string
			created bool
		}{{"imap-acct", createdAccount}, {"creds", createdCreds}} {
			if op.created {
				_, err := h.run(restore, "y\n", "docker", "exec", "-i", h.container, "maddy", op.kind, "remove", "-y", addr)
				if err != nil {
					cleanupFailed = true
				}
			}
		}
		if published {
			if err := h.install(restore, info, old, false); err != nil {
				cleanupFailed = true
			} else if restarted {
				if err := h.restart(restore); err != nil {
					cleanupFailed = true
				}
			}
		}
		if cleanupFailed {
			resp = failure(relay.RollbackFailure)
		}
	}()
	if changed {
		if err := h.install(ctx, info, []byte(modified), true); err != nil {
			return failure("configuration verification failed")
		}
		published = true
	}
	if !creds {
		if _, err := h.run(ctx, pw+"\n", "docker", "exec", "-i", h.container, "maddy", "creds", "create", addr); err != nil {
			if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
				return failure(relay.RollbackFailure)
			}
			return failure("failed to create credentials")
		}
		createdCreds = true
	}
	if !acct {
		if _, err := h.run(ctx, "", "docker", "exec", h.container, "maddy", "imap-acct", "create", addr); err != nil {
			if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
				return failure(relay.RollbackFailure)
			}
			return failure("failed to create mailbox")
		}
		createdAccount = true
	}
	if restart {
		restarted = true
		if err := h.restart(ctx); err != nil {
			return failure("Maddy restart failed")
		}
	}
	if part == "" {
		return relay.Response{OK: true, Domain: d, Mailbox: addr}
	}
	uid, err := h.login(ctx, addr, pw)
	if err != nil || uid == 0 {
		return failure("IMAPS verification failed")
	}
	return relay.Response{OK: true, Address: addr, Host: h.cfg.SNI, Port: h.cfg.Port, Password: pw, UIDValidity: uid}
}

// Verify a sibling file using the running server's own version, then atomically
// publish. Preserve the old inode's owner and mode (Maddy may run as non-root).
func (h *host) install(ctx context.Context, info os.FileInfo, content []byte, verify bool) error {
	var check func(string) error
	if verify {
		check = func(path string) error {
			_, err := h.run(ctx, "", "docker", "exec", h.container, "maddy", "-config", "/data/"+filepath.Base(path), "verify-config")
			return err
		}
	}
	return publish(h.conf, info, info.Mode().Perm(), content, check)
}

func publish(target string, info os.FileInfo, mode os.FileMode, content []byte, check func(string) error) error {
	dir := filepath.Dir(target)
	f, err := os.CreateTemp(dir, ".yuond-maddy-*")
	if err != nil {
		return err
	}
	path := f.Name()
	defer os.Remove(path)
	defer f.Close()
	if _, err = f.Write(content); err != nil {
		return err
	}
	if info != nil && os.Geteuid() == 0 {
		st := info.Sys().(*syscall.Stat_t)
		if err = f.Chown(int(st.Uid), int(st.Gid)); err != nil {
			return err
		}
	}
	if err = f.Chmod(mode); err != nil {
		return err
	}
	if err = f.Sync(); err != nil {
		return err
	}
	if err = f.Close(); err != nil {
		return err
	}
	if check != nil {
		if err = check(path); err != nil {
			return err
		}
	}
	if err = os.Rename(path, target); err != nil {
		return err
	}
	if d, err := os.Open(dir); err == nil {
		_ = d.Sync()
		d.Close()
	}
	return nil
}

func (h *host) restart(ctx context.Context) error {
	if _, err := h.run(ctx, "", "docker", "restart", h.container); err != nil {
		return err
	}
	return h.ready(ctx)
}

func (h *host) waitReady(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	dialer := net.Dialer{Timeout: time.Second}
	for {
		out, err := h.run(ctx, "", "docker", "inspect", "-f", "{{.State.Running}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}", h.container)
		if err == nil && strings.HasPrefix(out, "true|") && !strings.Contains(out, "unhealthy") {
			conn, err := dialer.DialContext(ctx, "tcp", net.JoinHostPort(h.cfg.Host, strconv.Itoa(h.cfg.Port)))
			if err == nil {
				conn.Close()
				return nil
			}
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(400 * time.Millisecond):
		}
	}
}

type commandOutput struct{ data bytes.Buffer }

func (o *commandOutput) Write(p []byte) (int, error) {
	if o.data.Len()+len(p) > 4<<20 {
		return 0, io.ErrShortWrite
	}
	return o.data.Write(p)
}

func command(ctx context.Context, stdin, name string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "HOME=" + os.Getenv("HOME")}
	cmd.WaitDelay = time.Second
	if stdin != "" {
		cmd.Stdin = strings.NewReader(stdin)
	}
	var out commandOutput
	cmd.Stdout = &out
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
		return "", err
	}
	return out.data.String(), nil
}

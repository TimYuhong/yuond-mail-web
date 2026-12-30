// Package relay owns the restricted Maddy wire protocol, DNS projection and
// per-account onboarding. It does not start watchers or background jobs.
package relay

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"net"
	"os"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

type Config struct {
	Socket, Host, SNI, Password string
	Port                        int
}

func FromEnv() Config {
	env := func(k, d string) string {
		if v := strings.TrimSpace(os.Getenv(k)); v != "" {
			return v
		}
		return d
	}
	port, _ := strconv.Atoi(env("MADDY_IMAP_PORT", "993"))
	return Config{Socket: env("MADDY_ADMIN_SOCKET", "/run/maddy-admin/admin.sock"), Host: env("MADDY_IMAP_HOST", "192.0.2.10"), SNI: strings.ToLower(env("MADDY_IMAP_SNI", "mail.example.org")), Port: port, Password: os.Getenv("MADDY_IMAP_PASSWORD")}
}
func (cfg Config) Local(host string) bool {
	h := normalize(host)
	return h != "" && (h == normalize(cfg.Host) || h == normalize(cfg.SNI) || h == "mail.example.org" || h == "192.0.2.10" || h == "127.0.0.1")
}
func normalize(s string) string { return strings.ToLower(strings.TrimSpace(s)) }

var domainLabel = regexp.MustCompile("^[a-z0-9]([a-z0-9-]*[a-z0-9])?$")
var localPart = regexp.MustCompile("^[a-z0-9][a-z0-9._-]{1,31}$")

func Domain(raw string) (string, error) {
	d := strings.Trim(strings.TrimPrefix(normalize(raw), "@"), ".")
	if !strings.Contains(d, ".") || len(d) > 253 {
		return "", errors.New("invalid domain")
	}
	for part := range strings.SplitSeq(d, ".") {
		if !domainLabel.MatchString(part) {
			return "", errors.New("invalid domain")
		}
		if len(part) > 63 {
			return "", errors.New("invalid domain: label exceeds 63 bytes")
		}
	}
	return d, nil
}
func LocalPart(raw string) (string, error) {
	p := normalize(raw)
	if !localPart.MatchString(p) || strings.Contains(p, "..") || strings.HasSuffix(p, ".") {
		return "", errors.New("invalid local_part")
	}
	switch p {
	case "inbox", "root", "abuse", "postmaster", "mailer-daemon":
		return "", errors.New("reserved local_part: " + p)
	}
	return p, nil
}

type MXRecord struct {
	Priority uint16 `json:"priority"`
	Exchange string `json:"exchange"`
}
type MXResult struct {
	Domain   string     `json:"domain"`
	Expected string     `json:"expected"`
	Records  []MXRecord `json:"records"`
	OK       bool       `json:"mx_ok"`
	Status   string     `json:"mx_status"`
	Error    string     `json:"error"`
}
type LookupMX func(context.Context, string) ([]*net.MX, error)

// Use the operator's DNS policy, with an absolute query name (no search suffix).
func CheckMX(ctx context.Context, d, expected string, lookup LookupMX) MXResult {
	ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	res := MXResult{Domain: d, Expected: expected, Records: []MXRecord{}, Status: "no_mx"}
	records, err := lookup(ctx, d+".")
	if err != nil {
		var dns *net.DNSError
		if !errors.As(err, &dns) || !dns.IsNotFound {
			res.Status = "dns_error"
			res.Error = "MX query failed"
		}
		return res
	}
	for _, r := range records {
		if r != nil {
			res.Records = append(res.Records, MXRecord{r.Pref, strings.TrimSuffix(r.Host, ".")})
		}
	}
	sort.Slice(res.Records, func(i, j int) bool {
		a, b := res.Records[i], res.Records[j]
		if a.Priority == b.Priority {
			return a.Exchange < b.Exchange
		}
		return a.Priority < b.Priority
	})
	for _, r := range res.Records {
		if !strings.EqualFold(r.Exchange, strings.TrimSuffix(expected, ".")) {
			continue
		}
		if r.Priority > res.Records[0].Priority {
			res.Status = "backup_only"
			break
		}
		res.OK = true
		res.Status = "primary_ok"
		if len(res.Records) > 1 && res.Records[1].Priority == r.Priority {
			res.Status = "shared_priority"
		}
		break
	}
	return res
}

type Request struct {
	Action     string `json:"action"`
	Domain     string `json:"domain,omitempty"`
	LocalPart  string `json:"local_part,omitempty"`
	StageFirst bool   `json:"stage_first,omitempty"`
	onPrepare  func(context.Context, string) error
}
type Response struct {
	OK          bool     `json:"ok"`
	Error       string   `json:"error,omitempty"`
	Domains     []string `json:"domains,omitempty"`
	Domain      string   `json:"domain,omitempty"`
	Mailbox     string   `json:"mailbox,omitempty"`
	Address     string   `json:"address,omitempty"`
	Host        string   `json:"imap_host,omitempty"`
	Port        int      `json:"imap_port,omitempty"`
	Password    string   `json:"password,omitempty"`
	UIDValidity uint32   `json:"uid_validity,omitempty"`
	Preparing   bool     `json:"preparing,omitempty"`
}

func (cfg Config) Call(ctx context.Context, p Request) (Response, error) {
	var r Response
	timeout := 35 * time.Second
	switch p.Action {
	case "list_domains":
		timeout = 10 * time.Second
	case "provision_relay_mailbox":
		timeout = 65 * time.Second
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	conn, err := (&net.Dialer{}).DialContext(ctx, "unix", cfg.Socket)
	if err != nil {
		return r, err
	}
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	defer stop()
	if deadline, ok := ctx.Deadline(); ok {
		if err := conn.SetDeadline(deadline); err != nil {
			return r, err
		}
	}
	return cfg.exchange(ctx, conn, p)
}

// The new helper waits for durable encrypted staging before changing the
// host. Older helpers ignore stage_first and reply in a single message.
func (cfg Config) exchange(ctx context.Context, conn net.Conn, p Request) (Response, error) {
	var r Response
	enc := json.NewEncoder(conn)
	if err := enc.Encode(p); err != nil {
		return r, err
	}
	rd := bufio.NewReaderSize(conn, 65536)
	read := func() (Response, error) {
		var msg Response
		line, err := rd.ReadSlice('\n')
		if err != nil {
			return msg, err
		}
		err = json.Unmarshal(line, &msg)
		return msg, err
	}
	first, err := read()
	if err != nil || !first.Preparing {
		return first, err
	}
	if p.Action != "provision_relay_mailbox" || !p.StageFirst || p.onPrepare == nil || first.Address != p.LocalPart+"@"+p.Domain || !strings.EqualFold(first.Host, cfg.SNI) || first.Port != cfg.Port || first.Password == "" {
		return r, errors.New("invalid staging request")
	}
	if err := p.onPrepare(ctx, first.Password); err != nil {
		return r, err
	}
	if err := enc.Encode(struct {
		Staged bool `json:"staged"`
	}{true}); err != nil {
		return r, err
	}
	result, err := read()
	if err == nil && result.OK {
		if result.Address != first.Address || result.Host != first.Host || result.Port != first.Port || result.Preparing || result.Password != "" && result.Password != first.Password {
			return r, errors.New("inconsistent provision result")
		}
		result.Password = first.Password
	}
	return result, err
}

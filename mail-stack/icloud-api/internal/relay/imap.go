package relay

import (
	"bytes"
	"context"
	"crypto/tls"
	"errors"
	"mime"
	"net"
	stdmail "net/mail"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"
	"golang.org/x/net/html/charset"
	"icloud-api/internal/mail"
	"icloud-api/internal/viewer"
)

type Code struct {
	Address    string `json:"address"`
	Found      bool   `json:"found"`
	Code       string `json:"code"`
	Subject    string `json:"subject"`
	ReceivedAt string `json:"received_at"`
}

func (cfg Config) readOnly(ctx context.Context, address, password string, read func(*imapclient.Client, *imap.SelectData) error) error {
	ctx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	if cfg.Host == "" || cfg.SNI == "" || cfg.Port <= 0 || cfg.Port > 65535 || password == "" {
		return errors.New("invalid relay endpoint")
	}
	dial := tls.Dialer{Config: &tls.Config{ServerName: cfg.SNI, MinVersion: tls.VersionTLS12}}
	conn, err := dial.DialContext(ctx, "tcp", net.JoinHostPort(cfg.Host, strconv.Itoa(cfg.Port)))
	if err != nil {
		return err
	}
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	defer stop()
	client := imapclient.New(conn, nil)
	defer client.Close()
	if err = client.Login(address, password).Wait(); err != nil {
		return err
	}
	inbox, err := client.Select("INBOX", &imap.SelectOptions{ReadOnly: true}).Wait()
	if err != nil {
		return err
	}
	return read(client, inbox)
}

func (cfg Config) Verify(ctx context.Context, address, password string) (uint32, error) {
	var uid uint32
	err := cfg.readOnly(ctx, address, password, func(_ *imapclient.Client, box *imap.SelectData) error {
		uid = box.UIDValidity
		if uid == 0 {
			return errors.New("missing UIDVALIDITY")
		}
		return nil
	})
	return uid, err
}

func (cfg Config) FindCode(ctx context.Context, address, password string, since time.Time) (Code, error) {
	r := Code{Address: address}
	err := cfg.readOnly(ctx, address, password, func(client *imapclient.Client, box *imap.SelectData) error {
		return scanInbox(client, box.NumMessages, since, &r)
	})
	return r, err
}

const maxVerifyBytes = 256 << 10

// Bound the metadata fetch as well as the MIME payload. FETCH seq numbers
// are used only once to obtain stable UIDs; expunges cannot change which
// body we later request. EXAMINE + BODY.PEEK leave the read state untouched.
func scanInbox(c *imapclient.Client, count uint32, since time.Time, result *Code) error {
	if count == 0 {
		return nil
	}
	var seq imap.SeqSet
	seq.AddRange(count-min(count, 20)+1, count)
	meta, err := c.Fetch(seq, &imap.FetchOptions{UID: true, Envelope: true, InternalDate: true, RFC822Size: true}).Collect()
	if err != nil {
		return err
	}
	sort.Slice(meta, func(i, j int) bool { return meta[i].UID > meta[j].UID })
	for _, m := range meta {
		if m.UID == 0 || m.RFC822Size <= 0 || m.RFC822Size > maxVerifyBytes || m.Envelope == nil || len(m.Envelope.From) != 1 || !appleHost(m.Envelope.From[0].Host) {
			continue
		}
		when := m.InternalDate
		if when.IsZero() {
			when = m.Envelope.Date
		}
		if when.Before(since) {
			continue
		}
		section := &imap.FetchItemBodySection{Peek: true, Partial: &imap.SectionPartial{Size: maxVerifyBytes}}
		rows, err := c.Fetch(imap.UIDSetNum(m.UID), &imap.FetchOptions{UID: true, BodySection: []*imap.FetchItemBodySection{section}}).Collect()
		if err != nil {
			return err
		}
		if len(rows) != 1 || rows[0].UID != m.UID {
			continue
		}
		raw := rows[0].FindBodySection(section)
		if int64(len(raw)) != m.RFC822Size {
			continue
		}
		subject, code, ok := parseApple(raw)
		if !ok {
			continue
		}
		if code != "" || result.ReceivedAt == "" {
			result.ReceivedAt = when.In(time.FixedZone("UTC+8", 8*3600)).Format("2006-01-02 15:04:05")
			result.Subject = subject
			result.Code = code
			result.Found = code != ""
		}
		if code != "" {
			break
		}
	}
	return nil
}

func appleHost(host string) bool {
	host = strings.TrimSuffix(normalize(host), ".")
	return host == "apple.com" || strings.HasSuffix(host, ".apple.com")
}

var (
	noise      = regexp.MustCompile(`(?i)(?:https?://|mailto:|www\.)[^\s<>"'()]+|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|\b(?:19|20)\d{2}[-/.]\d{1,2}[-/.]\d{1,2}(?:[ T]\d{1,2}:\d{2}(?::\d{2})?)?\b|(?:19|20)\d{2}\s*年|\b(?:19\d{2}|20[0-3]\d)\b`)
	hint       = regexp.MustCompile(`(?i)验证|校验码|安全码|动态码|确认码|一次性(?:密码|代码)|代码|verif(?:y|ication)|passcode|security\s*code|confirmation\s*code|one[-\s]?time\s*(?:code|passcode)|\bcode\b`)
	cue        = regexp.MustCompile(`(?i)(?:验证码|验证代码|校验码|安全码|动态码|确认码|一次性(?:密码|代码)|verification\s*code|verify\s+(?:your|this|email|account)|passcode|security\s*code|confirmation\s*code|one[-\s]?time\s*(?:code|passcode)|\bcode\b)[^\d]{0,40}$`)
	six        = regexp.MustCompile(`(?:^|[^#a-zA-Z0-9])([0-9]{6})(?:$|[^a-zA-Z0-9])`)
	standalone = regexp.MustCompile(`(?m)^\s*([0-9]{6})\s*$`)
)

func parseApple(raw []byte) (string, string, bool) {
	if len(raw) > maxVerifyBytes {
		return "", "", false
	}
	msg, err := stdmail.ReadMessage(bytes.NewReader(raw))
	if err != nil || len(msg.Header["From"]) != 1 {
		return "", "", false
	}
	dec := &mime.WordDecoder{CharsetReader: charset.NewReaderLabel}
	sender, err := (&stdmail.AddressParser{WordDecoder: dec}).Parse(msg.Header.Get("From"))
	if err != nil {
		return "", "", false
	}
	at := strings.LastIndexByte(sender.Address, '@')
	if at < 1 || !appleHost(sender.Address[at+1:]) {
		return "", "", false
	}
	subject, err := dec.DecodeHeader(msg.Header.Get("Subject"))
	if err != nil {
		subject = msg.Header.Get("Subject")
	}
	text, html, _, err := mail.ReadViewerMIME(bytes.NewReader(raw), int64(len(raw)))
	if err != nil {
		return "", "", false
	}
	body := noise.ReplaceAllString(text+"\n"+viewer.VisibleText(html), " ")
	title := noise.ReplaceAllString(subject, " ")
	all := body + "\n" + title
	fallback := ""
	for _, match := range six.FindAllStringSubmatchIndex(all, -1) {
		start, end := match[2], match[3]
		if cue.MatchString(all[max(0, start-256):start]) {
			return subject, all[start:end], true
		}
		if fallback == "" {
			fallback = all[start:end]
		}
	}
	if hint.MatchString(title) || hint.MatchString(body) {
		if m := standalone.FindStringSubmatch(body); m != nil {
			return subject, m[1], true
		}
		if hint.MatchString(title) {
			return subject, fallback, true
		}
	}
	return subject, "", true
}

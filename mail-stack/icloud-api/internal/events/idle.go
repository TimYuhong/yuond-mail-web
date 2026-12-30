package events

import (
	"context"
	"crypto/tls"
	"math/rand/v2"
	"net"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"
	"icloud-api/internal/domain"
)

// IDLE is a wakeup, never another mail reader or queue. The existing syncer
// owns all writes, locking, worker limits and catch-up when already running.
type endpoint struct {
	host, sni, user string
	port            int
}
type mailbox struct {
	endpoint
	ids             []int64
	secret          string
	cancel          context.CancelFunc
	connected       bool
	status          string
	awaitingCatchUp bool
}
type Idle struct {
	adaptive                                    bool
	list                                        func(context.Context) ([]domain.Account, error)
	decrypt                                     func(string) (string, error)
	enqueue                                     func(int64, time.Time) bool
	dial                                        func(context.Context, endpoint) (net.Conn, error)
	perf                                        *Performance
	interval, debounce, backoff                 time.Duration
	wake                                        chan struct{}
	slots                                       chan struct{}
	mu                                          sync.RWMutex
	sessions                                    map[endpoint]*mailbox
	channels                                    map[int64]string
	pushes, coalesced, batches, calls, failures uint64
	renewals, reconnects                        uint64
	lastMS                                      float64
}

func NewIdle(list func(context.Context) ([]domain.Account, error), decrypt func(string) (string, error), enqueue func(int64, time.Time) bool, perf *Performance) *Idle {
	d, err := strconv.Atoi(os.Getenv("IDLE_SYNC_DEBOUNCE_MS"))
	if err != nil || d < 0 || d > 5000 {
		d = 150
	}
	interval, err := strconv.ParseFloat(os.Getenv("IDLE_DISCOVER_INTERVAL_S"), 64)
	if err != nil || !(interval >= 1 && interval <= 3600) {
		interval = 60
	}
	size, err := strconv.Atoi(os.Getenv("IDLE_SYNC_CONCURRENCY"))
	if err != nil || size < 1 || size > 128 {
		size = 8
	}
	adaptive, _ := strconv.ParseBool(os.Getenv("IDLE_ADAPTIVE_SYNC"))
	return &Idle{adaptive: adaptive, list: list, decrypt: decrypt, enqueue: enqueue, dial: dialIMAPS, perf: perf, backoff: time.Second,
		interval: time.Duration(interval * float64(time.Second)), debounce: time.Duration(d) * time.Millisecond,
		wake: make(chan struct{}, 1), slots: make(chan struct{}, size), sessions: make(map[endpoint]*mailbox)}
}
func dialIMAPS(ctx context.Context, ep endpoint) (net.Conn, error) {
	dialer := tls.Dialer{Config: &tls.Config{ServerName: ep.sni, MinVersion: tls.VersionTLS12}}
	return dialer.DialContext(ctx, "tcp", net.JoinHostPort(ep.host, strconv.Itoa(ep.port)))
}
func (i *Idle) Discover() {
	select {
	case i.wake <- struct{}{}:
	default:
	}
}
func (i *Idle) Status(mailbox string) (bool, string) {
	i.mu.RLock()
	defer i.mu.RUnlock()
	var status string
	for _, m := range i.sessions {
		if strings.EqualFold(m.user, mailbox) {
			if m.connected {
				return true, ""
			}
			status = m.status
		}
	}
	return false, status
}
func (i *Idle) Channel(id int64) string {
	i.mu.RLock()
	defer i.mu.RUnlock()
	return i.channels[id]
}

// The health endpoint is public: do not include names, user IDs or errors.
func (i *Idle) Stats() map[string]any {
	if i == nil {
		return map[string]any{"connected": false}
	}
	i.mu.RLock()
	defer i.mu.RUnlock()
	count, retrying := 0, 0
	for _, m := range i.sessions {
		if m.connected {
			count++
		} else if m.status != "" {
			retrying += len(m.ids)
		}
	}
	return map[string]any{"connected": count > 0, "connected_mailboxes": count, "total_mailboxes": len(i.sessions), "retrying_accounts": retrying,
		"renewals": i.renewals, "reconnects": i.reconnects,
		"push_count": i.pushes, "sync_failures": i.failures, "coalesced_events": i.coalesced, "sync_batches": i.batches, "sync_calls": i.calls, "last_sync_ms": i.lastMS}
}
func (i *Idle) Start(parent context.Context) func() {
	ctx, cancel := context.WithCancel(parent)
	stopped := make(chan struct{})
	go func() {
		defer close(stopped)
		var wg sync.WaitGroup
		defer wg.Wait()
		timer := time.NewTicker(i.interval)
		defer timer.Stop()
		for ctx.Err() == nil {
			step, finish := context.WithTimeout(ctx, 10*time.Second)
			accounts, err := i.list(step)
			finish()
			if err == nil {
				i.reconcile(ctx, &wg, accounts)
			}
			select {
			case <-timer.C:
			case <-i.wake:
			case <-ctx.Done():
				return
			}
		}
	}()
	return func() { cancel(); <-stopped }
}
func normalized(value string) string { return strings.ToLower(strings.TrimSpace(value)) }
func (i *Idle) reconcile(ctx context.Context, wg *sync.WaitGroup, accounts []domain.Account) {
	host, sni := normalized(os.Getenv("MADDY_IMAP_HOST")), normalized(os.Getenv("MADDY_IMAP_SNI"))
	next := make(map[endpoint]*mailbox)
	channels := make(map[int64]string)
	for _, a := range accounts {
		ep := endpoint{host: normalized(a.IMAPHost), sni: normalized(a.IMAPHost), user: normalized(a.IMAPUsername), port: a.IMAPPort}
		if !a.Enabled || a.ID < 1 || ep.user == "" || ep.host == "" || ep.port < 1 || ep.port > 65535 {
			continue
		}
		channels[a.ID] = "unknown"
		if a.MailboxType == domain.MailboxTypeCustom {
			channels[a.ID] = "custom"
		} else if ep.host == "imap.mail.me.com" || ep.host == "imap.mail.icloud.com" {
			channels[a.ID] = "icloud"
		} else if sni != "" && (ep.host == host || ep.host == sni) {
			channels[a.ID] = "relay"
		}
		if sni != "" && host != "" && (ep.host == host || ep.host == sni) {
			ep.host = host
			ep.sni = sni
		}
		m := next[ep]
		if m == nil {
			m = &mailbox{endpoint: ep}
			next[ep] = m
		}
		m.ids = append(m.ids, a.ID)
		if a.PasswordCiphertext != "" {
			m.secret = a.PasswordCiphertext
		}
	}
	i.mu.Lock()
	defer i.mu.Unlock()
	i.channels = channels
	for ep, prev := range i.sessions {
		m := next[ep]
		if m != nil && m.secret == prev.secret && slices.Equal(m.ids, prev.ids) {
			next[ep] = prev
			continue
		}
		prev.cancel()
	}
	i.sessions = next
	for _, m := range next {
		if m.cancel != nil {
			continue
		}
		child, cancel := context.WithCancel(ctx)
		m.cancel = cancel
		wg.Go(func() { i.watch(child, m) })
	}
}

type idleExit uint8

const (
	idleHandshakeFailed idleExit = iota
	idleDisconnected
	idleRenew
)

func (i *Idle) watch(ctx context.Context, m *mailbox) {
	delay := i.backoff
	for ctx.Err() == nil {
		exit := i.session(ctx, m)
		if exit != idleHandshakeFailed {
			delay = i.backoff
		}
		i.mu.Lock()
		m.connected = false
		if ctx.Err() == nil && exit == idleRenew {
			// cmd.Close successfully wrote DONE. It does not wait for a
			// tagged response. Keep this pending across failed handshakes.
			i.renewals++
			m.awaitingCatchUp = true
		} else if ctx.Err() == nil {
			m.status = "IDLE 连接中断，等待重连"
		}
		i.mu.Unlock()
		// A planned rotation already spent 27 minutes in IDLE. Re-enter
		// through the normal handshake limit and catch-up without adding
		// the failure delay. Failed reconnects still take the backoff path.
		if exit == idleRenew {
			continue
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(delay + rand.N(delay/4+1)):
		}
		delay = min(2*delay, time.Minute)
	}
}
func (i *Idle) session(ctx context.Context, m *mailbox) (exit idleExit) {
	// Bound simultaneous handshakes at startup. Leave the slot free once IDLE
	// is established so a persistent connection does not starve another.
	select {
	case i.slots <- struct{}{}:
	case <-ctx.Done():
		return idleHandshakeFailed
	}
	release := sync.OnceFunc(func() { <-i.slots })
	defer release()
	password, err := i.decrypt(m.secret)
	if err != nil || password == "" {
		// A shared Maddy fallback belongs solely to the configured local user.
		port, _ := strconv.Atoi(os.Getenv("MADDY_IMAP_PORT"))
		if port == 0 {
			port = 993
		}
		if m.port != port || m.host != normalized(os.Getenv("MADDY_IMAP_HOST")) || m.sni != normalized(os.Getenv("MADDY_IMAP_SNI")) || m.user != normalized(os.Getenv("MADDY_IMAP_USER")) {
			return idleHandshakeFailed
		}
		password = os.Getenv("MADDY_IMAP_PASSWORD")
		if password == "" {
			return idleHandshakeFailed
		}
	}
	dial, cancel := context.WithTimeout(ctx, 15*time.Second)
	conn, err := i.dial(dial, m.endpoint)
	cancel()
	if err != nil {
		return idleHandshakeFailed
	}
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	defer stop()
	handshake := time.AfterFunc(20*time.Second, func() { conn.Close() })
	defer handshake.Stop()
	signal := make(chan time.Time, 1)
	wake := func(at time.Time) {
		select {
		case signal <- at:
		default:
			i.mu.Lock()
			i.coalesced++
			i.mu.Unlock()
		}
	}
	opts := imapclient.Options{UnilateralDataHandler: &imapclient.UnilateralDataHandler{
		Mailbox: func(data *imapclient.UnilateralDataMailbox) {
			if data.NumMessages != nil {
				wake(time.Now())
			}
		},
	}}
	client := imapclient.New(conn, &opts)
	defer client.Close()
	if err = client.Login(m.user, password).Wait(); err != nil {
		return idleHandshakeFailed
	}
	if _, err = client.Select("INBOX", &imap.SelectOptions{ReadOnly: true}).Wait(); err != nil {
		return idleHandshakeFailed
	}
	cmd, err := client.Idle()
	if err != nil {
		return idleHandshakeFailed
	}
	defer func() {
		closeGuard := time.AfterFunc(2*time.Second, func() { conn.Close() })
		defer closeGuard.Stop()
		if err := cmd.Close(); err != nil && exit == idleRenew {
			exit = idleDisconnected
		}
	}()
	handshake.Stop()
	release()
	i.mu.Lock()
	m.connected = true
	m.status = ""
	i.mu.Unlock()
	wake(time.Time{}) // one catch-up for the gap before IDLE or a reconnect
	// Close an unresponsive, half-open session even if the server vanishes.
	var burst idleBurst
	lifetime := time.NewTimer(27 * time.Minute)
	defer lifetime.Stop()
	for {
		select {
		case <-ctx.Done():
			return idleDisconnected
		case <-client.Closed():
			return idleDisconnected
		case <-lifetime.C:
			return idleRenew
		case first := <-signal:
			// A reconnect catch-up is not evidence of new mail and must not
			// delay the first real notification or forge an arrival timestamp.
			observed := first
			delay := i.debounce
			if first.IsZero() {
				first = time.Now()
				if i.adaptive {
					delay = 0
				}
			} else if i.adaptive {
				delay = burst.delay(first)
			}
			if delay > 0 {
				select {
				case <-ctx.Done():
					return idleDisconnected
				case <-time.After(delay):
				}
			}
			// Coalesce bursts up to a fixed deadline, never indefinitely reset it.
			select {
			case more := <-signal:
				if observed.IsZero() {
					observed = more
				}
				if i.adaptive && !more.IsZero() {
					burst.delay(more)
				}
				i.mu.Lock()
				i.coalesced++
				i.mu.Unlock()
			default:
			}
			for _, id := range m.ids {
				if ctx.Err() != nil {
					return idleDisconnected
				}
				channel := i.Channel(id)
				start := time.Now()
				ok := i.enqueue(id, observed.UTC())
				ms := float64(time.Since(start)) / 1e6
				i.perf.Delivery("server.idle_wait_ms", float64(start.Sub(first))/1e6, channel)
				i.perf.Delivery("server.sync_request_ms", ms, channel)
				i.mu.Lock()
				i.calls++
				i.lastMS = ms
				if !ok {
					i.failures++
				}
				i.mu.Unlock()
				if !ok {
					return idleDisconnected
				}
			}
			i.mu.Lock()
			i.pushes++
			i.batches++
			// Count once per renewed mailbox, after all of its accounts
			// accepted the gap check, regardless of later sync completion.
			if m.awaitingCatchUp {
				i.reconnects++
				m.awaitingCatchUp = false
			}
			i.mu.Unlock()
		}
	}
}

// Preserve the viewer's fast first notification and bounded burst delay.
// A busy account can delay a trailing flush by at most 150 ms.
type idleBurst struct {
	last  time.Time
	count int
}

func (b *idleBurst) delay(at time.Time) time.Duration {
	if b.last.IsZero() || at.Sub(b.last) > 150*time.Millisecond {
		b.count = 0
	}
	b.last = at
	b.count = min(b.count+1, 7)
	if b.count == 1 {
		return 0
	}
	return time.Duration(50+(b.count-2)*20) * time.Millisecond
}

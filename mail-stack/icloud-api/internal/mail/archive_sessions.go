package mail

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"errors"
	"fmt"
	"sync"
	"time"

	imap "github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"

	"icloud-api/internal/domain"
)

// Only local Maddy readers are cached. IMAP IDLE and writable STORE sessions
// never enter this pool. The existing sync manager still owns all concurrency,
// per-account locks, deadlines and cursor commits.
const (
	maxParkedReaders = 8
	readerMaxIdle    = 90 * time.Second
	readerMaxAge     = 5 * time.Minute
)

type readerKey struct {
	id                         int64
	address, user, email, kind string
	created                    time.Time
	credential                 [sha256.Size]byte
}

func maddyReaderKey(account domain.Account, cfg domain.MaddyCatchall, address, username, password string) readerKey {
	// Both catch-alls and per-user HME relays can be hosted on Maddy.
	// Session scope does not authorize catch-all recipient matching.
	host, port, err := domain.NormalizeIMAPEndpoint(account.IMAPHost, account.IMAPPort)
	if err != nil || cfg.Host == "" || cfg.ServerName == "" || cfg.Port != port ||
		(host != cfg.Host && host != cfg.ServerName) || account.ID <= 0 || !account.Enabled ||
		username == "" || password == "" || account.PasswordCiphertext == "" {
		return readerKey{}
	}
	// updated_at also advances after a successful sync, so key on the
	// immutable identity and actual credential version instead. Retain
	// neither the password nor its ciphertext in the idle entry.
	key := readerKey{id: account.ID, address: address, user: username, email: account.Email, kind: account.MailboxType, created: account.CreatedAt}
	mac := hmac.New(sha256.New, []byte(account.PasswordCiphertext))
	mac.Write([]byte(password))
	mac.Sum(key.credential[:0])
	return key
}

type archiveReader struct {
	key      readerKey
	client   *imapclient.Client
	validity uint32
	expires  time.Time
}

type parkedReader struct {
	archiveReader
	timer *time.Timer
}

type archiveReaders struct {
	mu     sync.Mutex
	closed bool
	parked map[int64]*parkedReader
}

// Close releases idle readers after the workers drain. A racing check-in
// cannot repopulate the pool after shutdown.
func (f *Fetcher) Close() {
	if f == nil || f.readers == nil {
		return
	}
	p := f.readers
	p.mu.Lock()
	p.closed = true
	old := p.parked
	p.parked = nil
	p.mu.Unlock()
	for _, slot := range old {
		slot.timer.Stop()
		_ = slot.client.Close()
	}
}

func (p *archiveReaders) take(id int64, key readerKey, previous *domain.IMAPSyncState) *archiveReader {
	if p == nil {
		return nil
	}
	p.mu.Lock()
	slot := p.parked[id]
	if slot == nil {
		p.mu.Unlock()
		return nil
	}
	delete(p.parked, id)
	pending := slot.timer.Stop()
	p.mu.Unlock()
	if pending && key.id == id && slot.key == key && previous != nil && previous.AccountID == id &&
		previous.UIDValidity == slot.validity && time.Now().Before(slot.expires) {
		select {
		case <-slot.client.Closed():
		default:
			return &slot.archiveReader
		}
	}
	_ = slot.client.Close()
	return nil
}

func (p *archiveReaders) park(r *archiveReader) bool {
	if p == nil || r.key.id <= 0 {
		return false
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	ttl := min(readerMaxIdle, time.Until(r.expires))
	if p.closed || ttl <= 0 || len(p.parked) >= maxParkedReaders || p.parked[r.key.id] != nil {
		return false
	}
	if p.parked == nil {
		p.parked = make(map[int64]*parkedReader)
	}
	// A fresh owner per check-in prevents an old expiry from closing a
	// connection that has already been borrowed and returned again.
	slot := &parkedReader{archiveReader: *r}
	id := r.key.id
	p.parked[id] = slot
	slot.timer = time.AfterFunc(ttl, func() {
		p.mu.Lock()
		owned := p.parked[id] == slot
		if owned {
			delete(p.parked, id)
		}
		p.mu.Unlock()
		if owned {
			_ = slot.client.Close()
		}
	})
	return true
}

// Every pass obtains an authoritative read-only mailbox snapshot, including
// UIDNEXT and UIDVALIDITY. A half-open cached socket gets a short probe
// deadline; a failure retries once from the original committed cursor on a
// freshly authenticated connection.
func (r *archiveReader) examine(ctx context.Context, username, password string, timeout time.Duration) (*imap.SelectData, error) {
	domain.ReportMailboxSyncProgress(ctx, domain.MailboxSyncPhaseAuthenticating, 10)
	if r.validity == 0 {
		if err := r.client.Login(username, password).Wait(); err != nil {
			return nil, fmt.Errorf("login IMAP account: %w", err)
		}
	}
	domain.ReportMailboxSyncProgress(ctx, domain.MailboxSyncPhaseScanning, 15)
	var guard *time.Timer
	if r.validity != 0 {
		guard = time.AfterFunc(min(time.Second, timeout), func() { _ = r.client.Close() })
	}
	box, err := r.client.Select("INBOX", &imap.SelectOptions{ReadOnly: true}).Wait()
	if guard != nil && !guard.Stop() {
		return nil, errors.New("stale IMAP reader timed out")
	}
	if err != nil {
		return nil, fmt.Errorf("select INBOX read-only: %w", err)
	}
	if box == nil || box.UIDValidity == 0 || box.UIDNext == 0 {
		return nil, errors.New("select INBOX read-only: invalid mailbox UID state")
	}
	if r.validity != 0 && box.UIDValidity != r.validity {
		return nil, &UIDValidityMismatchError{Expected: r.validity, Actual: box.UIDValidity}
	}
	r.validity = box.UIDValidity
	return box, nil
}

package relay

import (
	"context"
	"database/sql"
	"errors"
	"net"
	"strconv"
	"strings"
	"time"

	"icloud-api/internal/domain"
	"icloud-api/internal/secure"
	"icloud-api/internal/store"
)

type Service struct {
	Config
	Store  *store.Store
	State  *sql.DB
	Cipher *secure.Cipher
	Helper func(context.Context, Request) (Response, error)
	Login  func(context.Context, string, string) (uint32, error)
	Find   func(context.Context, string, string, time.Time) (Code, error)
	MX     LookupMX
	Now    func() time.Time
}

func New(cfg Config, s *store.Store, db *sql.DB, c *secure.Cipher) *Service {
	return &Service{Config: cfg, Store: s, State: db, Cipher: c, Helper: cfg.Call, Login: cfg.Verify, Find: cfg.FindCode, MX: net.DefaultResolver.LookupMX, Now: time.Now}
}

type Failure struct {
	Status int
	Detail string
}

func (f *Failure) Error() string { return f.Detail }

func PublicError(err error) (int, string) {
	var f *Failure
	switch {
	case errors.As(err, &f):
		return f.Status, f.Detail
	case errors.Is(err, store.ErrNotFound):
		return 404, "account not found"
	case errors.Is(err, store.ErrRelayCustom):
		return 400, store.ErrRelayCustom.Error()
	}
	for _, e := range []error{store.ErrRelayAlias, store.ErrRelayAccount, store.ErrRelayUID, store.ErrRelayChanged} {
		if errors.Is(err, e) {
			return 409, e.Error()
		}
	}
	return 500, "relay storage unavailable"
}

type Target struct {
	Address string `json:"address"`
	Host    string `json:"imap_host"`
	Port    int    `json:"imap_port"`
}
type Provisioned struct {
	Target
	Status  string `json:"status"`
	Version string `json:"version"`
}
type stage struct {
	Target
	account, created       int64
	secret, version, state string
}

const leaseSeconds = 120

const RollbackFailure = "provision rollback incomplete; operator review required"

const fields = `SELECT address,imap_host,imap_port,account_id,created_at,password_ciphertext,version,state FROM staged_maddy_relays `

func scanStage(row *sql.Row) (stage, error) {
	var t stage
	err := row.Scan(&t.Address, &t.Host, &t.Port, &t.account, &t.created, &t.secret, &t.version, &t.state)
	return t, err
}

var inProgress = &Failure{409, "maddy relay mailbox is still provisioning"}
var changed = &Failure{409, "staged maddy relay version mismatch"}

// A WAL write reserves the address across workers. No transaction spans an
// external call, and a delayed response cannot finish a newer reservation.
func (s *Service) reserve(ctx context.Context, id int64, address string) (stage, error) {
	var t stage
	tx, err := s.State.BeginTx(ctx, nil)
	if err != nil {
		return t, err
	}
	defer tx.Rollback()
	now := s.Now().Unix()
	if _, err := tx.ExecContext(ctx, `DELETE FROM staged_maddy_relays WHERE state='provisioning' AND password_ciphertext='' AND created_at<? AND (account_id=? OR lower(address)=?)`, now-leaseSeconds, id, address); err != nil {
		return t, err
	}
	var busy bool
	if err = tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM staged_maddy_relays WHERE account_id=? AND state='provisioning' AND created_at>=?)`, id, now-leaseSeconds).Scan(&busy); err != nil {
		return t, err
	}
	if busy {
		return t, inProgress
	}
	prev, err := scanStage(tx.QueryRowContext(ctx, fields+`WHERE lower(address)=?`, address))
	if err == nil {
		if prev.account != id {
			return t, &Failure{409, "address is already staged for another account"}
		}
		if !strings.EqualFold(prev.Host, s.SNI) || prev.Port != s.Port {
			return t, &Failure{409, "relay configuration has changed"}
		}
		if prev.state == "provisioning" && prev.created < now-leaseSeconds && strings.HasPrefix(prev.secret, "v1.") {
			// The helper may have committed before the previous response was
			// lost. Only this owner can reconcile its encrypted credential.
			next, e := secure.RandomToken(24)
			if e != nil {
				return t, e
			}
			if _, e = tx.ExecContext(ctx, `UPDATE staged_maddy_relays SET version=?,created_at=? WHERE account_id=? AND lower(address)=? AND version=?`, next, now, id, address, prev.version); e != nil {
				return t, e
			}
			prev.version = next
			prev.created = now
			return prev, tx.Commit()
		}
		if prev.state != "ready" {
			return t, inProgress
		}
		if !strings.HasPrefix(prev.secret, "v1.") {
			return t, &Failure{500, "invalid staged relay credentials"}
		}
		return prev, tx.Commit()
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return t, err
	}
	token, err := secure.RandomToken(24)
	if err != nil {
		return t, err
	}
	t = stage{Target: Target{address, s.SNI, s.Port}, account: id, created: now, version: token, state: "provisioning"}
	_, err = tx.ExecContext(ctx, `INSERT INTO staged_maddy_relays(address,account_id,imap_host,imap_port,password_ciphertext,created_at,version,state) VALUES (?,?,?,?,'',?,?,'provisioning')`, address, id, t.Host, t.Port, now, token)
	if err != nil {
		return stage{}, err
	}
	return t, tx.Commit()
}

func (s *Service) clear(ctx context.Context, t stage) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 4*time.Second)
	defer cancel()
	// Failure is recoverable: bind reconciles a committed credential. An
	// abandoned provisioning lease is reclaimed by reserve.
	_, _ = s.State.ExecContext(ctx, `DELETE FROM staged_maddy_relays WHERE account_id=? AND lower(address)=? AND version=? AND state=?`, t.account, normalize(t.Address), t.version, t.state)
}

func (s *Service) Provision(ctx context.Context, id int64, domainName, part string) (Provisioned, error) {
	var empty Provisioned
	d, err := Domain(domainName)
	if err != nil {
		return empty, &Failure{400, err.Error()}
	}
	if normalize(part) == "" {
		part = "hme" + strconv.FormatInt(id, 10)
	}
	p, err := LocalPart(part)
	if err != nil {
		return empty, &Failure{400, err.Error()}
	}
	address := p + "@" + d
	a, err := s.Store.GetAccount(ctx, id)
	if err != nil {
		return empty, err
	}
	if store.CustomRelayAccount(a) {
		return empty, &Failure{400, "custom domain account does not support maddy relay provisioning"}
	}
	if normalize(a.IMAPUsername) == address && s.Local(a.IMAPHost) {
		return Provisioned{Target{address, a.IMAPHost, a.IMAPPort}, "already_bound", ""}, nil
	}
	if err = s.Store.CheckRelayAddress(ctx, id, address); err != nil {
		return empty, err
	}
	if s.Cipher == nil || s.Port <= 0 || s.Port > 65535 || s.SNI == "" {
		return empty, &Failure{503, "relay credentials not configured"}
	}
	t, err := s.reserve(ctx, id, address)
	if err != nil {
		return empty, err
	}
	if t.state == "ready" {
		return Provisioned{t.Target, "provisioned", t.version}, nil
	}
	defer func() {
		if t.state == "provisioning" && t.secret == "" {
			s.clear(ctx, t)
		}
	}()
	recovering := t.secret != ""
	if recovering {
		// The sole candidate is the original per-mailbox password generated by
		// this helper. Never change or claim a pre-existing mailbox on failure.
		pw, e := s.password(t)
		if e != nil {
			return empty, e
		}
		if uid, e := s.Login(ctx, t.Address, pw); e == nil && uid != 0 {
			return s.complete(ctx, t, t.secret)
		}
	}
	// Finish staging after a disconnected browser if the irreversible host
	// operation has started. The Unix helper enforces a separate deadline.
	reqPrepared := false
	req := Request{Action: "provision_relay_mailbox", Domain: d, LocalPart: p, StageFirst: true}
	req.onPrepare = func(callCtx context.Context, pw string) error {
		enc, e := s.Cipher.Encrypt(pw)
		if e != nil {
			return e
		}
		save, cancel := context.WithTimeout(callCtx, 4*time.Second)
		defer cancel()
		written, e := s.State.ExecContext(save, `UPDATE staged_maddy_relays SET password_ciphertext=? WHERE account_id=? AND lower(address)=? AND version=? AND state='provisioning'`, enc, id, address, t.version)
		if e != nil {
			return e
		}
		if n, e := written.RowsAffected(); e != nil || n != 1 {
			return changed
		}
		t.secret = enc
		reqPrepared = true
		return nil
	}
	if err := ctx.Err(); err != nil {
		return empty, err
	}
	r, err := s.Helper(context.WithoutCancel(ctx), req)
	if err != nil {
		return empty, &Failure{503, "maddy helper unavailable"}
	}
	if !r.OK {
		msg := normalize(r.Error)
		// Only discard a candidate after a definite negative acknowledgement.
		// Transport loss and incomplete rollback keep its encrypted WAL record.
		if strings.Contains(msg, "rollback incomplete") {
			return empty, &Failure{502, RollbackFailure}
		}
		if !recovering {
			t.secret = ""
		}
		switch {
		case strings.Contains(msg, "mailbox_already_exists"):
			return empty, &Failure{409, "mailbox_already_exists"}
		case strings.Contains(msg, "not configured"), strings.Contains(msg, "reserved"), strings.Contains(msg, "invalid"):
			return empty, &Failure{400, "invalid relay address or domain not configured"}
		default:
			return empty, &Failure{502, "provision_relay_mailbox failed"}
		}
	}
	if normalize(r.Address) != address || r.Password == "" || (r.Host != "" && !strings.EqualFold(r.Host, s.SNI)) || (r.Port != 0 && r.Port != s.Port) {
		return empty, &Failure{502, "invalid relay helper response"}
	}
	// Reuse the exact ciphertext already acknowledged by the Go helper.
	// A single-frame legacy result has no pre-created ciphertext.
	if !reqPrepared {
		t.secret, err = s.Cipher.Encrypt(r.Password)
		if err != nil {
			return empty, err
		}
	}
	return s.complete(ctx, t, t.secret)
}

func (s *Service) complete(ctx context.Context, t stage, enc string) (Provisioned, error) {
	var empty Provisioned
	save, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	result, err := s.State.ExecContext(save, `UPDATE staged_maddy_relays SET password_ciphertext=?,state='ready',created_at=? WHERE account_id=? AND lower(address)=? AND version=? AND state='provisioning'`, enc, s.Now().Unix(), t.account, normalize(t.Address), t.version)
	if err != nil {
		return empty, err
	}
	if n, err := result.RowsAffected(); err != nil || n != 1 {
		return empty, changed
	}
	return Provisioned{t.Target, "provisioned", t.version}, nil
}

func (s *Service) staged(ctx context.Context, id int64, address, version string) (stage, error) {
	q := fields + "WHERE account_id=?"
	args := []any{id}
	if address != "" {
		q += " AND lower(address)=?"
		args = append(args, address)
	}
	t, err := scanStage(s.State.QueryRowContext(ctx, q+" ORDER BY CASE WHEN state='ready' THEN 0 ELSE 1 END,created_at DESC,rowid DESC LIMIT 1", args...))
	if err != nil {
		return t, err
	}
	if t.state != "ready" {
		return t, inProgress
	}
	if version != "" && t.version != version {
		return t, changed
	}
	if !strings.EqualFold(t.Host, s.SNI) || t.Port != s.Port {
		return t, &Failure{409, "relay configuration has changed"}
	}
	return t, nil
}

// Resolve an explicit address before falling back to the account, even when
// there is a different pending mailbox belonging to the same account.
func (s *Service) resolve(ctx context.Context, a domain.Account, address, version string) (stage, error) {
	address = normalize(address)
	t, err := s.staged(ctx, a.ID, address, strings.TrimSpace(version))
	if !errors.Is(err, sql.ErrNoRows) {
		return t, err
	}
	if u := normalize(a.IMAPUsername); u != "" && s.Local(a.IMAPHost) {
		if address != "" && address != u {
			return t, &Failure{409, "account is already bound to a different relay address"}
		}
		return stage{Target: Target{u, a.IMAPHost, a.IMAPPort}, account: a.ID, state: "bound", secret: a.PasswordCiphertext}, nil
	}
	if address != "" {
		var other bool
		if err := s.State.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM staged_maddy_relays WHERE account_id=?)", a.ID).Scan(&other); err != nil {
			return t, err
		}
		if other {
			return t, &Failure{409, "staged maddy relay address mismatch"}
		}
	}
	if version != "" {
		return t, changed
	}
	return t, &Failure{404, "no staged or bound maddy relay mailbox for account"}
}

func (s *Service) password(t stage) (string, error) {
	if s.Cipher == nil {
		return "", &Failure{503, "master key not configured"}
	}
	password, err := s.Cipher.Decrypt(t.secret)
	if err != nil || password == "" {
		return "", &Failure{500, "failed to decrypt relay credentials"}
	}
	return password, nil
}
func (s *Service) Verification(ctx context.Context, id int64, address, version string) (Code, error) {
	a, err := s.Store.GetAccount(ctx, id)
	if err != nil {
		return Code{}, err
	}
	if store.CustomRelayAccount(a) {
		return Code{}, store.ErrRelayCustom
	}
	t, err := s.resolve(ctx, a, address, version)
	if err != nil {
		return Code{}, err
	}
	pw, err := s.password(t)
	if err != nil {
		return Code{}, err
	}
	since := s.Now().Add(-15 * time.Minute)
	if min := time.Unix(t.created-60, 0); min.After(since) {
		since = min
	}
	result, err := s.Find(ctx, t.Address, pw, since)
	if err != nil {
		return Code{}, &Failure{502, "failed to read verification code from local maddy mailbox"}
	}
	return result, nil
}

func (s *Service) Bind(ctx context.Context, id int64, address, version string) (Target, bool, error) {
	var empty Target
	a, err := s.Store.GetAccount(ctx, id)
	if err != nil {
		return empty, false, err
	}
	if store.CustomRelayAccount(a) {
		return empty, false, store.ErrRelayCustom
	}
	t, err := s.resolve(ctx, a, address, version)
	if err != nil {
		return empty, false, err
	}
	if t.state == "bound" {
		return t.Target, false, nil
	}
	// Recovery after PG commit but before local cleanup is independent of IMAP
	// availability, and never resets the newly populated cursor a second time.
	if a.PasswordCiphertext == t.secret && strings.EqualFold(a.IMAPUsername, t.Address) && strings.EqualFold(a.IMAPHost, t.Host) && a.IMAPPort == t.Port {
		s.clear(ctx, t)
		return t.Target, false, nil
	}
	pw, err := s.password(t)
	if err != nil {
		return empty, false, err
	}
	uid, err := s.Login(ctx, t.Address, pw)
	if err != nil || uid == 0 {
		return empty, false, &Failure{502, "failed to verify local maddy relay mailbox login"}
	}
	current, err := s.staged(ctx, id, normalize(t.Address), t.version)
	if errors.Is(err, sql.ErrNoRows) || err == nil && current != t {
		return empty, false, changed
	}
	if err != nil {
		return empty, false, err
	}
	updated, err := s.Store.BindRelay(ctx, a, t.Host, t.Port, t.Address, t.secret, uid)
	if err != nil {
		return empty, false, err
	}
	s.clear(ctx, t)
	return t.Target, updated, nil
}

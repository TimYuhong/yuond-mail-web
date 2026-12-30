package store

import (
	"context"
	"database/sql"
	"errors"
	"strings"

	"icloud-api/internal/domain"
)

var (
	ErrRelayAlias   = errors.New("address conflicts with an existing alias")
	ErrRelayAccount = errors.New("address is already used by another account")
	ErrRelayUID     = errors.New("uid_validity conflicts with existing archived_messages for this account")
	ErrRelayChanged = errors.New("relay account changed during verification")
	ErrRelayCustom  = errors.New("custom domain account cannot be bound to maddy relay")
)

func CustomRelayAccount(a domain.Account) bool {
	return a.MailboxType == domain.MailboxTypeCustom ||
		strings.HasPrefix(domain.NormalizeEmail(a.Email), "custom@") ||
		strings.HasPrefix(domain.NormalizeEmail(a.IMAPUsername), "inbox@")
}

func (s *Store) RelayAliasCounts(ctx context.Context) (map[string]int64, error) {
	part := "lower(split_part(CAST(address AS TEXT), '@', 2))"
	if s.dialect != dialectPostgres {
		part = "lower(substr(address,instr(address,'@')+1))"
	}
	rows, err := s.queryContext(ctx, "SELECT "+part+", count(*) FROM aliases GROUP BY 1")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	counts := map[string]int64{}
	for rows.Next() {
		var d string
		var total int64
		if err = rows.Scan(&d, &total); err != nil {
			return nil, err
		}
		counts[d] = total
	}
	return counts, rows.Err()
}

const relayTakenSQL = `SELECT EXISTS(SELECT 1 FROM aliases WHERE address=?),
 EXISTS(SELECT 1 FROM accounts WHERE lower(imap_username)=? AND id<>?)`

func checkRelayOwner(r *sql.Row) error {
	var alias, account bool
	if err := r.Scan(&alias, &account); err != nil {
		return err
	}
	if alias {
		return ErrRelayAlias
	}
	if account {
		return ErrRelayAccount
	}
	return nil
}
func (s *Store) CheckRelayAddress(ctx context.Context, id int64, address string) error {
	return checkRelayOwner(s.queryRowContext(ctx, relayTakenSQL, address, address, id))
}

// BindRelay changes only the IMAP transport. UpdateAccount intentionally purges
// archives on generic source changes, which would break historical relay mail.
// Never transfer old seen tasks or UID cursors to the new mailbox.
func (s *Store) BindRelay(ctx context.Context, expected domain.Account, host string, port int, address, ciphertext string, uidValidity uint32) (bool, error) {
	if uidValidity == 0 || address == "" || host == "" || port < 1 || port > 65535 || ciphertext == "" {
		return false, ErrRelayChanged
	}
	id := expected.ID
	unlock := s.lockMailArchiveAccount(id)
	defer unlock()
	tx, err := s.beginAddressNamespaceTx(ctx)
	if err != nil {
		return false, err
	}
	defer tx.Rollback()
	version, err := s.lockAccountVersionForUpdate(ctx, tx, id)
	if err != nil {
		return false, err
	}
	current, err := scanAccount(s.txQueryRowContext(ctx, tx, "SELECT "+accountColumns+" FROM accounts a WHERE a.id=?", id))
	if err != nil {
		return false, err
	}
	if CustomRelayAccount(current) {
		return false, ErrRelayCustom
	}
	if current.PasswordCiphertext == ciphertext && strings.EqualFold(current.IMAPUsername, address) && strings.EqualFold(current.IMAPHost, host) && current.IMAPPort == port {
		return false, nil
	}
	if version != timestamp(expected.UpdatedAt) || current.Email != expected.Email {
		return false, ErrRelayChanged
	}
	if err := checkRelayOwner(s.txQueryRowContext(ctx, tx, relayTakenSQL, address, address, id)); err != nil {
		return false, err
	}
	var collision bool
	if err := s.txQueryRowContext(ctx, tx, "SELECT EXISTS(SELECT 1 FROM archived_messages WHERE account_id=? AND uid_validity=?)", id, int64(uidValidity)).Scan(&collision); err != nil {
		return false, err
	}
	if collision {
		return false, ErrRelayUID
	}
	next, err := s.nextAccountVersion(version)
	if err != nil {
		return false, err
	}
	result, err := s.txExecContext(ctx, tx, `UPDATE accounts SET imap_host=?,imap_port=?,imap_username=?,password_ciphertext=?,
 last_sync_status='pending',last_sync_error='',updated_at=? WHERE id=? AND updated_at=?`, host, port, address, ciphertext, next, id, version)
	if err != nil {
		return false, err
	}
	if err = requireAffected(result, "account"); err != nil {
		return false, err
	}
	for _, q := range []string{"DELETE FROM imap_sync_states WHERE account_id=?", "DELETE FROM imap_seen_tasks WHERE account_id=?"} {
		if _, err = s.txExecContext(ctx, tx, q, id); err != nil {
			return false, err
		}
	}
	if err = tx.Commit(); err != nil {
		return false, err
	}
	return true, nil
}

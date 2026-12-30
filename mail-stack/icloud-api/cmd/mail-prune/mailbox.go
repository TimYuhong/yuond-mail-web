// Command mail-prune removes old Maddy INBOX mail with a positive archive
// or sync proof. The scheduled path requires exact UID expunge support.
package main

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"net"
	"strconv"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"

	"icloud-api/internal/relay"
)

type policy struct {
	before           time.Time
	batch            int
	dry, requirePlus bool
}
type outcome struct {
	matched, deleted int
	validity         uint32
	skipped          string
}

// A proof belongs to a single already authenticated local account. It only
// covers UIDs in this mailbox generation. Explicit denials outrank the cursor.
type proof struct {
	cursor            imap.UID
	archived, blocked map[imap.UID]bool
}

func (p proof) permits(id imap.UID) bool {
	return id != 0 && !p.blocked[id] && (p.archived[id] || id <= p.cursor)
}

func (p proof) selectBatch(batch []imap.UID) (imap.UIDSet, int) {
	var selected imap.UIDSet
	count := 0
	for _, id := range batch {
		if p.permits(id) {
			selected.AddNum(id)
			count++
		}
	}
	return selected, count
}

type evidence func(context.Context, uint32, []imap.UID) (proof, error)

// Iterate ranges directly: incrementing an IMAP UID (uint32) at its maximum
// wraps to zero. Zero also means "*" on the wire and must never reach STORE.
func walk(set imap.UIDSet, visit func(imap.UID) error) error {
	var last imap.UID
	for _, r := range set {
		if r.Start <= last || r.Stop < r.Start {
			return errors.New("invalid search range")
		}
		for n := uint64(r.Start); n <= uint64(r.Stop); n++ {
			if err := visit(imap.UID(n)); err != nil {
				return err
			}
		}
		last = r.Stop
	}
	return nil
}

func uidSearch(c *imapclient.Client, criteria *imap.SearchCriteria) (imap.UIDSet, error) {
	data, err := c.UIDSearch(criteria, nil).Wait()
	if err != nil {
		return nil, errors.New("UID SEARCH failed")
	}
	ids, ok := data.All.(imap.UIDSet)
	if !ok || ids.Dynamic() {
		return nil, errors.New("invalid UID response")
	}
	return ids, nil
}

// A mailbox-wide EXPUNGE is available only to the legacy direct CLI. Even
// there, refuse if *any* previously deleted UID is outside the verified set.
func checkDeleted(c *imapclient.Client, allowed imap.UIDSet, afterStore bool) error {
	set, err := uidSearch(c, &imap.SearchCriteria{Flag: []imap.Flag{imap.FlagDeleted}})
	if err != nil {
		return err
	}
	if afterStore && set.String() != allowed.String() {
		return errors.New("deleted UIDs changed, inspect marked mail")
	}
	return walk(set, func(id imap.UID) error {
		if !allowed.Contains(id) {
			return errors.New("unrelated deleted mail")
		}
		return nil
	})
}

func prune(ctx context.Context, c *imapclient.Client, p policy, verify evidence) (outcome, error) {
	var result outcome
	if p.batch < 1 || p.before.IsZero() || verify == nil {
		return result, errors.New("missing retention policy or archive proof")
	}
	box, err := c.Select("INBOX", &imap.SelectOptions{ReadOnly: p.dry}).Wait()
	if err != nil {
		return result, errors.New("INBOX selection failed")
	}
	result.validity = box.UIDValidity
	if box.UIDValidity == 0 {
		result.skipped = "no stable UIDVALIDITY"
		return result, nil
	}
	caps, err := c.Capability().Wait()
	if err != nil {
		return result, errors.New("CAPABILITY failed")
	}
	plus := caps.Has(imap.CapUIDPlus)
	if !plus && p.requirePlus {
		result.skipped = "UIDPLUS required"
		return result, nil
	}
	candidates, err := uidSearch(c, &imap.SearchCriteria{Before: p.before})
	if err != nil {
		return result, err
	}
	var batch []imap.UID
	var fallback imap.UIDSet
	flush := func() error {
		if len(batch) == 0 {
			return nil
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		proof, err := verify(ctx, box.UIDValidity, batch)
		if err != nil {
			return err
		}
		selected, count := proof.selectBatch(batch)
		batch = batch[:0]
		result.matched += count
		if count == 0 || p.dry {
			return nil
		}
		if !plus {
			fallback.AddSet(selected)
			return nil
		}
		if err := mark(c, selected); err != nil {
			return err
		}
		if err := c.UIDExpunge(selected).Close(); err != nil {
			return errors.New("UID EXPUNGE failed, inspect marked mail")
		}
		result.deleted += count
		return nil
	}
	// PostgreSQL receives only UIDs actually returned by the live server.
	// Bound the command length even if the caller requested a very large batch.
	size := min(p.batch, 512)
	err = walk(candidates, func(id imap.UID) error {
		batch = append(batch, id)
		if len(batch) == size {
			return flush()
		}
		return nil
	})
	if err == nil {
		err = flush()
	}
	if err != nil || len(fallback) == 0 {
		return result, err
	}
	if err = checkDeleted(c, fallback, false); err != nil {
		return result, err
	}
	err = walk(fallback, func(id imap.UID) error {
		batch = append(batch, id)
		if len(batch) < size {
			return nil
		}
		err := mark(c, imap.UIDSetNum(batch...))
		batch = batch[:0]
		return err
	})
	if err == nil && len(batch) > 0 {
		err = mark(c, imap.UIDSetNum(batch...))
	}
	if err != nil {
		return result, err
	}
	if err = checkDeleted(c, fallback, true); err != nil {
		return result, err
	}
	if err = c.Expunge().Close(); err != nil {
		return result, errors.New("EXPUNGE failed, inspect marked mail")
	}
	result.deleted = result.matched
	return result, nil
}

func mark(c *imapclient.Client, set imap.UIDSet) error {
	if len(set) == 0 || set.Dynamic() {
		return errors.New("unsafe UID set")
	}
	flags := &imap.StoreFlags{Op: imap.StoreFlagsAdd, Silent: true, Flags: []imap.Flag{imap.FlagDeleted}}
	if err := c.Store(set, flags, nil).Close(); err != nil {
		return errors.New("UID STORE failed")
	}
	return nil
}

func runMailbox(ctx context.Context, cfg relay.Config, user, pass string, p policy, verify evidence) (outcome, error) {
	if cfg.Host == "" || cfg.SNI == "" || cfg.Port <= 0 || cfg.Port > 65535 || pass == "" {
		return outcome{}, errors.New("invalid local IMAP configuration")
	}
	dial := tls.Dialer{NetDialer: &net.Dialer{Timeout: 30 * time.Second}, Config: &tls.Config{MinVersion: tls.VersionTLS12, ServerName: cfg.SNI}}
	conn, err := dial.DialContext(ctx, "tcp", net.JoinHostPort(cfg.Host, strconv.Itoa(cfg.Port)))
	if err != nil {
		return outcome{}, errors.New("IMAPS connection failed")
	}
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	defer stop()
	c := imapclient.New(conn, nil)
	defer c.Close()
	if err = c.Login(user, pass).Wait(); err != nil {
		return outcome{}, errors.New("IMAP authentication failed")
	}
	defer func() { _ = c.Logout().Wait() }()
	result, err := prune(ctx, c, p, verify)
	if err != nil {
		return result, fmt.Errorf("retention interrupted: %w", err)
	}
	return result, nil
}

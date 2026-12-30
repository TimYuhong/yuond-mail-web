// Command mail-prune removes only old, positively archived Maddy messages.
// It never expunges the entire INBOX.
package main

import (
	"context"
	"crypto/rand"
	"crypto/tls"
	"errors"
	"fmt"
	"net"
	"regexp"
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
	matched, deleted, retained int
	validity                   uint32
	skipped                    string
}

// A proof belongs to a single already authenticated local account. It only
// covers UIDs in this mailbox generation. A cursor is an upper bound, never
// evidence of a successful delivery. Unmatched mail advances cursors too.
type proof struct {
	cursor            imap.UID
	archived, blocked map[imap.UID]bool
}

func (p proof) permits(id imap.UID) bool {
	return id != 0 && id <= p.cursor && !p.blocked[id] && p.archived[id]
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

const stagingPrefix = "YuondPrune-"

var errStage = errors.New("prune staging folder needs inspection")

// MOVE is an IMAP server operation on a UID set, not a client-side COPY plus
// mailbox-wide EXPUNGE. Only discard a new, empty, randomly named folder after
// its generation, UID allocation, count and source disappearance all agree.
// On interruption leave the folder as evidence; never reuse or sweep it.
func moveVerified(ctx context.Context, c *imapclient.Client, selected imap.UIDSet, count int, recheck func() error) error {
	if len(selected) == 0 || selected.Dynamic() || !c.Caps().Has(imap.CapMove) {
		return errors.New("native UID MOVE unavailable")
	}
	box := stagingPrefix + rand.Text()
	if err := c.Create(box, nil).Wait(); err != nil {
		return errors.New("cannot create prune staging folder")
	}
	stats := &imap.StatusOptions{NumMessages: true, UIDNext: true, UIDValidity: true}
	initial, err := c.Status(box, stats).Wait()
	if err != nil || initial.UIDValidity == 0 || initial.NumMessages == nil || *initial.NumMessages != 0 || initial.UIDNext != 1 {
		return errStage
	}
	// go-imap synthesizes unsafe fallback operations when MOVE isn't advertised.
	// Check the active client's negotiated capabilities immediately before use.
	if ctx.Err() != nil || !c.Caps().Has(imap.CapMove) {
		return errStage
	}
	if _, err := c.Move(selected, box).Wait(); err != nil {
		return errStage
	}
	remaining, err := uidSearch(c, &imap.SearchCriteria{UID: []imap.UIDSet{selected}})
	if err != nil || len(remaining) != 0 {
		return errStage
	}
	if err := recheck(); err != nil {
		return errors.Join(errStage, err)
	}
	post, err := c.Status(box, stats).Wait()
	if err != nil || post.UIDValidity != initial.UIDValidity || post.NumMessages == nil || int(*post.NumMessages) != count || post.UIDNext != imap.UID(count+1) || ctx.Err() != nil {
		return errStage
	}
	if err := c.Delete(box).Wait(); err != nil {
		return errStage
	}
	return nil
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
	if !plus && !caps.Has(imap.CapMove) {
		result.skipped = "no exact UID removal available"
		return result, nil
	}
	// A previous interrupted MOVE may have put the only accessible copy there.
	// Never combine it with this run, even if this run has no candidates.
	folders, err := c.List("", stagingPrefix+"*", nil).Collect()
	if err != nil {
		return result, errors.New("cannot check prune staging folders")
	}
	if len(folders) != 0 {
		return result, errStage
	}
	candidates, err := uidSearch(c, &imap.SearchCriteria{Before: p.before})
	if err != nil {
		return result, err
	}
	var batch []imap.UID
	flush := func() error {
		if len(batch) == 0 {
			return nil
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		evidence, err := verify(ctx, box.UIDValidity, batch)
		if err != nil {
			return err
		}
		selected, count := evidence.selectBatch(batch)
		result.retained += len(batch) - count
		checked := batch
		batch = batch[:0]
		result.matched += count
		if count == 0 || p.dry {
			return nil
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if !plus {
			err := moveVerified(ctx, c, selected, count, func() error {
				current, err := verify(ctx, box.UIDValidity, checked)
				if err != nil {
					return err
				}
				again, _ := current.selectBatch(checked)
				if again.String() != selected.String() {
					return errChanged
				}
				return nil
			})
			if err != nil {
				return err
			}
		} else {
			if err := mark(c, selected); err != nil {
				return err
			}
			if err := c.UIDExpunge(selected).Close(); err != nil {
				return errors.New("UID EXPUNGE failed, inspect marked mail")
			}
			remaining, err := uidSearch(c, &imap.SearchCriteria{UID: []imap.UIDSet{selected}})
			if err != nil || len(remaining) != 0 {
				return errors.New("UID removal unconfirmed")
			}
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
	return result, err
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

// A server can asynchronously change capabilities between a capability check
// and go-imap's own MOVE implementation. Fail the connection before go-imap
// can emit its fallback UID COPY, or a mailbox-wide EXPUNGE or CLOSE.
// go-imap starts every command on a fresh buffer and flushes at command end.
type exactConn struct{ net.Conn }

var forbidden = regexp.MustCompile(`(?im)^[^ \r\n]+ (?:EXPUNGE|CLOSE|(?:UID )?COPY)(?:[ \r\n]|$)`)

func (c exactConn) Write(p []byte) (int, error) {
	if forbidden.Match(p) {
		c.Close()
		return 0, errors.New("unsafe IMAP fallback blocked")
	}
	return c.Conn.Write(p)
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
	c := imapclient.New(exactConn{conn}, nil)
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

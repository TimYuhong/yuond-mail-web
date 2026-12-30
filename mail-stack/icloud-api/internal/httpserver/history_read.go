package httpserver

import (
	"context"
	"database/sql"
	"encoding/json"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"icloud-api/internal/inbox"
)

type historySelection struct {
	Scope   string   `json:"scope"`
	Account *int64   `json:"account_id"`
	Search  *string  `json:"q"`
	First   string   `json:"first_cursor"`
	Notices []string `json:"notice_ids"`
}

type historyReceipt struct {
	Changed int      `json:"changed"`
	Queued  int64    `json:"queued"`
	Notices []string `json:"notice_ids"`
}

// A separate authenticated POST keeps the old address-only endpoint strict.
// Missing filters must never turn a scoped write into a global one.
func (s *Server) readHistory(c *gin.Context) {
	var sel historySelection
	dec := json.NewDecoder(http.MaxBytesReader(c.Writer, c.Request.Body, 16384))
	dec.DisallowUnknownFields()
	if c.ContentType() != "application/json" || c.Request.URL.RawQuery != "" || dec.Decode(&sel) != nil ||
		dec.Decode(new(any)) != io.EOF || sel.Account == nil || sel.Search == nil || len(sel.Notices) > 100 || sel.First == "" {
		c.JSON(422, gin.H{"detail": "invalid history selection"})
		return
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), 30*time.Second)
	defer cancel()
	receipt, err := s.markHistoryRead(ctx, inbox.Query{Scope: sel.Scope, AccountID: *sel.Account, Q: *sel.Search,
		Cursor: sel.First, State: "unread"}, sel.Notices)
	if err != nil {
		nextError(c, err)
		return
	}
	c.JSON(200, receipt)
}

func (s *Server) markHistoryRead(ctx context.Context, q inbox.Query, notices []string) (historyReceipt, error) {
	out := historyReceipt{Notices: []string{}}
	wanted := make(map[string]bool, len(notices))
	for _, id := range notices {
		wanted[id] = true
	}
	aliases := make(map[int64]struct{})
	pg, err := s.next.archive.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelRepeatableRead})
	if err != nil {
		return out, err
	}
	defer pg.Rollback()

	// The SQLite writer serializes vault changes with read flags. Keep the
	// final local commit possible if the HTTP client leaves during PG COMMIT.
	writerCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 35*time.Second)
	defer cancel()
	state, err := s.next.state.BeginTx(writerCtx, nil)
	if err != nil {
		return out, err
	}
	defer state.Rollback()
	now := time.Now().Unix()
	err = inbox.WalkUnread(ctx, pg, state, q, func(aids, mids []int64) error {
		args := make([]any, 0, len(aids)*3)
		for i, aid := range aids {
			args = append(args, aid, mids[i], now)
			aliases[aid] = struct{}{}
			if len(wanted) > 0 {
				key := strconv.FormatInt(aid, 10) + ":" + strconv.FormatInt(mids[i], 10)
				if wanted[key] {
					out.Notices = append(out.Notices, key)
				}
			}
		}
		values := strings.TrimSuffix(strings.Repeat("(?,?,?),", len(aids)), ",")
		if _, e := state.ExecContext(ctx, "INSERT INTO read_messages(alias_id,message_id,read_at) VALUES "+values, args...); e != nil {
			return e
		}
		n, e := s.store.QueueArchiveSeen(ctx, pg, aids, mids)
		if e != nil {
			return e
		}
		out.Changed += len(aids)
		out.Queued += n
		return nil
	})
	if err != nil {
		return out, err
	}
	// The primary IMAP work must be durable before read flags become
	// visible. A failed local commit leaves unread rows eligible for retry.
	if err = pg.Commit(); err != nil {
		return out, err
	}
	if out.Queued > 0 && s.seenNotify != nil {
		s.seenNotify()
	}
	if err = state.Commit(); err != nil {
		return out, err
	}
	if hub := s.next.events.hub; hub != nil {
		hub.PublishFlags(aliases)
	}
	return out, nil
}

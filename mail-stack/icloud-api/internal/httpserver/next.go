package httpserver

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gin-gonic/gin"

	"icloud-api/internal/events"
	"icloud-api/internal/inbox"
	"icloud-api/internal/secure"
	"icloud-api/internal/store"
	"icloud-api/internal/viewer"
)

// Only the exclusive V7.3 owner gets these routes. State uses the original
// SQLite database; the viewer continues to read from its query-only pool.
type nextService struct {
	archive, state *sql.DB
	stateFile      os.FileInfo
	box            *viewer.Reader
	cipher         *secure.Cipher
	origin         string
	// Lifecycle operations may have to wait for an Apple response. Only
	// membership changes and brief cleanup need to exclude list readers.
	lifecycle sync.Mutex
	vault     sync.RWMutex
	events    nextEvents
}

func (s *Server) SetNext(box *viewer.Reader, state *sql.DB) error {
	if box == nil || state == nil || s.store == nil || s.inbox == nil || s.viewer != nil || s.cipher == nil {
		return errors.New("invalid viewer ownership or duplicate writer")
	}
	origin := strings.TrimRight(strings.TrimSpace(os.Getenv("PUBLIC_SHORT_ORIGIN")), "/")
	if origin != "" {
		u, e := url.Parse(origin)
		if e != nil || u.Host == "" || u.User != nil || u.Path != "" || u.RawQuery != "" || u.Fragment != "" || (u.Scheme != "https" && (u.Scheme != "http" || u.Hostname() != "127.0.0.1" && u.Hostname() != "localhost")) {
			return errors.New("invalid PUBLIC_SHORT_ORIGIN")
		}
	}
	var stateFile os.FileInfo
	if path := s.cfg.InboxStatePath; path != "" {
		info, err := os.Lstat(path)
		if err != nil || !info.Mode().IsRegular() || info.Size() == 0 {
			return errors.New("invalid viewer state file")
		}
		stateFile = info
	}
	s.next = &nextService{archive: s.store.DB(), state: state, stateFile: stateFile, box: box, cipher: s.cipher, origin: origin}
	s.viewer = &viewerService{Reader: box, markRead: func(*http.Cookie) viewer.MarkRead { return s.nextMarkRead }}
	return nil
}

func (s *Server) registerNext(m *gin.RouterGroup) {
	m.Use(func(c *gin.Context) {
		session, ok := s.authorizeMailbox(c)
		if !ok {
			c.Abort()
			return
		}
		c.Set(sessionKey, session)
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 1<<20)
		c.Next()
	})
	m.POST("/messages/:id/read", s.nextRead)
	m.POST("/messages/:id/unread", s.nextRead)
	m.POST("/mark-all-read", s.nextRead)
	m.POST("/inbox/mark-all-read", s.adminAPICSRF(), s.readHistory)
	m.DELETE("/messages", s.removeDelivery)
	m.DELETE("/messages/:id", s.removeDelivery)
	m.POST("/short-links/batch", s.batchLinks)
	m.GET("/view-link", s.viewLink)
	m.GET("/vault", s.listVault)
	m.POST("/vault", s.changeVault)
	m.PATCH("/vault/:id", s.changeVault)
	m.DELETE("/vault/:id", s.changeVault)
	m.DELETE("/vault/:id/alias", s.purgeVault)
	m.POST("/vault/batch-delete", s.purgeVault)
}

func nextError(c *gin.Context, err error) {
	var e *inbox.Error
	switch {
	case errors.As(err, &e):
		c.JSON(e.Status, gin.H{"detail": e.Detail})
	case errors.Is(err, sql.ErrNoRows), errors.Is(err, store.ErrNotFound):
		c.JSON(404, gin.H{"detail": "alias not found"})
	default:
		c.JSON(503, gin.H{"detail": "mail state unavailable"})
	}
}

func requestAddress(c *gin.Context) (string, bool) {
	// URL.Query silently drops malformed values. Never interpret a broken
	// upper bound as permission for an unbounded clear.
	values, err := url.ParseQuery(c.Request.URL.RawQuery)
	if err != nil || len(values["address"]) > 1 || len(values["max_message_id"]) > 1 {
		c.JSON(400, gin.H{"detail": "ambiguous or invalid query"})
		return "", false
	}
	addr := strings.ToLower(strings.TrimSpace(values.Get("address")))
	if addr == "" || strings.ContainsRune(addr, 0) {
		status := 400
		if values.Get("address") == "" {
			status = 422
		}
		c.JSON(status, gin.H{"detail": "missing address"})
		return "", false
	}
	return addr, true
}

func deliveryID(c *gin.Context) (int64, bool) {
	if c.Param("id") == "" {
		return 0, true
	}
	id, e := strconv.ParseInt(c.Param("id"), 10, 64)
	if e != nil || id <= 0 {
		c.JSON(422, gin.H{"detail": "invalid message ID"})
		return 0, false
	}
	return id, true
}

func (s *Server) nextRead(c *gin.Context) {
	addr, ok := requestAddress(c)
	if !ok {
		return
	}
	id, ok := deliveryID(c)
	if !ok {
		return
	}
	ctx := c.Request.Context()
	alias, err := s.store.GetAliasByAddress(ctx, addr)
	if err != nil {
		nextError(c, err)
		return
	}
	if x := c.GetHeader("X-Yuond-Delivery-Alias"); x != "" && x != strconv.FormatInt(alias.ID, 10) {
		c.JSON(409, gin.H{"detail": "delivery changed"})
		return
	}
	if err = s.writeFlags(ctx, alias.ID, id, addr, strings.HasSuffix(c.FullPath(), "/unread")); err != nil {
		nextError(c, err)
		return
	}
	if id == 0 {
		c.JSON(200, gin.H{"ok": true})
		return
	}
	c.Status(204)
}

func (s *Server) nextMarkRead(ctx context.Context, aid, id int64, addr string) error {
	if marked, err := s.next.box.AlreadyRead(ctx, aid, id); err != nil || marked {
		return err
	}
	return s.writeFlags(ctx, aid, id, addr, false)
}

// A delivery lock spans the SQLite commit. No writer can reassign the
// recipient or remove the delivery between the check and the flag change.
// A bulk mark locks only the rows visible to its SELECT, never later arrivals.
func (s *Server) writeFlags(ctx context.Context, aid, id int64, addr string, unread bool) error {
	pg, err := s.next.archive.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer pg.Rollback()
	rows, err := pg.QueryContext(ctx, `SELECT am.message_id FROM alias_messages am JOIN aliases a ON a.id=am.alias_id
 JOIN archived_messages m ON m.id=am.message_id AND m.account_id=a.account_id
 WHERE a.id=$1 AND a.address=$2 AND ($3::bigint=0 OR am.message_id=$3)
 ORDER BY am.message_id FOR SHARE OF a,am`, aid, addr, id)
	if err != nil {
		return err
	}
	defer rows.Close()
	var ids []int64
	for rows.Next() {
		var mid int64
		if e := rows.Scan(&mid); e != nil {
			return e
		}
		ids = append(ids, mid)
	}
	if e := rows.Err(); e != nil {
		return e
	}
	if len(ids) == 0 {
		if id != 0 {
			return &inbox.Error{Status: 404, Detail: "message not found"}
		}
		return nil
	}
	changed, err := s.updateFlags(ctx, aid, ids, unread)
	if err != nil {
		return err
	}
	// The SQLite flag is durable even if the transaction holding the
	// PostgreSQL delivery lock loses its acknowledgement. Preserve that
	// error for the caller but tell peers to reread. The locked alias ID
	// avoids a second lookup on a failing or reassigned mailbox.
	err = pg.Commit()
	if hub := s.next.events.hub; changed && hub != nil {
		hub.Publish(events.Signal{Alias: aid, Kind: "change"})
	}
	return err
}

func (s *Server) updateFlags(ctx context.Context, aid int64, ids []int64, unread bool) (bool, error) {
	if len(ids) == 0 {
		return false, nil
	}
	tx, err := s.next.state.BeginTx(ctx, nil)
	if err != nil {
		return false, err
	}
	defer tx.Rollback()
	query := "INSERT INTO read_messages(alias_id,message_id,read_at) VALUES(?,?,?) ON CONFLICT(alias_id,message_id) DO NOTHING"
	if unread {
		query = "DELETE FROM read_messages WHERE alias_id=? AND message_id=?"
	}
	stmt, err := tx.PrepareContext(ctx, query)
	if err != nil {
		return false, err
	}
	defer stmt.Close()
	changed := false
	now := time.Now().Unix()
	for _, id := range ids {
		args := []any{aid, id}
		if !unread {
			args = append(args, now)
		}
		res, e := stmt.ExecContext(ctx, args...)
		if e != nil {
			return false, e
		}
		n, e := res.RowsAffected()
		if e != nil {
			return false, e
		}
		changed = changed || n > 0
	}
	return changed, tx.Commit()
}

func (s *Server) removeDelivery(c *gin.Context) {
	addr, ok := requestAddress(c)
	if !ok {
		return
	}
	id, ok := deliveryID(c)
	if !ok {
		return
	}
	var limit int64
	if raw, exists := c.GetQuery("max_message_id"); exists && id == 0 {
		var e error
		limit, e = strconv.ParseInt(raw, 10, 64)
		if e != nil || limit < 1 {
			c.JSON(422, gin.H{"detail": "invalid max_message_id"})
			return
		}
	}
	ctx := c.Request.Context()
	a, err := s.store.GetAliasByAddress(ctx, addr)
	if err != nil {
		nextError(c, err)
		return
	}
	ids, removed, err := s.store.DeleteDeliveries(ctx, a, id, limit)
	if err != nil {
		if id > 0 && errors.Is(err, store.ErrNotFound) {
			c.JSON(404, gin.H{"detail": "message not found"})
			return
		}
		nextError(c, err)
		return
	}
	// Only clean the committed delivery keys. A later arrival, even for a
	// clear-all, must survive. Stale flags never participate in counts.
	_, err = s.updateFlags(ctx, a.ID, ids, true)
	s.notifyNext(addr)
	if err != nil {
		nextError(c, err)
		return
	}
	if id != 0 {
		c.JSON(200, gin.H{"deleted": true, "id": id})
		return
	}
	c.JSON(200, gin.H{"cleared": true, "count": len(ids), "deleted": len(ids), "deleted_files": removed})
}

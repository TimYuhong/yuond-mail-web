package httpserver

import (
	"context"
	"database/sql"
	"errors"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"

	"icloud-api/internal/domain"
	"icloud-api/internal/viewer"
)

type vaultRow struct {
	AliasID   int64  `json:"alias_id"`
	Address   string `json:"address"`
	AccountID int64  `json:"account_id"`
	Note      string `json:"note"`
	CreatedAt int64  `json:"created_at"`
}

func (n *nextService) vaultRows(ctx context.Context) (map[int64]vaultRow, error) {
	rows, e := n.state.QueryContext(ctx, "SELECT alias_id,address,account_id,note,created_at FROM vault_aliases")
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	out := map[int64]vaultRow{}
	for rows.Next() {
		var r vaultRow
		if e = rows.Scan(&r.AliasID, &r.Address, &r.AccountID, &r.Note, &r.CreatedAt); e != nil {
			return nil, e
		}
		out[r.AliasID] = r
	}
	return out, rows.Err()
}

func (s *Server) allowAlias(c *gin.Context, id int64) bool {
	var vaulted bool
	if e := s.next.state.QueryRowContext(c.Request.Context(), "SELECT EXISTS(SELECT 1 FROM vault_aliases WHERE alias_id=?)", id).Scan(&vaulted); e != nil {
		writeAdminAPIError(c, 503, "VAULT_CHECK_FAILED", "无法校验自用收藏保护状态")
		return false
	}
	if vaulted {
		writeAdminAPIError(c, 409, "VAULT_PROTECTED", "请先移出自用收藏")
		return false
	}
	return true
}

func (s *Server) changeVault(c *gin.Context) {
	var b struct {
		ID      *int64 `json:"alias_id"`
		Address string
		Note    string
	}
	ctx := c.Request.Context()
	if c.Request.Method != "DELETE" && (c.ShouldBindJSON(&b) != nil || b.ID != nil && *b.ID < 1) {
		c.JSON(422, gin.H{"detail": "invalid vault request"})
		return
	}
	id, ok := deliveryID(c)
	if !ok {
		return
	}
	note := []rune(strings.TrimSpace(b.Note))
	note = note[:min(200, len(note))]
	s.next.lifecycle.Lock()
	defer s.next.lifecycle.Unlock()
	s.next.vault.Lock()
	defer s.next.vault.Unlock()
	var r vaultRow
	switch c.Request.Method {
	case "POST":
		var a domain.Alias
		var e error
		if b.ID != nil {
			a, e = s.store.GetAlias(ctx, *b.ID)
		} else {
			a, e = s.store.GetAliasByAddress(ctx, b.Address)
		}
		if e != nil {
			nextError(c, e)
			return
		}
		id = a.ID
		_, e = s.next.state.ExecContext(ctx, `INSERT INTO vault_aliases(alias_id,address,account_id,note,created_at) VALUES(?,?,?,?,?)
 ON CONFLICT(alias_id) DO UPDATE SET address=excluded.address,account_id=excluded.account_id,
 note=CASE WHEN excluded.note!='' THEN excluded.note ELSE vault_aliases.note END`, id, a.Address, a.AccountID, string(note), time.Now().Unix())
		if e != nil {
			nextError(c, e)
			return
		}
		s.notifyNext(a.Address)
	case "PATCH":
		if _, e := s.next.state.ExecContext(ctx, "UPDATE vault_aliases SET note=? WHERE alias_id=?", string(note), id); e != nil {
			nextError(c, e)
			return
		}
	case "DELETE":
		e := s.next.state.QueryRowContext(ctx, "DELETE FROM vault_aliases WHERE alias_id=? RETURNING address", id).Scan(&r.Address)
		if e != nil && !errors.Is(e, sql.ErrNoRows) {
			nextError(c, e)
			return
		}
		if e == nil {
			s.notifyNext(r.Address)
		}
		c.JSON(200, gin.H{"ok": true, "alias_id": id, "removed": e == nil})
		return
	}
	var total int
	e := s.next.state.QueryRowContext(ctx, `SELECT alias_id,address,account_id,note,created_at,(SELECT COUNT(*) FROM vault_aliases) FROM vault_aliases WHERE alias_id=?`, id).Scan(&r.AliasID, &r.Address, &r.AccountID, &r.Note, &r.CreatedAt, &total)
	if errors.Is(e, sql.ErrNoRows) {
		c.JSON(404, gin.H{"detail": "vault alias not found"})
		return
	}
	if e != nil {
		nextError(c, e)
		return
	}
	out := gin.H{"ok": true, "item": r}
	if c.Request.Method == "POST" {
		out["total_vault_count"] = total
	}
	c.JSON(200, out)
}

type ownerLabel struct {
	name   string
	custom bool
}

func (n *nextService) ownerLabels(ctx context.Context) (map[int64]ownerLabel, error) {
	rows, e := n.archive.QueryContext(ctx, `SELECT ac.id,ac.name,lower(ac.email::text),lower(ac.imap_username),
 COALESCE(ams.mailbox_type,to_jsonb(ac)->>'mailbox_type','') FROM accounts ac
 LEFT JOIN account_mailbox_settings ams ON ams.account_id=ac.id`)
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	out := map[int64]ownerLabel{}
	for rows.Next() {
		var id int64
		var name, email, user, kind string
		if e := rows.Scan(&id, &name, &email, &user, &kind); e != nil {
			return nil, e
		}
		name = strings.TrimSpace(name)
		// Imported accounts can predate normalization of these three fields.
		email, user = strings.TrimSpace(email), strings.TrimSpace(user)
		kind = strings.TrimSpace(kind)
		custom := strings.HasPrefix(email, "custom@")
		inbox := strings.HasPrefix(user, "inbox@")
		switch {
		case custom:
			name = strings.TrimPrefix(email, "custom")
		case name == "" && inbox:
			name = strings.TrimPrefix(user, "inbox")
		case name == "":
			name = email
		}
		out[id] = ownerLabel{name, custom || inbox || strings.EqualFold(kind, "custom")}
	}
	return out, rows.Err()
}

func (r vaultRow) matches(a domain.Alias) bool {
	return a.ID == r.AliasID && a.AccountID == r.AccountID && strings.EqualFold(r.Address, a.Address)
}

func (s *Server) listVault(c *gin.Context) {
	ctx := c.Request.Context()
	var account int64
	if raw, ok := c.GetQuery("account_id"); ok {
		var e error
		account, e = strconv.ParseInt(raw, 10, 64)
		if e != nil || account < 1 {
			c.JSON(422, gin.H{"detail": "invalid account_id"})
			return
		}
	}
	query := strings.ToLower(strings.TrimSpace(c.Query("query")))
	s.next.vault.RLock()
	defer s.next.vault.RUnlock()
	vault, e := s.next.vaultRows(ctx)
	if e != nil {
		nextError(c, e)
		return
	}
	ids := make([]int64, 0, len(vault))
	for id := range vault {
		ids = append(ids, id)
	}
	aliases, e := s.store.AliasesByIDs(ctx, ids)
	if e != nil {
		nextError(c, e)
		return
	}
	owners, e := s.next.ownerLabels(ctx)
	if e != nil {
		nextError(c, e)
		return
	}
	counts := map[int64]int{}
	matched := aliases[:0]
	ids = ids[:0]
	for _, a := range aliases {
		r := vault[a.ID]
		if !r.matches(a) {
			c.JSON(409, gin.H{"detail": "vault owner changed"})
			return
		}
		counts[a.AccountID]++
		if account != 0 && account != a.AccountID {
			continue
		}
		if query != "" && !strings.Contains(strings.ToLower(strings.Join([]string{a.Address, a.Label, a.AccountEmail, owners[a.AccountID].name, r.Note}, "\n")), query) {
			continue
		}
		matched = append(matched, a)
		ids = append(ids, a.ID)
	}
	slices.SortFunc(matched, func(a, b domain.Alias) int {
		x, y := vault[a.ID].CreatedAt, vault[b.ID].CreatedAt
		if x > y || x == y && a.ID > b.ID {
			return -1
		}
		if a.ID == b.ID {
			return 0
		}
		return 1
	})
	totals, e := s.next.box.VaultCounts(ctx, ids)
	if e != nil {
		nextError(c, e)
		return
	}
	codes, e := s.next.issueLinks(ctx, matched)
	if e != nil {
		nextError(c, e)
		return
	}
	items := make([]gin.H, 0, len(matched))
	for _, a := range matched {
		r := vault[a.ID]
		links := s.next.links(a.Address, codes[a.ID])
		items = append(items, gin.H{"id": a.ID, "alias_id": a.ID, "address": a.Address, "account_id": a.AccountID,
			"account_name": owners[a.AccountID].name, "account_email": a.AccountEmail, "label": a.Label, "enabled": a.Enabled, "last_sync_status": a.LastSyncStatus,
			"last_synced_at": viewer.DisplayTime(a.LastSyncedAt), "last_accessed_at": viewer.DisplayTime(a.LastAccessedAt), "latest_received_at": viewer.DisplayTime(a.LatestReceivedAt),
			"note": r.Note, "created_at": r.CreatedAt, "short_code": codes[a.ID], "short_view_url": links["short_view_url"], "short_otp_url": links["short_otp_url"], "total": totals[a.ID].Total, "unread": totals[a.ID].Unread})
	}
	size := len(aliases)
	if account != 0 {
		size = counts[account]
	}
	c.JSON(200, gin.H{"items": items, "total_vault_count": len(aliases), "account_vault_count": size, "account_counts": counts})
}

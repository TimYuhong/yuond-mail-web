package httpserver

import (
	"context"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"

	"icloud-api/internal/domain"
	"icloud-api/internal/viewer"
)

// Both admin prefixes must pass the same vault check after session + CSRF.
func (s *Server) guardNext(c *gin.Context) {
	path := c.FullPath()
	account := strings.HasSuffix(path, "/accounts/:id") && c.Request.Method == "DELETE"
	if !account && (!strings.Contains(path, "/aliases/:id") || c.Request.Method == "GET") {
		return
	}
	id, ok := adminAPIParseID(c)
	if !ok {
		c.Abort()
		return
	}
	ctx := c.Request.Context()
	s.next.lifecycle.Lock()
	defer s.next.lifecycle.Unlock()
	if c.Request.Method != "DELETE" {
		s.next.vault.Lock()
		defer s.next.vault.Unlock()
	}
	ids := []int64{id}
	if account {
		all, e := s.next.vaultRows(ctx)
		if e != nil {
			writeAdminAPIError(c, 503, "VAULT_CHECK_FAILED", "无法校验自用收藏保护状态")
			c.Abort()
			return
		}
		aliases, e := s.store.ListAliasesByAccount(ctx, id)
		if e != nil {
			s.writeAdminAPIInternalError(c, e)
			c.Abort()
			return
		}
		ids = ids[:0]
		for _, a := range aliases {
			if _, ok := all[a.ID]; ok {
				writeAdminAPIError(c, 409, "VAULT_PROTECTED", "主号下仍有自用邮箱")
				c.Abort()
				return
			}
			ids = append(ids, a.ID)
		}
	} else if !s.allowAlias(c, id) {
		c.Abort()
		return
	}
	c.Next()
	if c.Writer.Status() >= 200 && c.Writer.Status() < 300 && (c.Request.Method == "DELETE" || c.Request.Method == "POST") {
		if c.Request.Method == "DELETE" {
			s.next.vault.Lock()
			defer s.next.vault.Unlock()
		}
		if e := s.next.forget(ctx, ids, c.Request.Method == "DELETE"); e != nil {
			_ = c.Error(e)
		}
	}
}

func (n *nextService) forget(parent context.Context, ids []int64, deleted bool) error {
	if len(ids) == 0 {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(parent), 5*time.Second)
	defer cancel()
	tx, e := n.state.BeginTx(ctx, nil)
	if e != nil {
		return e
	}
	defer tx.Rollback()
	tables := []string{"short_links"}
	if deleted {
		tables = append(tables, "read_messages", "vault_aliases")
	}
	for _, table := range tables {
		for _, id := range ids {
			if _, e = tx.ExecContext(ctx, "DELETE FROM "+table+" WHERE alias_id=?", id); e != nil {
				return e
			}
		}
	}
	return tx.Commit()
}

func (n *nextService) outsideVault(ctx context.Context, aliases []domain.Alias) ([]domain.Alias, error) {
	vault, e := n.vaultRows(ctx)
	if e != nil {
		return nil, e
	}
	out := aliases[:0]
	for _, a := range aliases {
		if _, hidden := vault[a.ID]; !hidden {
			out = append(out, a)
		}
	}
	return out, nil
}

func (s *Server) listExternal(c *gin.Context, account *int64, query string, limit, offset int) {
	mode, filter := c.GetQuery("filter")
	if !filter {
		mode = "all"
	}
	counts := map[string]int{"all": 0, "custom": 0, "icloud": 0, "unread": 0}
	if _, ok := counts[mode]; !ok || filter && limit > 500 {
		writeAdminAPIError(c, 400, "INVALID_ARGUMENT", "筛选或分页参数无效")
		return
	}
	ctx := c.Request.Context()
	s.next.vault.RLock()
	defer s.next.vault.RUnlock()
	vault, e := s.next.vaultRows(ctx)
	if e != nil {
		writeAdminAPIError(c, 503, "VAULT_CHECK_FAILED", "无法校验自用收藏保护状态")
		return
	}
	owners, e := s.next.ownerLabels(ctx)
	if e != nil {
		s.writeAdminAPIInternalError(c, e)
		return
	}
	var summary viewer.UnreadResult
	if filter {
		summary, e = s.next.box.Unread(ctx, "")
		if e != nil {
			s.writeAdminAPIInternalError(c, e)
			return
		}
	}
	// No credential decryption for discarded aliases. Keep address/id ordering
	// and literal case-insensitive substring search from ListAliasesPage.
	rows, e := s.next.archive.QueryContext(ctx, `SELECT id,account_id,lower(address::text) FROM aliases
 WHERE ($1::bigint IS NULL OR account_id=$1) AND ($2::text='' OR strpos(lower(address::text),lower($2))>0 OR strpos(lower(label),lower($2))>0)
 ORDER BY address,id`, account, strings.ReplaceAll(query, "\x00", ""))
	if e != nil {
		s.writeAdminAPIInternalError(c, e)
		return
	}
	defer rows.Close()
	ids := make([]int64, 0, limit)
	for rows.Next() {
		var id, aid int64
		var address string
		if e := rows.Scan(&id, &aid, &address); e != nil {
			s.writeAdminAPIInternalError(c, e)
			return
		}
		if _, ok := vault[id]; ok {
			continue
		}
		kind := "icloud"
		if owners[aid].custom {
			kind = "custom"
		}
		unread := summary.Summary[address].Unread > 0
		counts["all"]++
		counts[kind]++
		if unread {
			counts["unread"]++
		}
		if (mode == "all" || mode == kind || mode == "unread" && unread) && counts[mode] > offset && len(ids) < limit {
			ids = append(ids, id)
		}
	}
	if e := rows.Err(); e != nil {
		s.writeAdminAPIInternalError(c, e)
		return
	}
	aliases, e := s.store.AliasesByIDs(ctx, ids)
	if e != nil {
		s.writeAdminAPIInternalError(c, e)
		return
	}
	type item struct {
		adminAPIAliasDTO
		Unread *int64 `json:"unread,omitempty"`
	}
	items := make([]item, 0, len(aliases))
	for _, a := range aliases {
		dto, e := s.adminAPIAliasFromDomain(a)
		if e != nil {
			s.writeAdminAPIInternalError(c, e)
			return
		}
		it := item{adminAPIAliasDTO: dto}
		if filter {
			v := summary.Summary[strings.ToLower(a.Address)].Unread
			it.Unread = &v
		}
		items = append(items, it)
	}
	data := gin.H{"items": items, "pagination": adminAPIPagination(limit, offset, counts[mode])}
	if filter {
		data["counts"] = counts
	}
	writeAdminAPIData(c, 200, data)
}

// Run the existing local/Apple deletion, confirmation and audit path once per
// entry. Buffer only status for the batch response, never an upstream secret.
type purgeStatus struct {
	gin.ResponseWriter
	status int
	header http.Header
}

func (w *purgeStatus) Header() http.Header { return w.header }

func (w *purgeStatus) WriteHeader(status int) { w.status = status }

func (w *purgeStatus) WriteHeaderNow() {}

func (w *purgeStatus) Write(p []byte) (int, error) { return len(p), nil }

func (w *purgeStatus) WriteString(p string) (int, error) { return len(p), nil }

func (w *purgeStatus) Status() int { return w.status }

func (w *purgeStatus) Written() bool { return w.status != 0 }

func (s *Server) purgeOne(c *gin.Context, id int64) (int, string) {
	ctx := c.Request.Context()
	s.next.lifecycle.Lock()
	defer s.next.lifecycle.Unlock()
	vault, e := s.next.vaultRows(ctx)
	if e != nil {
		return 503, "无法校验自用收藏保护状态"
	}
	r, ok := vault[id]
	if !ok {
		return 0, "vault alias not found"
	}
	a, e := s.store.GetAlias(ctx, id)
	if e != nil || !r.matches(a) {
		return 409, "邮箱归属已变化"
	}
	cc := c.Copy()
	w := &purgeStatus{ResponseWriter: cc.Writer, header: make(http.Header)}
	cc.Writer = w
	cc.Params = gin.Params{{Key: "id", Value: strconv.FormatInt(id, 10)}}
	s.adminAPIDeleteAlias(cc)
	if w.status != 204 {
		return max(400, w.status), "删除邮箱失败"
	}
	s.next.vault.Lock()
	defer s.next.vault.Unlock()
	if e = s.next.forget(ctx, []int64{id}, true); e != nil {
		return 503, "清理本地记录失败"
	}
	s.notifyNext(a.Address)
	return 204, ""
}

func (s *Server) purgeVault(c *gin.Context) {
	if c.Request.Method == "DELETE" {
		id, ok := deliveryID(c)
		if !ok {
			return
		}
		status, message := s.purgeOne(c, id)
		if status == 0 {
			status = 404
		}
		if status != 204 {
			c.JSON(status, gin.H{"detail": message})
			return
		}
		c.JSON(200, gin.H{"ok": true, "deleted": true, "alias_id": id})
		return
	}
	var body struct {
		IDs []int64 `json:"alias_ids"`
	}
	if c.ShouldBindJSON(&body) != nil || len(body.IDs) < 1 || len(body.IDs) > 200 {
		c.JSON(422, gin.H{"detail": "invalid alias_ids"})
		return
	}
	seen := map[int64]bool{}
	deleted, skipped, failed := []int64{}, []int64{}, []gin.H{}
	for _, id := range body.IDs {
		if id <= 0 || seen[id] {
			continue
		}
		seen[id] = true
		status, msg := s.purgeOne(c, id)
		switch status {
		case 0:
			skipped = append(skipped, id)
		case 204:
			deleted = append(deleted, id)
		default:
			failed = append(failed, gin.H{"alias_id": id, "status": status, "message": msg})
		}
	}
	if len(seen) == 0 {
		writeAdminAPIError(c, 400, "INVALID_ARGUMENT", "缺少有效的邮箱 ID")
		return
	}
	c.JSON(200, gin.H{"ok": len(failed) == 0, "deleted_count": len(deleted), "deleted_ids": deleted, "failed": failed, "skipped": skipped})
}

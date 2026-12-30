package httpserver

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"errors"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/gin-gonic/gin"

	"icloud-api/internal/domain"
	"icloud-api/internal/secure"
)

var linkPattern = regexp.MustCompile("^[A-Za-z0-9]{8,16}$")
var errPublic = errors.New("invalid mailbox link")

// Preserve the three link versions accepted by the original public viewer.
// This does not change which credentials the native API endpoints accept.
func (n *nextService) publicAlias(ctx context.Context, code, token string) (domain.Alias, error) {
	var a domain.Alias
	var expected string
	var verify func(string, int64, []byte) bool
	if (code == "") == (token == "") {
		return a, errPublic
	}
	if code != "" {
		if !linkPattern.MatchString(code) {
			return a, errPublic
		}
		if err := n.state.QueryRowContext(ctx, "SELECT alias_id,api_key_hash_hex FROM short_links WHERE code=?", code).Scan(&a.ID, &expected); err != nil {
			return a, errPublic
		}
	} else {
		if id, ok := secure.OTPTokenAliasID(token); ok {
			a.ID = id
			verify = n.cipher.VerifyOTPToken
		} else if id, ok := secure.RecentMailTokenAliasID(token); ok {
			a.ID = id
			verify = n.cipher.VerifyRecentMailToken
		} else if id, ok := secure.DirectLinkTokenAliasID(token); ok {
			a.ID = id
			verify = n.cipher.VerifyDirectLinkToken
		} else {
			return a, errPublic
		}
	}
	err := n.archive.QueryRowContext(ctx, "SELECT a.account_id,CAST(a.address AS text),a.api_key_hash,a.enabled AND ac.enabled FROM aliases a JOIN accounts ac ON ac.id=a.account_id WHERE a.id=$1", a.ID).Scan(&a.AccountID, &a.Address, &a.APIKeyHash, &a.Enabled)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return a, errPublic
	}
	if code != "" {
		matches := err == nil && len(a.APIKeyHash) == 32 && hmac.Equal([]byte(expected), []byte(hex.EncodeToString(a.APIKeyHash)))
		if !matches {
			// Remove only the exact obsolete generation, never a newly issued link.
			_, _ = n.state.ExecContext(ctx, "DELETE FROM short_links WHERE code=? AND alias_id=? AND api_key_hash_hex=?", code, a.ID, expected)
			return a, errPublic
		}
	} else if err != nil || !verify(token, a.ID, a.APIKeyHash) {
		return a, errPublic
	}
	// Keep the link for later reuse, but enforce the console's self-use
	// isolation during every page, body, OTP and SSE authorization.
	var private bool
	if err = n.state.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM vault_aliases WHERE alias_id=?)", a.ID).Scan(&private); err != nil || private || !a.Enabled || a.Address == "" {
		return a, errPublic
	}
	return a, nil
}

func (n *nextService) resolvePublic(ctx context.Context, code, token string) (string, int64, error) {
	a, err := n.publicAlias(ctx, code, token)
	if err != nil {
		return "", 0, err
	}
	return a.Address, a.ID, nil
}

func (s *Server) shortOTP(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	c.Header("Referrer-Policy", "no-referrer")
	ctx := c.Request.Context()
	a, e := s.next.publicAlias(ctx, c.Param("code"), "")
	if e != nil {
		c.JSON(401, gin.H{"detail": "unauthorized"})
		return
	}
	token, e := s.cipher.OTPToken(a.ID, a.APIKeyHash)
	if e != nil {
		nextError(c, e)
		return
	}
	// Use the existing IP/alias limiter, live key check, synchronization
	// and access timestamp. Never forward a caller-supplied bearer credential.
	orig := c.Request
	req := orig.Clone(ctx)
	req.Header.Del("Authorization")
	req.URL.RawQuery = url.Values{"token": {token}}.Encode()
	c.Request = req
	defer func() { c.Request = orig }()
	binding, records, location, ok := s.loadOTPRecords(c)
	if !ok {
		return
	}
	if binding.Alias.ID != a.ID {
		c.JSON(401, gin.H{"detail": "unauthorized"})
		return
	}
	var result []domain.OTPRecord
	if len(records) > 0 {
		item, found, err := s.next.box.LatestCode(ctx, a.ID)
		if err != nil {
			nextError(c, err)
			return
		}
		if found {
			result = []domain.OTPRecord{item}
		}
	}
	if _, id, e := s.next.resolvePublic(ctx, c.Param("code"), ""); e != nil || id != a.ID {
		c.JSON(401, gin.H{"detail": "unauthorized"})
		return
	}
	writeCompactOTP(c, binding, result, location)
}

func (n *nextService) issueLinks(ctx context.Context, aliases []domain.Alias) (map[int64]string, error) {
	out := make(map[int64]string, len(aliases))
	if len(aliases) == 0 {
		return out, nil
	}
	tx, e := n.state.BeginTx(ctx, nil)
	if e != nil {
		return nil, e
	}
	defer tx.Rollback()
	for _, a := range aliases {
		if len(a.APIKeyHash) != 32 {
			return nil, errPublic
		}
		digest := hex.EncodeToString(a.APIKeyHash)
		var code string
		err := tx.QueryRowContext(ctx, "SELECT code FROM short_links WHERE alias_id=? AND api_key_hash_hex=?", a.ID, digest).Scan(&code)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return nil, err
		}
		if errors.Is(err, sql.ErrNoRows) {
			for i := 0; i < 8; i++ {
				fresh := rand.Text()[:12]
				res, e := tx.ExecContext(ctx, "INSERT INTO short_links(code,alias_id,api_key_hash_hex,created_at) VALUES(?,?,?,?) ON CONFLICT(code) DO NOTHING", fresh, a.ID, digest, time.Now().Unix())
				if e != nil {
					return nil, e
				}
				rows, e := res.RowsAffected()
				if e != nil {
					return nil, e
				}
				if rows == 1 {
					code = fresh
					break
				}
			}
		}
		if !linkPattern.MatchString(code) {
			return nil, errPublic
		}
		out[a.ID] = code
	}
	return out, tx.Commit()
}

func (n *nextService) links(addr, code string) gin.H {
	v, o := "/html/"+code, "/json/"+code
	return gin.H{"address": addr, "short_code": code, "short_view_path": v, "short_otp_path": o,
		"short_view_url": n.origin + v, "short_otp_url": n.origin + o}
}

func (s *Server) viewLink(c *gin.Context) {
	addr, ok := requestAddress(c)
	if !ok {
		return
	}
	ctx := c.Request.Context()
	s.next.vault.RLock()
	defer s.next.vault.RUnlock()
	a, e := s.store.GetAliasByAddress(ctx, addr)
	if e != nil {
		nextError(c, e)
		return
	}
	if !s.allowAlias(c, a.ID) {
		return
	}
	if !a.Enabled {
		c.JSON(409, gin.H{"detail": "alias disabled"})
		return
	}
	token, e := s.cipher.OTPToken(a.ID, a.APIKeyHash)
	if e != nil {
		nextError(c, e)
		return
	}
	codes, e := s.next.issueLinks(ctx, []domain.Alias{a})
	if e != nil {
		nextError(c, e)
		return
	}
	fields := s.next.links(a.Address, codes[a.ID])
	fields["view_path"] = "/api/v1/view?token=" + url.QueryEscape(token)
	fields["json_path"] = "/api/v1/view/messages?token=" + url.QueryEscape(token)
	c.JSON(200, fields)
}

func (s *Server) batchLinks(c *gin.Context) {
	var body struct {
		Addresses []string `json:"addresses"`
	}
	if c.ShouldBindJSON(&body) != nil || len(body.Addresses) > 500 {
		c.JSON(422, gin.H{"detail": "invalid addresses"})
		return
	}
	ctx := c.Request.Context()
	s.next.vault.RLock()
	defer s.next.vault.RUnlock()
	vault, e := s.next.vaultRows(ctx)
	if e != nil {
		nextError(c, e)
		return
	}
	list := make([]string, 0, len(body.Addresses))
	for _, v := range body.Addresses {
		if strings.Contains(v, "@") {
			list = append(list, strings.ToLower(strings.TrimSpace(v)))
		}
	}
	rows, e := s.next.archive.QueryContext(ctx, "SELECT id,address::text,api_key_hash,enabled FROM aliases WHERE lower(address::text)=ANY($1::text[]) ORDER BY id", list)
	if e != nil {
		nextError(c, e)
		return
	}
	defer rows.Close()
	skipped := []string{}
	var aliases []domain.Alias
	for rows.Next() {
		var a domain.Alias
		if e = rows.Scan(&a.ID, &a.Address, &a.APIKeyHash, &a.Enabled); e != nil {
			nextError(c, e)
			return
		}
		if _, ok := vault[a.ID]; ok {
			skipped = append(skipped, a.Address)
		} else if a.Enabled {
			aliases = append(aliases, a)
		}
	}
	if e = rows.Err(); e != nil {
		nextError(c, e)
		return
	}
	codes, e := s.next.issueLinks(ctx, aliases)
	if e != nil {
		nextError(c, e)
		return
	}
	items := gin.H{}
	for _, a := range aliases {
		items[strings.ToLower(a.Address)] = s.next.links(a.Address, codes[a.ID])
	}
	c.JSON(200, gin.H{"items": items, "skipped_vault_addresses": skipped})
}

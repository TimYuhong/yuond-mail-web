package httpserver

import (
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"slices"
	"sort"
	"strconv"
	"strings"

	"github.com/gin-gonic/gin"
	"icloud-api/internal/domain"
	"icloud-api/internal/relay"
	"icloud-api/internal/store"
)

func (s *Server) registerRelay(group *gin.RouterGroup) {
	svc := relay.New(relay.FromEnv(), s.store, s.next.state, s.cipher)
	s.relayRoutes(group, svc)
}

func (s *Server) relayRoutes(group *gin.RouterGroup, svc *relay.Service) {
	// Apply backpressure before starting external IMAP/DNS/helper work. Do not
	// occupy database connections or starve the inbox authentication queue.
	slots := make(chan struct{}, 16)
	m := group.Group("/mail-box", func(c *gin.Context) {
		session, ok := s.authorizeMailbox(c)
		if !ok {
			c.Abort()
			return
		}
		select {
		case slots <- struct{}{}:
			defer func() { <-slots }()
		default:
			c.AbortWithStatusJSON(503, gin.H{"detail": "relay service busy"})
			return
		}
		c.Set(sessionKey, session)
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 8192)
		c.Next()
	})
	m.GET("/domains", func(c *gin.Context) { s.domainList(c, svc) })
	m.POST("/domains", func(c *gin.Context) { s.domainCreate(c, svc) })
	m.GET("/domains/check-mx", func(c *gin.Context) {
		if c.Query("domain") == "" {
			c.JSON(422, gin.H{"detail": "missing domain"})
			return
		}
		d, err := relay.Domain(c.Query("domain"))
		if err != nil {
			c.JSON(400, gin.H{"detail": err.Error()})
			return
		}
		c.JSON(200, relay.CheckMX(c.Request.Context(), d, svc.SNI, svc.MX))
	})
	account := m.Group("/accounts/:id/maddy-relay", func(c *gin.Context) {
		if c.Request.Method == http.MethodPost {
			sess := c.MustGet(sessionKey).(domain.Session)
			if sess.CSRF == "" || subtle.ConstantTimeCompare([]byte(strings.TrimSpace(c.GetHeader(adminAPICSRFHeader))), []byte(sess.CSRF)) != 1 {
				c.AbortWithStatusJSON(403, gin.H{"detail": "invalid CSRF token"})
				return
			}
		}
		id, err := strconv.ParseInt(c.Param("id"), 10, 64)
		if err != nil || id <= 0 {
			c.AbortWithStatusJSON(400, gin.H{"detail": "invalid account_id"})
			return
		}
		c.Set("relayAccount", id)
		c.Next()
	})
	account.POST("/provision", func(c *gin.Context) {
		body := struct {
			Domain    string `json:"domain"`
			LocalPart string `json:"local_part"`
		}{Domain: "yuond.test"}
		if !relayBody(c, &body, true) {
			return
		}
		ctx, id := c.Request.Context(), c.MustGet("relayAccount").(int64)
		var res relay.Provisioned
		err := s.withAccountLock(ctx, id, func() error {
			var err error
			res, err = svc.Provision(ctx, id, body.Domain, body.LocalPart)
			return err
		})
		if err != nil {
			relayError(c, err)
			return
		}
		c.JSON(200, res)
	})
	account.GET("/verification-code", func(c *gin.Context) {
		res, err := svc.Verification(c.Request.Context(), c.MustGet("relayAccount").(int64), c.Query("address"), c.Query("version"))
		if err != nil {
			relayError(c, err)
			return
		}
		c.JSON(200, res)
	})
	account.POST("/bind", func(c *gin.Context) {
		var body struct {
			Address string `json:"address"`
			Version string `json:"version"`
		}
		if !relayBody(c, &body, true) {
			return
		}
		ctx, id := c.Request.Context(), c.MustGet("relayAccount").(int64)
		var t relay.Target
		var updated bool
		err := s.withAccountLock(ctx, id, func() error {
			var err error
			t, updated, err = svc.Bind(ctx, id, body.Address, body.Version)
			return err
		})
		if err != nil {
			relayError(c, err)
			return
		}
		if updated {
			sess := c.MustGet(sessionKey).(domain.Session)
			s.audit(c, &sess.AdminID, sess.Username, "update", "account", strconv.FormatInt(id, 10), "success", "maddy-relay")
			s.relayDiscover()
			if s.idleSync != nil {
				_ = s.idleSync(id)
			}
		}
		c.JSON(200, gin.H{"bound": true, "account_id": id, "address": t.Address, "imap_host": t.Host, "imap_port": t.Port})
	})
}

func relayBody(c *gin.Context, v any, optional bool) bool {
	dec := json.NewDecoder(c.Request.Body)
	err := dec.Decode(v)
	if optional && err == io.EOF {
		return true
	}
	if err != nil || dec.Decode(&struct{}{}) != io.EOF {
		c.JSON(422, gin.H{"detail": "invalid request body"})
		return false
	}
	return true
}
func relayError(c *gin.Context, err error) {
	status, msg := relay.PublicError(err)
	c.JSON(status, gin.H{"detail": msg})
}

func (s *Server) domainList(c *gin.Context, svc *relay.Service) {
	ctx := c.Request.Context()
	helper, err := svc.Helper(ctx, relay.Request{Action: "list_domains"})
	available := err == nil && helper.OK
	configured := map[string]bool{}
	if available {
		for _, raw := range helper.Domains {
			if d, err := relay.Domain(raw); err == nil {
				configured[d] = true
			}
		}
	}
	accounts, err := svc.Store.ListAccounts(ctx)
	if err != nil {
		relayError(c, err)
		return
	}
	sort.Slice(accounts, func(i, j int) bool { return accounts[i].ID < accounts[j].ID })
	counts, err := svc.Store.RelayAliasCounts(ctx)
	if err != nil {
		relayError(c, err)
		return
	}
	byDomain := map[string][]gin.H{}
	for d := range configured {
		byDomain[d] = []gin.H{}
	}
	for _, a := range accounts {
		d, ok := strings.CutPrefix(domain.NormalizeEmail(a.IMAPUsername), "inbox@")
		if !ok {
			d, ok = strings.CutPrefix(domain.NormalizeEmail(a.Email), "custom@")
		}
		if !ok || d == "" {
			continue
		}
		byDomain[d] = append(byDomain[d], gin.H{"account_id": a.ID, "name": a.Name, "email": a.Email, "alias_count": counts[d], "last_sync_status": a.LastSyncStatus, "enabled": a.Enabled})
	}
	names := make([]string, 0, len(byDomain))
	for d := range byDomain {
		names = append(names, d)
	}
	slices.Sort(names)
	entries := make([]gin.H, 0, len(names))
	for _, d := range names {
		addr := "inbox@" + d
		connected, lastError := s.relayIdle(addr)
		entries = append(entries, gin.H{"domain": d, "in_maddy": configured[d], "accounts": byDomain[d], "idle": gin.H{"mailbox": addr, "connected": connected, "last_error": lastError}})
	}
	c.JSON(200, gin.H{"domains": entries, "mail_host": svc.SNI, "helper_available": available})
}

func (s *Server) domainCreate(c *gin.Context, svc *relay.Service) {
	var body struct {
		Domain string `json:"domain"`
		Name   string `json:"name"`
	}
	if !relayBody(c, &body, false) {
		return
	}
	d, err := relay.Domain(body.Domain)
	if err != nil {
		c.JSON(400, gin.H{"detail": err.Error()})
		return
	}
	if s.next == nil || s.next.events.idle == nil {
		c.JSON(503, gin.H{"detail": "idle watcher not configured"})
		return
	}
	addr := "inbox@" + d
	ctx := c.Request.Context()
	find := func() (domain.Account, error) {
		acct, err := svc.Store.GetAccountByEmail(ctx, "custom@"+d)
		if err == nil && (!acct.Enabled || acct.MailboxType != domain.MailboxTypeCustom || !strings.EqualFold(acct.IMAPUsername, addr) || !svc.Local(acct.IMAPHost) || acct.IMAPPort != svc.Port) {
			return domain.Account{}, &relay.Failure{Status: 409, Detail: "existing account disabled or incompatible"}
		}
		return acct, err
	}
	a, err := find()
	existed := err == nil
	if !existed {
		if !errors.Is(err, store.ErrNotFound) {
			relayError(c, err)
			return
		}
		if svc.Password == "" || svc.Cipher == nil {
			c.JSON(503, gin.H{"detail": "Maddy IMAP password not configured"})
			return
		}
		if strings.TrimSpace(body.Name) == "" {
			body.Name = d
		}
		candidate, pw, problem := adminAPIAccountInputWithMailbox(body.Name, "", addr, svc.Password, &svc.SNI, &svc.Port, domain.Account{Enabled: true, MailboxType: domain.MailboxTypeCustom, EmailSuffix: d})
		if problem != "" {
			c.JSON(400, gin.H{"detail": problem})
			return
		}
		candidate.PasswordCiphertext, err = svc.Cipher.Encrypt(pw)
		if err != nil {
			relayError(c, err)
			return
		}
		a = candidate
	}
	helper, err := svc.Helper(ctx, relay.Request{Action: "add_domain", Domain: d})
	if err != nil {
		c.JSON(503, gin.H{"detail": "maddy helper unavailable"})
		return
	}
	if !helper.OK && helper.Error == relay.RollbackFailure {
		c.JSON(502, gin.H{"detail": relay.RollbackFailure})
		return
	}
	if !helper.OK || !strings.EqualFold(helper.Mailbox, addr) {
		c.JSON(502, gin.H{"detail": "add_domain failed"})
		return
	}
	if !existed {
		a, err = svc.Store.CreateAccount(ctx, a)
		if err != nil {
			// Concurrent onboarding can win the unique identity after helper success.
			a, err = find()
			if err != nil {
				c.JSON(502, gin.H{"detail": "create account failed"})
				return
			}
			existed = true
		} else {
			sess := c.MustGet(sessionKey).(domain.Session)
			s.audit(c, &sess.AdminID, sess.Username, "create", "account", strconv.FormatInt(a.ID, 10), "success", "")
		}
	}
	idle := s.relayDiscover()
	mx := relay.CheckMX(ctx, d, svc.SNI, svc.MX)
	c.JSON(200, gin.H{"ok": true, "domain": d, "mailbox": addr, "account_id": a.ID, "already_existed": existed, "mx_ok": mx.OK, "mx_records": mx.Records, "maddy_ok": true, "account_ok": true, "idle_triggered": idle, "mx_status": mx.Status})
}

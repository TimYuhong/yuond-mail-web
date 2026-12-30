package httpserver

import (
	"context"
	"embed"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/gin-gonic/gin"

	"icloud-api/internal/config"
	"icloud-api/internal/domain"
	"icloud-api/internal/secure"
	"icloud-api/internal/sendericon"
	"icloud-api/internal/store"
	"icloud-api/internal/syncer"
)

//go:embed docs.html
var publicDocsAssets embed.FS

type Server struct {
	store           *store.Store
	cipher          *secure.Cipher
	cfg             config.Config
	logger          *slog.Logger
	applicationLogs ApplicationLogSource
	now             func() time.Time
	sync            func(int64) error
	idleSync        func(int64) error
	idleWakeSync    func(int64, time.Time) error
	syncProgress    func(int64) (domain.MailboxSyncProgress, bool)
	hmeSync         HMESyncService
	autoCreate      AliasAutoCreationService
	lockAccount     func(context.Context, int64, func() error) error
	seenNotify      func()
	ready           func() bool
	readiness       probeGroup
	inbox           *inboxService
	viewer          *viewerService
	next            *nextService

	createNowMu    sync.Mutex
	createNowUntil map[int64]time.Time // Zero while creation is in flight.

	mailSyncWakeMu sync.Mutex
	mailSyncWake   map[int64]time.Time

	loginLimiter         *windowLimiter
	loginRequestLimiter  *windowLimiter
	apiLimiter           *windowLimiter
	apiIPLimiter         *windowLimiter
	externalAPILimiter   *windowLimiter
	oauthTokenHash       []byte
	oauthTokenConfigured bool
}

// SetHMESyncService configures Apple Hide My Email authentication and
// directory synchronization. It must be called before Router starts serving.
func (s *Server) SetHMESyncService(service HMESyncService) {
	s.hmeSync = service
}

// AliasAutoCreationService supplies the durable per-account scheduler to the
// administrator API. It is optional so embedders that do not run the worker
// can still use the rest of the server.
type AliasAutoCreationService interface {
	GetSchedule(context.Context, int64) (domain.AliasCreationSchedule, error)
	SetEnabled(context.Context, int64, bool) (domain.AliasCreationSchedule, error)
}

func (s *Server) SetAliasAutoCreationService(service AliasAutoCreationService) {
	s.autoCreate = service
}

// SetAutoCreationService is an alias retained for embedders using the shorter
// name introduced during the worker integration.
func (s *Server) SetAutoCreationService(service AliasAutoCreationService) {
	s.SetAliasAutoCreationService(service)
}

// SetAccountLocker makes account mutations share the sync manager's keyed
// lock. It must be configured before Router starts serving requests.
func (s *Server) SetAccountLocker(locker func(context.Context, int64, func() error) error) {
	s.lockAccount = locker
}

// SetSeenNotifier wakes the durable IMAP flag worker for history batches
// and legacy direct-link consumption. It is optional for embedders without that worker.
func (s *Server) SetSeenNotifier(notify func()) {
	s.seenNotify = notify
}

// SetSyncProgressProvider exposes the sync manager's in-memory activity to
// administrator API reads. Progress is intentionally runtime state; durable
// success and failure remain on the account record.
func (s *Server) SetSyncProgressProvider(provider func(int64) (domain.MailboxSyncProgress, bool)) {
	s.syncProgress = provider
}

// SetIdleSync configures the dedicated mail-idle sync scheduler. When unset,
// requests carrying X-Mail-IDLE fall back to the regular sync callback.
func (s *Server) SetIdleSync(syncFn func(int64, time.Time) error) {
	s.idleWakeSync = syncFn
	// Admin requests and alias changes can trigger the same worker, but
	// only the actual IMAP listener can supply a timestamp.
	s.idleSync = nil
	if syncFn != nil {
		s.idleSync = func(id int64) error { return syncFn(id, time.Time{}) }
	}
}

// SetReadinessChecker adds process-level dependencies, such as the public
// IMAPS listener, to /healthz. It must be configured before Router is served.
func (s *Server) SetReadinessChecker(checker func() bool) {
	s.ready = checker
}

func (s *Server) withAccountLock(ctx context.Context, accountID int64, operation func() error) error {
	if s.lockAccount == nil {
		return operation()
	}
	return s.lockAccount(ctx, accountID, operation)
}

// requestMailboxSync coalesces external polling into a bounded background
// sync. API handlers never wait for IMAP work; the cooldown prevents a client
// polling every few seconds from creating a new login for every request.
func (s *Server) requestMailboxSync(accountID int64, now time.Time) {
	if s == nil || s.sync == nil || accountID < 1 {
		return
	}
	if now.IsZero() {
		now = time.Now().UTC()
	}
	const cooldown = 10 * time.Second
	s.mailSyncWakeMu.Lock()
	if s.mailSyncWake == nil {
		s.mailSyncWake = make(map[int64]time.Time)
	}
	if last, ok := s.mailSyncWake[accountID]; ok && !now.Before(last) && now.Sub(last) < cooldown {
		s.mailSyncWakeMu.Unlock()
		return
	}
	s.mailSyncWake[accountID] = now
	s.mailSyncWakeMu.Unlock()
	syncFn := s.sync
	logger := s.logger
	go func() {
		err := syncFn(accountID)
		if err == nil || errors.Is(err, syncer.ErrSyncQueued) || errors.Is(err, syncer.ErrSyncPending) {
			return
		}
		if logger != nil {
			logger.Warn("外部邮件查询触发同步未入队", "account_id", accountID, "error", err)
		}
	}()
}

func (s *Server) recovery() gin.HandlerFunc {
	// Gin's default recovery dumps the request line, which would expose a
	// query-string API key. Keep diagnostics at path/request-ID granularity.
	return gin.CustomRecoveryWithWriter(nil, func(c *gin.Context, _ any) {
		s.logger.Error("HTTP 请求异常", "path", s.redactedRequestPath(c.Request.URL.Path), "request_id", requestID(c))
		c.AbortWithStatus(http.StatusInternalServerError)
	})
}

func New(st *store.Store, cipher *secure.Cipher, cfg config.Config, logger *slog.Logger, syncFn func(int64) error) (*Server, error) {
	if st == nil {
		return nil, fmt.Errorf("数据存储未配置")
	}
	if cipher == nil {
		return nil, fmt.Errorf("凭据加密器未配置")
	}
	if logger == nil {
		logger = slog.Default()
	}
	if strings.TrimSpace(cfg.AdminPath) == "" {
		// Direct unit embedders do not run the process bootstrap. Production
		// startup always replaces this fixture prefix from the keys volume.
		cfg.AdminPath = "/00000000000000000000000000000000/admin"
	}
	adminPath, err := secure.NormalizeAdminPath(cfg.AdminPath)
	if err != nil {
		return nil, fmt.Errorf("配置管理路径: %w", err)
	}
	cfg.AdminPath = adminPath
	oauthTokenConfigured := strings.TrimSpace(cfg.OAuthToken) != ""
	oauthTokenHash := secure.HashToken(cfg.OAuthToken)
	cfg.OAuthToken = ""
	return &Server{
		store:                st,
		cipher:               cipher,
		cfg:                  cfg,
		logger:               logger,
		now:                  time.Now,
		sync:                 syncFn,
		loginLimiter:         newWindowLimiter(8, 10*time.Minute),
		loginRequestLimiter:  newWindowLimiter(60, time.Minute),
		apiLimiter:           newWindowLimiter(120, time.Minute),
		apiIPLimiter:         newWindowLimiter(300, time.Minute),
		externalAPILimiter:   newWindowLimiter(300, time.Minute),
		oauthTokenHash:       oauthTokenHash,
		oauthTokenConfigured: oauthTokenConfigured,
	}, nil
}

func (s *Server) Router() (*gin.Engine, error) {
	gin.SetMode(s.cfg.GinMode)
	router := gin.New()
	if err := router.SetTrustedProxies(s.cfg.TrustedProxies); err != nil {
		return nil, fmt.Errorf("配置受信代理: %w", err)
	}
	router.Use(s.requestContext(), s.securityHeaders(), s.recovery())
	if s.next != nil {
		router.Use(s.eventTiming)
	}

	router.GET("/healthz", s.health)
	router.HEAD("/healthz", s.health)
	router.GET("/livez", liveness)
	router.HEAD("/livez", liveness)
	router.GET("/readyz", s.readinessCheck)
	router.HEAD("/readyz", s.readinessCheck)
	rootRedirect := func(c *gin.Context) { c.Redirect(http.StatusFound, "/docs/") }
	router.GET("/", func(c *gin.Context) {
		if s.next != nil && s.publicNextEnabled() {
			s.publicNextEntry(c)
			return
		}
		rootRedirect(c)
	})
	router.HEAD("/", rootRedirect)
	router.GET("/docs", func(c *gin.Context) { c.Redirect(http.StatusPermanentRedirect, "/docs/") })
	router.HEAD("/docs", func(c *gin.Context) { c.Redirect(http.StatusPermanentRedirect, "/docs/") })
	router.GET("/docs/", s.publicDocs)
	router.HEAD("/docs/", s.publicDocs)

	router.GET("/api/v1/otp", s.otpHistory)
	legacyAPI := router.Group("/api/v1")
	legacyAPI.GET("/mail/latest", s.apiKeyAuth(), s.latestMail)
	recentAuth := s.apiKeyQueryAuth()
	legacyAPI.GET("/mail/recent", recentAuth, s.recentMail)
	legacyAPI.GET("/mail/recent/", recentAuth, s.recentMail)
	externalAuth := s.oauthTokenAuth()
	legacyAPI.POST("/aliases", externalAuth, s.createExternalAlias)
	legacyAPI.POST("/aliases/", externalAuth, s.createExternalAlias)
	router.POST("/oauth2/v2.0/token", s.issueIMAPAccessToken)

	adminAPI := router.Group(s.cfg.AdminPath + "/api/v1")
	s.registerAdminAPIRoutes(adminAPI)
	if s.next != nil {
		s.registerNext(adminAPI.Group("/mail-box"))
		s.registerRelay(adminAPI)
		s.registerEvents(router, adminAPI)
		s.registerPublicNext(router)
		router.GET("/json/:code", s.shortOTP)
	}
	if s.inbox != nil {
		adminAPI.GET("/mail-box/inbox", s.historyInbox)
		icons := sendericon.New()
		adminAPI.GET("/mail-box/sender-icon", func(c *gin.Context) {
			if _, ok := s.authorizeMailbox(c); !ok {
				return
			}
			c.Header("Cross-Origin-Resource-Policy", "same-origin")
			data := icons.Lookup(c.Request.Context(), c.Query("domain"))
			if len(data) == 0 {
				c.Status(http.StatusNotFound)
				return
			}
			c.Header("Cache-Control", "private, max-age=86400")
			c.Writer.Header().Del("Pragma")
			c.Header("Content-Security-Policy", "default-src 'none'; sandbox")
			c.Header("X-Content-Type-Options", "nosniff")
			c.Header("Referrer-Policy", "no-referrer")
			c.Data(http.StatusOK, sendericon.ContentType(data), data)
		})
		if s.viewer != nil {
			s.registerViewer(adminAPI.Group("/mail-box"))
		}
	}
	if adminAPI.BasePath() != legacyAdminAPIBasePath {
		s.registerAdminAPIRoutes(router.Group(legacyAdminAPIBasePath))
	}

	router.NoRoute(s.notFound)
	return router, nil
}

func (s *Server) notFound(c *gin.Context) {
	requestPath := c.Request.URL.Path
	if pathWithin(requestPath, "/api") || pathWithin(requestPath, "/oauth2") ||
		pathWithin(requestPath, s.cfg.AdminPath+"/api") ||
		pathWithin(requestPath, legacyAdminAPIBasePath) {
		c.Header("Cache-Control", "no-store")
		s.writeAPIError(c, http.StatusNotFound, "NOT_FOUND", "接口不存在")
		return
	}
	s.pageNotFound(c)
}

func (s *Server) publicDocs(c *gin.Context) {
	content, err := publicDocsAssets.ReadFile("docs.html")
	if err != nil {
		s.writeAPIError(c, http.StatusInternalServerError, "DOCS_UNAVAILABLE", "文档暂不可用")
		return
	}
	c.Header("Cache-Control", "public, max-age=300")
	c.Header("Content-Type", "text/html; charset=utf-8")
	if c.Request.Method == http.MethodHead {
		c.Status(http.StatusOK)
		return
	}
	c.Data(http.StatusOK, "text/html; charset=utf-8", content)
}

func pathWithin(requestPath, prefix string) bool {
	return requestPath == prefix || strings.HasPrefix(requestPath, prefix+"/")
}

func (s *Server) redactedRequestPath(requestPath string) string {
	for _, scope := range []string{"/html", "/json", publicTokenPrefix} {
		if pathWithin(requestPath, scope) {
			return scope + "/<redacted>"
		}
	}
	if s != nil && s.cfg.AdminPath != "" && pathWithin(requestPath, s.cfg.AdminPath) {
		suffix := strings.TrimPrefix(requestPath, s.cfg.AdminPath)
		for _, scope := range []string{"/api/v1/auth", "/api/v1/mail-box", "/login"} {
			if pathWithin(suffix, scope) {
				return "/<admin-prefix>/admin" + scope + "/<redacted>"
			}
		}
		return "/<admin-prefix>/admin" + suffix
	}
	if pathWithin(requestPath, legacyAdminAPIBasePath) {
		return "/<legacy-admin-api>" + strings.TrimPrefix(requestPath, legacyAdminAPIBasePath)
	}
	return requestPath
}

func (s *Server) pageNotFound(c *gin.Context) {
	if c.Request.Method == http.MethodHead {
		c.AbortWithStatus(http.StatusNotFound)
		return
	}
	c.String(http.StatusNotFound, "页面不存在")
}

func (s *Server) health(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	ctx, cancel := context.WithTimeout(c.Request.Context(), probeTimeout)
	defer cancel()
	if err := s.store.DB().PingContext(ctx); err != nil {
		s.writeAPIError(c, http.StatusServiceUnavailable, "DATABASE_UNAVAILABLE", "数据库不可用")
		return
	}
	if s.ready != nil && !s.ready() {
		s.writeAPIError(c, http.StatusServiceUnavailable, "SERVICE_STARTING", "服务尚未就绪")
		return
	}
	if c.Request.Method == http.MethodHead {
		c.Status(http.StatusOK)
		return
	}
	if s.next != nil {
		s.eventHealth(c)
		return
	}
	c.JSON(http.StatusOK, gin.H{"status": "ok"})
}

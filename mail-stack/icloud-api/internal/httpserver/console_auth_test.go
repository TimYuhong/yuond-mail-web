package httpserver

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"golang.org/x/crypto/bcrypt"

	"icloud-api/internal/config"
	"icloud-api/internal/inbox"
	"icloud-api/internal/secure"
	"icloud-api/internal/store"
	"icloud-api/internal/viewer"
)

// TestConsoleAuthLoopback is an opt-in bridge for tests/console-auth.py.
// Reuse the service's temporary store and production router, without starting
// mail workers. Credentials arrive over stdin, never argv or the test log.
func TestConsoleAuthLoopback(t *testing.T) {
	if os.Getenv("YUOND_CONSOLE_AUTH_TEST") != "1" {
		t.Skip("started only by the isolated console benchmark")
	}
	input := bufio.NewReader(os.Stdin)
	line, err := input.ReadBytes('\n')
	var credentials struct {
		Username, Password string
		OwnerKey           string
		PGPort             int
		PGPassword         string
		Inbox              bool
		ViewerPort         int
		Owner              bool
	}
	if err != nil || json.Unmarshal(line, &credentials) != nil ||
		len(credentials.Username) < 16 || len(credentials.Password) < 32 {
		t.Fatal("temporary account not configured")
	}
	var app *Server
	var checks, pages atomic.Int64
	if credentials.PGPort == 0 && credentials.PGPassword == "" {
		if credentials.Inbox {
			t.Fatal("inbox comparison requires PostgreSQL")
		}
		app = newAdminAPITestEnv(t).server
	} else {
		if credentials.PGPort < 1024 || credentials.PGPort > 65535 || len(credentials.PGPassword) < 32 {
			t.Fatal("invalid temporary database configuration")
		}
		// Never accept a DSN or host. console-pg.py provisions a fresh database.
		dsn := url.URL{
			Scheme: "postgres", Host: fmt.Sprintf("127.0.0.1:%d", credentials.PGPort),
			User: url.UserPassword("synthetic", credentials.PGPassword),
			Path: "/yuond_console_test", RawQuery: "sslmode=disable&connect_timeout=3",
		}
		db, err := store.Open(dsn.String())
		if err != nil {
			t.Fatal("temporary database migration failed")
		}
		t.Cleanup(func() { _ = db.Close() })
		key := make([]byte, 32)
		rand.Read(key)
		if credentials.Owner {
			if len(credentials.OwnerKey) != 32 {
				t.Fatal("missing isolated viewer key")
			}
			copy(key, credentials.OwnerKey)
		}
		cipher, err := secure.NewCipher(key)
		if err != nil {
			t.Fatal("temporary cipher setup failed")
		}
		app, err = New(db, cipher, config.Config{
			GinMode: gin.TestMode, SessionTTL: time.Hour, PollInterval: time.Minute,
		}, slog.New(slog.NewTextHandler(io.Discard, nil)), nil)
		if err != nil {
			t.Fatal("temporary router setup failed")
		}
		app.cfg.AdminPath = "/admin"
		if credentials.Inbox {
			var owner *inbox.Owner
			if credentials.Owner {
				owner, err = inbox.OpenOwner(filepath.Join(os.TempDir(), "reads.db"))
				if err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { _ = owner.Close() })
			}
			reader, err := inbox.Open(db.DB(), filepath.Join(os.TempDir(), "reads.db"))
			if err != nil {
				t.Fatal("open temporary inbox state")
			}
			t.Cleanup(func() { _ = reader.Close() })
			app.SetInboxReader(reader)
			if port := credentials.ViewerPort; owner != nil {
				root := filepath.Join(os.TempDir(), "archive")
				if err := db.ConfigureMailArchive(root, 1<<30); err != nil {
					t.Fatal(err)
				}
				messages := viewer.New(db.DB(), reader.StateDB(), root)
				t.Cleanup(func() { _ = messages.Close() })
				if err := app.SetNext(messages, owner.DB); err != nil {
					t.Fatal(err)
				}
			} else if port != 0 {
				if port < 1024 || port > 65535 {
					t.Fatal("expected temporary local writer")
				}
				messages := viewer.New(db.DB(), reader.StateDB(), filepath.Join(os.TempDir(), "archive"))
				t.Cleanup(func() { _ = messages.Close() })
				if err := app.SetViewer(messages, fmt.Sprintf("http://127.0.0.1:%d", port)); err != nil {
					t.Fatal(err)
				}
			}
			app.inbox.afterAuth = func() { checks.Add(1) }
			app.inbox.onRead = func() { pages.Add(1) }
		}
	}
	hash, err := bcrypt.GenerateFromPassword([]byte(credentials.Password), 12)
	if err != nil {
		t.Fatal("temporary account setup failed")
	}
	if _, err := app.store.CreateAdmin(context.Background(), credentials.Username, string(hash)); err != nil {
		t.Fatal("temporary account setup failed")
	}
	router, err := app.Router()
	if err != nil {
		t.Fatal("build admin router")
	}

	// Expose only the auth handlers and, when requested, the inbox GET.
	auth := http.NewServeMux()
	if credentials.Owner {
		auth.Handle("/", router)
		if eventEnabled("ICLOUD_API_EVENTS_ENABLED") {
			// The fixture installs the real trigger after importing historical mail.
			fmt.Println("pre-events")
			if line, err := input.ReadString('\n'); err != nil || line != "ready\n" {
				t.Fatal("missing event fixtures")
			}
		}
		stop, e := app.StartEvents(context.Background())
		if e != nil {
			t.Fatal(e)
		}
		t.Cleanup(stop)
	}
	if credentials.Inbox {
		auth.Handle("/admin/api/v1/mail-box/inbox", router)
		if credentials.ViewerPort != 0 {
			for _, endpoint := range []string{"messages", "messages/{id}", "messages/{id}/html", "unread", "arrival-trend", "recent-arrivals"} {
				auth.Handle("GET /admin/api/v1/mail-box/"+endpoint, router)
			}
		}
	}
	for _, path := range []string{"csrf", "login", "session", "logout"} {
		auth.Handle("/admin/api/v1/auth/"+path, router)
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal("bind ephemeral loopback port")
	}
	server := &http.Server{Handler: auth, ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 30 * time.Second}
	done := make(chan error, 1)
	go func() { done <- server.Serve(listener) }()
	fmt.Println(listener.Addr().(*net.TCPAddr).Port)
	// The parent keeps stdin open for the lifetime of the benchmark.
	scanner := bufio.NewScanner(input)
	for scanner.Scan() {
		if credentials.Inbox && scanner.Text() == "counts" {
			fmt.Println(checks.Load(), pages.Load())
		}
	}
	if scanner.Err() != nil {
		t.Fatal("read console benchmark pipe")
	}
	if err := server.Close(); err != nil {
		t.Fatal("close auth server")
	}
	if err := <-done; err != http.ErrServerClosed {
		t.Fatal("auth server exited early")
	}
}

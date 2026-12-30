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
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"golang.org/x/crypto/bcrypt"

	"icloud-api/internal/config"
	"icloud-api/internal/secure"
	"icloud-api/internal/store"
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
		PGPort             int
		PGPassword         string
	}
	if err != nil || json.Unmarshal(line, &credentials) != nil ||
		len(credentials.Username) < 16 || len(credentials.Password) < 32 {
		t.Fatal("temporary account not configured")
	}
	var app *Server
	if credentials.PGPort == 0 && credentials.PGPassword == "" {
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

	// Only expose the four auth handlers, even on this ephemeral loopback port.
	auth := http.NewServeMux()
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
	_, _ = io.Copy(io.Discard, input)
	if err := server.Close(); err != nil {
		t.Fatal("close auth server")
	}
	if err := <-done; err != http.ErrServerClosed {
		t.Fatal("auth server exited early")
	}
}

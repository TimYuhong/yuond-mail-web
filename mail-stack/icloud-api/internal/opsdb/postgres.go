// Package opsdb shares the read-only PostgreSQL setup used by maintenance commands.
package opsdb

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"icloud-api/internal/store"
)

// DatabaseURL reads the normal connection string. Docker exec does not inherit variables exported by PID 1. Read the same
// mounted bootstrap file as icloud-api-entrypoint.sh, without migrations.
func DatabaseURL() (string, error) {
	if dsn := strings.TrimSpace(os.Getenv("ICLOUD_API_DATABASE_URL")); dsn != "" {
		return dsn, store.ValidatePostgresURL(dsn)
	}
	dir := os.Getenv("ICLOUD_API_DATABASE_CONFIG_DIR")
	if dir == "" {
		dir = "/run/icloud-api-database"
	}
	data, err := os.ReadFile(filepath.Join(dir, "credentials"))
	if err != nil {
		return "", errors.New("cannot read database credentials")
	}
	parts := strings.Split(string(data), "\n")
	name := regexp.MustCompile("^[a-z][a-z0-9_]+$")
	if len(parts) != 5 || parts[4] != "" || !name.MatchString(parts[0]) || !name.MatchString(parts[1]) ||
		!regexp.MustCompile("^[a-f0-9]{64}$").MatchString(parts[2]) ||
		!regexp.MustCompile("^[a-f0-9]{32}$").MatchString(parts[3]) {
		return "", errors.New("invalid database credentials")
	}
	return "postgres://" + parts[0] + ":" + parts[2] + "@/" + parts[1] + "?host=/var/run/postgresql&sslmode=disable", nil
}

// Connect opens a read-only maintenance connection without calling store.Open or applying migrations.
func Connect(ctx context.Context) (*pgx.Conn, error) {
	dsn, err := DatabaseURL()
	if err != nil {
		return nil, err
	}
	config, err := pgx.ParseConfig(dsn)
	if err != nil {
		return nil, errors.New("invalid database URL")
	}
	config.ConnectTimeout = 10 * time.Second
	config.RuntimeParams["default_transaction_read_only"] = "on"
	config.RuntimeParams["statement_timeout"] = "15000"
	conn, err := pgx.ConnectConfig(ctx, config)
	if err != nil {
		return nil, errors.New("database unavailable")
	}
	return conn, nil
}

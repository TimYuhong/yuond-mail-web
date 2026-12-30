package main

import (
	"compress/gzip"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
)

// Keep credentials inside PostgreSQL's own container, with its existing
// maintenance lock. Arguments to the shell are constant.
const dumpScript = `
exec 8>"${ICLOUD_API_INSTALLATION_STATE_DIR:-/run/icloud-api-installation}/restore.lock"
flock -n 8
{
 IFS= read -r user
 IFS= read -r db
 IFS= read -r PGPASSWORD
 IFS= read -r installation_id
} < "${ICLOUD_API_DATABASE_CONFIG_DIR:-/run/icloud-api-database}/credentials"
case "$user" in ''|*[!a-z0-9_]*) exit 1;; esac
case "$db" in ''|*[!a-z0-9_]*) exit 1;; esac
test "${#PGPASSWORD}" = 64 && test "${#installation_id}" = 32 || exit 1
case "$PGPASSWORD$installation_id" in *[!a-f0-9]*) exit 1;; esac
export PGPASSWORD
exec pg_dump --no-password -h /var/run/postgresql -U "$user" -d "$db" --no-owner --no-privileges
`

func localPostgres() error {
	h := os.Getenv("PGHOST")
	if (h != "127.0.0.1" && h != "::1" && !filepath.IsAbs(h)) || strings.Contains(h, ",") || os.Getenv("PGHOSTADDR") != "" || os.Getenv("PGSERVICE") != "" {
		return errors.New("set PGHOST to an explicit local socket directory or loopback, without PGHOSTADDR/PGSERVICE")
	}
	return nil
}
func (o options) dump(ctx context.Context, path string) error {
	var cmd *exec.Cmd
	if o.local {
		if e := localPostgres(); e != nil {
			return e
		}
		db := os.Getenv("PGDATABASE")
		if !regexp.MustCompile("^[a-zA-Z0-9_]+$").MatchString(db) {
			return errors.New("expected explicit PGDATABASE")
		}
		cmd = exec.CommandContext(ctx, "pg_dump", "--no-password", "--no-owner", "--no-privileges", "-d", db)
	} else {
		if !regexp.MustCompile("^[a-zA-Z0-9][a-zA-Z0-9_.-]*$").MatchString(o.container) {
			return errors.New("invalid PostgreSQL container")
		}
		cmd = exec.CommandContext(ctx, "docker", "exec", o.container, "sh", "-eu", "-c", dumpScript)
	}
	file, e := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if e != nil {
		return e
	}
	gz, e := gzip.NewWriterLevel(file, gzip.BestCompression)
	if e != nil {
		file.Close()
		return e
	}
	cmd.Stdout = gz
	// os/exec drains stdout while discarding stderr, which may contain SQL data.
	if e = errors.Join(cmd.Run(), gz.Close(), file.Sync(), file.Close()); e != nil {
		return fmt.Errorf("pg_dump: %w", e)
	}
	return checkDump(path)
}

func checkDump(path string) error {
	f, e := os.Open(path)
	if e != nil {
		return e
	}
	defer f.Close()
	r, e := gzip.NewReader(f)
	if e != nil {
		return e
	}
	defer r.Close()
	n, e := io.Copy(io.Discard, r)
	if e != nil {
		return e
	}
	if n == 0 {
		return errors.New("empty PostgreSQL dump")
	}
	return nil
}

func (o options) restorePG(ctx context.Context, path string) error {
	if e := localPostgres(); e != nil {
		return e
	}
	if !restoreDB.MatchString(o.database) {
		return errors.New("invalid recovery database")
	}
	f, e := os.Open(path)
	if e != nil {
		return e
	}
	defer f.Close()
	gz, e := gzip.NewReader(f)
	if e != nil {
		return e
	}
	defer gz.Close()
	// CREATE DATABASE is the exclusive reservation. No DROP or --clean, even
	// after a partial failure. An existing database is never an eligible target.
	if e := exec.CommandContext(ctx, "createdb", "--no-password", "--maintenance-db=postgres", "-T", "template0", o.database).Run(); e != nil {
		return fmt.Errorf("new recovery database required: %w", e)
	}
	cmd := exec.CommandContext(ctx, "psql", "-X", "--no-password", "-v", "ON_ERROR_STOP=1", "--single-transaction", "-d", o.database, "-f", "-")
	cmd.Stdin = gz
	if e = cmd.Run(); e != nil {
		return fmt.Errorf("SQL restore failed, isolate the new database %s: %w", o.database, e)
	}
	return nil
}

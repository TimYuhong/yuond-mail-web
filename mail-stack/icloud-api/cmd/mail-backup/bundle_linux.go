package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"unicode/utf8"

	"icloud-api/internal/inbox"
	"icloud-api/internal/secure"
	"modernc.org/sqlite"
)

const (
	stateName    = "mail-viewer-reads.db"
	sqlName      = "postgres.sql.gz"
	manifestName = "manifest.json"
)

func privateDir(dir string) error {
	s, e := os.Lstat(dir)
	if e != nil {
		return e
	}
	if !s.IsDir() || s.Mode().Perm() != 0700 {
		return errors.New("use a dedicated private directory with mode 0700")
	}
	return nil
}

func disjoint(target string, inputs ...string) error {
	paths := append([]string{target}, inputs...)
	for i, p := range paths {
		for _, q := range paths[:i] {
			if p == q || strings.HasPrefix(p, q+"/") || strings.HasPrefix(q, p+"/") {
				return errors.New("all source and destination paths must be separate")
			}
		}
		if p == "/" || !filepath.IsAbs(p) || filepath.Clean(p) != p {
			return errors.New("use clean absolute paths")
		}
		for cur := p; cur != "/"; cur = filepath.Dir(cur) {
			st, e := os.Lstat(cur)
			if errors.Is(e, os.ErrNotExist) {
				continue
			}
			if e != nil || st.Mode()&os.ModeSymlink != 0 {
				return errors.New("inaccessible input or symlink in path")
			}
		}
	}
	return nil
}

func regular(info fs.FileInfo) bool {
	return info.Mode().IsRegular() && info.Sys().(*syscall.Stat_t).Nlink == 1
}

func copyTree(ctx context.Context, src, dst string) error {
	root, e := os.OpenRoot(src)
	if e != nil {
		return e
	}
	defer root.Close()
	return fs.WalkDir(root.FS(), ".", func(path string, d fs.DirEntry, e error) error {
		if e != nil {
			return e
		}
		if e = ctx.Err(); e != nil {
			return e
		}
		if !utf8.ValidString(path) {
			return errors.New("filename is not UTF-8")
		}
		target := filepath.Join(dst, path)
		if d.IsDir() {
			return os.MkdirAll(target, 0700)
		}
		st, e := d.Info()
		if e != nil {
			return e
		}
		if !regular(st) {
			return errors.New("links and special files are not allowed in recovery sets")
		}
		input, e := root.Open(path)
		if e != nil {
			return e
		}
		defer input.Close()
		actual, e := input.Stat()
		if e != nil || !os.SameFile(st, actual) {
			return errors.New("source file changed")
		}
		file, e := os.OpenFile(target, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if e != nil {
			return e
		}
		size, e := io.Copy(file, input)
		if e = errors.Join(e, file.Sync(), file.Close()); e != nil {
			return e
		}
		after, e := input.Stat()
		if e != nil || size != st.Size() || !after.ModTime().Equal(st.ModTime()) {
			return errors.New("source file changed during backup")
		}
		return nil
	})
}

func uri(path, opts string) string {
	return (&url.URL{Scheme: "file", Path: path, RawQuery: opts}).String()
}

// Caller has excluded writers and verified a quiescent volume. Follow the
// committed WAL when present. On clean shutdown, mode=ro alone would recreate
// sidecars as the backup user, potentially locking out the app on restart.
func snapshot(ctx context.Context, src, dest string) error {
	st, e := os.Lstat(src)
	if e != nil || !regular(st) || st.Size() == 0 {
		return errors.New("expected existing SQLite state")
	}
	opts := "mode=ro&_pragma=busy_timeout(5000)"
	wal, we := os.Lstat(src + "-wal")
	shm, se := os.Lstat(src + "-shm")
	if os.IsNotExist(we) && os.IsNotExist(se) {
		opts += "&immutable=1"
	} else if we != nil || se != nil || !regular(wal) || !regular(shm) {
		return errors.New("expected matching SQLite WAL and SHM, or a clean checkpoint")
	}
	if _, e = os.Lstat(src + "-journal"); !os.IsNotExist(e) {
		return errors.New("check SQLite rollback journal before backup")
	}
	db, e := sql.Open("sqlite", uri(src, opts))
	if e != nil {
		return e
	}
	defer db.Close()
	conn, e := db.Conn(ctx)
	if e != nil {
		return e
	}
	defer conn.Close()
	e = conn.Raw(func(driver any) error {
		b, e := driver.(interface {
			NewBackup(string) (*sqlite.Backup, error)
		}).NewBackup(uri(dest, "mode=rwc"))
		if e != nil {
			return e
		}
		for more := true; more && e == nil; {
			if e = ctx.Err(); e != nil {
				break
			}
			more, e = b.Step(256)
		}
		return errors.Join(e, b.Finish())
	})
	if e != nil {
		return e
	}
	// Use the same validation as the service (WAL, schema and write transaction)
	// exclusively on the fresh private copy before sealing.
	owner, e := inbox.OpenOwner(dest)
	if e != nil {
		return e
	}
	if e = owner.Close(); e != nil {
		return e
	}
	if e = os.Remove(dest + ".writer.lock"); e != nil {
		return e
	}
	if e = os.Chmod(dest, 0600); e != nil {
		return e
	}
	f, e := os.Open(dest)
	if e != nil {
		return e
	}
	defer f.Close()
	return f.Sync()
}

func validateState(ctx context.Context, path string) error {
	// A completed standalone snapshot needs no journal or external WAL.
	db, e := sql.Open("sqlite", uri(path, "mode=ro&immutable=1"))
	if e != nil {
		return e
	}
	defer db.Close()
	var result string
	if e = db.QueryRowContext(ctx, "PRAGMA integrity_check").Scan(&result); e != nil || result != "ok" {
		return errors.New("SQLite integrity check failed")
	}
	if e = db.QueryRowContext(ctx, "SELECT v FROM meta WHERE k='seeded'").Scan(&result); e != nil || result != "1" {
		return errors.New("unseeded viewer state")
	}
	for _, t := range []string{"read_messages", "vault_aliases", "short_links", "staged_maddy_relays"} {
		if _, e = db.ExecContext(ctx, "SELECT * FROM "+t+" LIMIT 0"); e != nil {
			return fmt.Errorf("missing viewer table %s", t)
		}
	}
	return nil
}

func checkKeys(dir string) error {
	allowed := []string{"master.key", "admin-password", "admin-password.pending", "admin-password.source", "oauth-token", "oauth-token.source", "admin-path", "public-imap-cert.pem", "public-imap-key.pem"}
	files, e := os.ReadDir(dir)
	if e != nil {
		return e
	}
	seen := map[string]bool{}
	for _, f := range files {
		st, err := f.Info()
		if err != nil || !regular(st) || st.Size() < 1 || st.Size() > 1<<20 || !slices.Contains(allowed, f.Name()) {
			return errors.New("unrecognized keys entry")
		}
		seen[f.Name()] = true
	}
	if !seen["master.key"] || !seen["admin-path"] || os.Getenv("ICLOUD_API_MASTER_KEY") != "" {
		return errors.New("requires self-contained master.key + admin-path and no master key environment override")
	}
	if (!seen["admin-password"] && !seen["admin-password.pending"] && !seen["admin-password.source"]) || (seen["admin-password"] && seen["admin-password.source"]) || !seen["oauth-token"] || seen["oauth-token.source"] {
		return errors.New("missing or conflicting administrator or OAuth material")
	}
	if seen["admin-password.source"] {
		marker, e := os.ReadFile(filepath.Join(dir, "admin-password.source"))
		if e != nil || string(marker) != "legacy\n" {
			return errors.New("administrator material supplied externally")
		}
	}
	for name, n := range map[string]int{"admin-password": 48, "admin-password.pending": 48, "oauth-token": 64} {
		if !seen[name] {
			continue
		}
		value, e := os.ReadFile(filepath.Join(dir, name))
		if e != nil || len(value) != n+1 || value[n] != '\n' || strings.Trim(string(value[:n]), "0123456789abcdef") != "" {
			return errors.New("invalid administrator or OAuth material")
		}
	}
	if _, e := secure.ExistingMasterKey(filepath.Join(dir, "master.key")); e != nil {
		return errors.New("invalid master key")
	}
	raw, e := os.ReadFile(filepath.Join(dir, "admin-path"))
	if e != nil {
		return e
	}
	if _, e = secure.NormalizeAdminPath(string(raw)); e != nil {
		return errors.New("invalid admin path")
	}
	if seen["public-imap-cert.pem"] || seen["public-imap-key.pem"] {
		if _, e = tls.LoadX509KeyPair(filepath.Join(dir, "public-imap-cert.pem"), filepath.Join(dir, "public-imap-key.pem")); e != nil {
			return errors.New("invalid IMAPS certificate/key pair")
		}
	}
	return nil
}

type fileRecord struct {
	Path   string
	Bytes  int64
	SHA256 string
}

func inventory(ctx context.Context, dir string, flush bool) ([]byte, error) {
	var files []fileRecord
	var dirs []string
	e := filepath.WalkDir(dir, func(path string, d fs.DirEntry, e error) error {
		if e != nil {
			return e
		}
		if e = ctx.Err(); e != nil {
			return e
		}
		rel, e := filepath.Rel(dir, path)
		if e != nil {
			return e
		}
		if d.IsDir() {
			if rel != "." && rel != "archive" && rel != "keys" && !strings.HasPrefix(rel, "archive/") {
				return errors.New("unexpected directory")
			}
			if e = privateDir(path); e != nil {
				return e
			}
			dirs = append(dirs, path)
			return nil
		}
		st, e := d.Info()
		if e != nil {
			return e
		}
		if !regular(st) || st.Mode().Perm() != 0600 || !utf8.ValidString(rel) {
			return errors.New("unexpected file, link or permissions")
		}
		if rel == manifestName {
			return nil
		}
		if rel != sqlName && rel != stateName && !strings.HasPrefix(rel, "archive/") && !strings.HasPrefix(rel, "keys/") {
			return errors.New("unexpected recovery file")
		}
		f, e := os.Open(path)
		if e != nil {
			return e
		}
		defer f.Close()
		h := sha256.New()
		size, e := io.Copy(h, f)
		if e != nil {
			return e
		}
		files = append(files, fileRecord{rel, size, hex.EncodeToString(h.Sum(nil))})
		return nil
	})
	if e != nil {
		return nil, e
	}
	if e = privateDir(filepath.Join(dir, "archive")); e != nil {
		return nil, e
	}
	if flush {
		for i := len(dirs) - 1; i >= 0; i-- {
			if e = syncDir(dirs[i]); e != nil {
				return nil, e
			}
		}
	}
	return json.Marshal(struct {
		Version int
		Files   []fileRecord
	}{1, files})
}

func digest(raw []byte) string { return fmt.Sprintf("%x", sha256.Sum256(raw)) }

func validateContents(ctx context.Context, dir string) error {
	if e := checkKeys(filepath.Join(dir, "keys")); e != nil {
		return e
	}
	return validateState(ctx, filepath.Join(dir, stateName))
}

func seal(ctx context.Context, dir string) (string, error) {
	raw, e := inventory(ctx, dir, true)
	if e != nil {
		return "", e
	}
	f, e := os.OpenFile(filepath.Join(dir, manifestName), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if e != nil {
		return "", e
	}
	_, e = f.Write(raw)
	if e = errors.Join(e, f.Sync(), f.Close(), syncDir(dir)); e != nil {
		return "", e
	}
	return digest(raw), nil
}

func verify(ctx context.Context, dir, expected string, flush bool) (string, error) {
	if e := privateDir(dir); e != nil {
		return "", e
	}
	raw, e := inventory(ctx, dir, flush)
	if e != nil {
		return "", e
	}
	file := filepath.Join(dir, manifestName)
	st, e := os.Lstat(file)
	if e != nil || !regular(st) || st.Size() != int64(len(raw)) {
		return "", errors.New("missing or invalid manifest")
	}
	manifest, e := os.ReadFile(file)
	if e != nil {
		return "", e
	}
	sum := digest(raw)
	if !bytes.Equal(raw, manifest) || (expected != "" && expected != sum) {
		return "", errors.New("recovery checksum mismatch")
	}
	if e = validateContents(ctx, dir); e != nil {
		return "", e
	}
	if e = checkDump(filepath.Join(dir, sqlName)); e != nil {
		return "", e
	}
	return sum, nil
}

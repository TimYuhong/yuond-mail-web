// mail-backup writes a compatible PostgreSQL dump or a coordinated recovery set.
// Only the local PostgreSQL client mode can restore, and only into a new database.
package main

import (
	"icloud-api/internal/opsfs"

	"context"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

type options struct {
	out, container, state, keys, archive      string
	verify, restore, target, database, digest string
	days                                      int
	local                                     bool
}

func main() {
	syscall.Umask(0077)
	var o options
	flag.StringVar(&o.out, "out", "/opt/backups/postgres", "dedicated private backup directory")
	flag.IntVar(&o.days, "retain-days", 7, "expire only dated standalone SQL dumps after this many days")
	flag.StringVar(&o.container, "container", "icloud-api-postgres-1", "PostgreSQL container for backup")
	flag.BoolVar(&o.local, "pg-local", false, "use local PostgreSQL client tools instead of docker exec")
	flag.StringVar(&o.state, "state", "", "stopped writer's SQLite file (requires -archive and -keys)")
	flag.StringVar(&o.archive, "archive", "", "quiescent MIME archive root")
	flag.StringVar(&o.keys, "keys", "", "matching self-contained keys directory")
	flag.StringVar(&o.verify, "verify", "", "check an existing recovery set")
	flag.StringVar(&o.restore, "restore", "", "restore a trusted recovery set to new isolated targets")
	flag.StringVar(&o.target, "target", "", "new recovery directory")
	flag.StringVar(&o.database, "restore-db", "", "new local database named yuond_restore_<suffix>")
	flag.StringVar(&o.digest, "digest", "", "trusted manifest SHA-256 from the creation receipt")
	flag.Parse()
	if flag.NArg() != 0 {
		flag.Usage()
		os.Exit(2)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	result, err := o.run(ctx)
	stop()
	if err != nil {
		fmt.Fprintln(os.Stderr, "mail-backup:", err)
		os.Exit(1)
	}
	fmt.Println(time.Now().UTC().Format(time.RFC3339), result)
}

func (o options) run(ctx context.Context) (string, error) {
	full := o.state != "" || o.keys != "" || o.archive != ""
	switch {
	case o.restore != "":
		if o.verify != "" || full || o.target == "" || !o.local || !restoreDB.MatchString(o.database) || !digestPattern.MatchString(o.digest) {
			return "", errors.New("restore requires -pg-local, -target, -digest and a new -restore-db")
		}
		return o.recover(ctx)
	case o.target != "" || o.database != "":
		return "", errors.New("missing -restore")
	case o.verify != "":
		if full {
			return "", errors.New("verification must run separately")
		}
		digest, err := verify(ctx, o.verify, o.digest, false)
		return "verified manifest-sha256=" + digest, err
	case o.digest != "":
		return "", errors.New("missing -verify or -restore")
	case full && (o.state == "" || o.keys == "" || o.archive == ""):
		return "", errors.New("incomplete recovery set inputs")
	}
	if o.days < 1 || o.days > 36500 {
		return "", errors.New("invalid retention")
	}
	return o.backup(ctx, full)
}

var (
	restoreDB     = regexp.MustCompile("^yuond_restore_[a-z0-9_]{1,45}$")
	digestPattern = regexp.MustCompile("^[a-f0-9]{64}$")
	dated         = regexp.MustCompile("^icloud-api-[0-9]{8}-[0-9]{6}[.]sql[.]gz$")
)

func lock(path string) (*os.File, error) {
	return tryLock(os.OpenFile(path, os.O_CREATE|os.O_RDWR|syscall.O_NOFOLLOW, 0600))
}

func tryLock(f *os.File, e error) (*os.File, error) {
	if e != nil {
		return nil, e
	}
	if e = syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); e != nil {
		f.Close()
		return nil, errors.New("another writer or maintenance operation holds the lock")
	}
	return f, nil
}

// Pre-V7 installations lack this persistent lease file. A root-run job must
// leave a newly created lease accessible to the original database owner.
func viewerLock(state string) (*os.File, error) {
	st, e := os.Lstat(state)
	if e != nil || !regular(st) {
		return nil, errors.New("expected existing viewer database")
	}
	path := state + ".writer.lock"
	f, e := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_RDWR|syscall.O_NOFOLLOW, 0600)
	if os.IsExist(e) {
		return tryLock(os.OpenFile(path, os.O_RDWR|syscall.O_NOFOLLOW, 0))
	}
	if e != nil {
		return nil, e
	}
	if os.Geteuid() == 0 {
		owner := st.Sys().(*syscall.Stat_t)
		if e = f.Chown(int(owner.Uid), int(owner.Gid)); e != nil {
			f.Close()
			return nil, e
		}
	}
	return tryLock(f, nil)
}

func publish(from, to string) error {
	if err := unix.Renameat2(unix.AT_FDCWD, from, unix.AT_FDCWD, to, unix.RENAME_NOREPLACE); err != nil {
		return err
	}
	return syncDir(filepath.Dir(to))
}

func syncDir(path string) error {
	f, e := os.Open(path)
	if e != nil {
		return e
	}
	defer f.Close()
	return f.Sync()
}

func (o options) backup(ctx context.Context, full bool) (string, error) {
	var inputs []string
	if full {
		inputs = []string{o.archive, o.keys, o.state}
	}
	if e := opsfs.Disjoint(o.out, inputs...); e != nil {
		return "", e
	}
	if err := os.MkdirAll(o.out, 0700); err != nil {
		return "", err
	}
	if err := opsfs.PrivateDir(o.out); err != nil {
		return "", err
	}
	lease, e := lock(filepath.Join(o.out, ".backup.lock"))
	if e != nil {
		return "", e
	}
	defer lease.Close()
	temp, e := os.MkdirTemp(o.out, ".backup-")
	if e != nil {
		return "", e
	}
	defer os.RemoveAll(temp)
	ts := "icloud-api-" + time.Now().UTC().Format("20060102-150405")
	if full {
		holder, e := viewerLock(o.state)
		if e != nil {
			return "", e
		}
		defer holder.Close()
		keys, e := tryLock(os.Open(o.keys))
		if e != nil {
			return "", e
		}
		defer keys.Close()
		if e = snapshot(ctx, o.state, filepath.Join(temp, stateName)); e != nil {
			return "", e
		}
		if e = copyTree(ctx, o.keys, filepath.Join(temp, "keys")); e != nil {
			return "", e
		}
		if e = validateContents(ctx, temp); e != nil {
			return "", e
		}
		if e = copyTree(ctx, o.archive, filepath.Join(temp, "archive")); e != nil {
			return "", e
		}
	}
	sqlFile := filepath.Join(temp, sqlName)
	if e = o.dump(ctx, sqlFile); e != nil {
		return "", e
	}
	if full {
		digest, e := seal(ctx, temp)
		if e != nil {
			return "", e
		}
		dest := filepath.Join(o.out, ts+".set")
		if e = publish(temp, dest); e != nil {
			return "", e
		}
		return "backup ok: " + dest + " manifest-sha256=" + digest, nil
	}
	dest := filepath.Join(o.out, ts+".sql.gz")
	info, e := os.Stat(sqlFile)
	if e != nil {
		return "", e
	}
	if e = publish(sqlFile, dest); e != nil {
		return "", e
	}
	if e = expire(o.out, time.Now().AddDate(0, 0, -o.days)); e != nil {
		return "", fmt.Errorf("backup committed, retention failed: %w", e)
	}
	return fmt.Sprintf("backup ok: %s (%d bytes)", dest, info.Size()), nil
}

func expire(dir string, before time.Time) error {
	files, e := os.ReadDir(dir)
	if e != nil {
		return e
	}
	for _, f := range files {
		if !dated.MatchString(f.Name()) {
			continue
		}
		st, e := f.Info()
		if e != nil {
			return e
		}
		if st.Mode().IsRegular() && st.ModTime().Before(before) {
			if e := os.Remove(filepath.Join(dir, f.Name())); e != nil {
				return e
			}
		}
	}
	return nil
}

func (o options) recover(ctx context.Context) (string, error) {
	if !filepath.IsAbs(o.target) {
		return "", errors.New("absolute target required")
	}
	if _, e := os.Lstat(o.target); !errors.Is(e, os.ErrNotExist) {
		return "", errors.New("target must not exist")
	}
	if e := opsfs.Disjoint(o.target, o.restore); e != nil {
		return "", e
	}
	if e := opsfs.PrivateDir(o.restore); e != nil {
		return "", e
	}
	tmp, e := os.MkdirTemp(filepath.Dir(o.target), ".restore-")
	if e != nil {
		return "", e
	}
	defer os.RemoveAll(tmp)
	// Verify the exact private copy that will be consumed, never reopen the
	// caller's potentially changed source to execute SQL after validation.
	if e = copyTree(ctx, o.restore, tmp); e != nil {
		return "", e
	}
	if _, e = verify(ctx, tmp, o.digest, true); e != nil {
		return "", e
	}
	if e = o.restorePG(ctx, filepath.Join(tmp, sqlName)); e != nil {
		return "", e
	}
	if e = publish(tmp, o.target); e != nil {
		return "", fmt.Errorf("new database restored, directory publication failed: %w", e)
	}
	return "restored " + o.database + " and " + o.target, nil
}

// Package opsfs checks backup path boundaries before any service is stopped.
package opsfs

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
)

// PrivateDir requires an existing private directory.
func PrivateDir(dir string) error {
	s, e := os.Lstat(dir)
	if e != nil {
		return e
	}
	if !s.IsDir() || s.Mode().Perm() != 0700 {
		return errors.New("use a dedicated private directory with mode 0700")
	}
	return nil
}

// Disjoint rejects symlinks, unclean paths and overlapping inputs or destinations.
func Disjoint(target string, inputs ...string) error {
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

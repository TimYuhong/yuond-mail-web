package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"errors"
	"os"
	"path/filepath"
	"time"
)

// The source may be a Certbot symlink. The target must be a regular file in
// Maddy's existing TLS directory. No certificate material is emitted in errors.
type tlsFile struct {
	path      string
	mode      os.FileMode
	info      os.FileInfo
	old, next []byte
}

func (h *host) syncCert(ctx context.Context, src string) error {
	lock, err := acquire(ctx, h.lock)
	if err != nil {
		return err
	}
	defer lock.Close()
	dir := filepath.Join(filepath.Dir(h.conf), "tls")
	if st, err := os.Lstat(dir); err != nil || !st.IsDir() {
		return errors.New("expected Maddy TLS directory")
	}
	marker := filepath.Join(dir, ".yuond-reload-pending")
	// A crash after publishing either file or during restart must not turn the
	// next invocation into a false no-op. Always repeat a pending reload.
	pending, err := os.Lstat(marker)
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	if pending != nil && !pending.Mode().IsRegular() {
		return errors.New("invalid reload marker")
	}
	changed := pending != nil
	pair := []tlsFile{{path: filepath.Join(dir, "privkey.pem"), mode: 0600}, {path: filepath.Join(dir, "fullchain.pem"), mode: 0644}}
	for i := range pair {
		f := &pair[i]
		f.next, err = os.ReadFile(filepath.Join(src, filepath.Base(f.path)))
		if i == 0 && os.IsNotExist(err) && pending == nil {
			return nil
		}
		if err != nil {
			return err
		}
		f.info, err = os.Lstat(f.path)
		if err != nil && !os.IsNotExist(err) {
			return err
		}
		if f.info != nil {
			if !f.info.Mode().IsRegular() {
				return errors.New("unexpected TLS target")
			}
			if f.old, err = os.ReadFile(f.path); err != nil {
				return err
			}
		}
		changed = changed || f.info == nil || f.info.Mode().Perm() != f.mode || !bytes.Equal(f.next, f.old)
	}
	cert, err := tls.X509KeyPair(pair[1].next, pair[0].next)
	now := time.Now()
	if err != nil || cert.Leaf == nil || cert.Leaf.VerifyHostname(h.cfg.SNI) != nil || now.Before(cert.Leaf.NotBefore) || now.After(cert.Leaf.NotAfter) {
		return errors.New("invalid certificate pair, hostname or validity")
	}
	if !changed {
		return nil
	}
	if err = publish(marker, nil, 0600, []byte("reload\n"), nil); err != nil {
		return err
	}
	reload := func() error {
		for _, file := range pair {
			if e := publish(file.path, file.info, file.mode, file.next, nil); e != nil {
				return e
			}
		}
		return h.restart(ctx)
	}
	if err = reload(); err != nil {
		// Keep the marker even on successful compensation. This version was never
		// committed and must be attempted again by a subsequent renewal hook.
		if _, oldErr := tls.X509KeyPair(pair[1].old, pair[0].old); oldErr == nil {
			for _, f := range pair {
				if e := publish(f.path, f.info, f.mode, f.old, nil); e != nil {
					return errors.New("TLS rollback failed")
				}
			}
			restore, cancel := context.WithTimeout(context.WithoutCancel(ctx), 25*time.Second)
			defer cancel()
			if h.restart(restore) != nil {
				return errors.New("TLS rollback restart failed")
			}
		}
		return errors.New("TLS reload failed")
	}
	return os.Remove(marker)
}

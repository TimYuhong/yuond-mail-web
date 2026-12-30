package viewer

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

// Signal arrival at either the decoder-slot queue or a pending-reader wait.
// This makes the file swap and cancellation deterministic even under -race.
type viewer79Wait struct {
	context.Context
	once    sync.Once
	waiting chan struct{}
}

func (w *viewer79Wait) Done() <-chan struct{} {
	w.once.Do(func() { close(w.waiting) })
	return w.Context.Done()
}

func TestViewer79ConcurrentRead(t *testing.T) {
	for _, mode := range []string{"swap", "cancel-owner", "cancel-waiter"} {
		t.Run(mode, func(t *testing.T) {
			root := t.TempDir()
			a := NewArchive(root)
			const name = "sample.eml"
			replace := func(code string) {
				t.Helper()
				tmp := filepath.Join(root, "new.eml")
				data := []byte("Content-Type: text/plain; charset=utf-8\r\n\r\n驗證碼為：" + code)
				if err := os.WriteFile(tmp, data, 0600); err != nil {
					t.Fatal(err)
				}
				if err := os.Rename(tmp, filepath.Join(root, name)); err != nil {
					t.Fatal(err)
				}
			}
			replace("123456")
			ctx, stop := context.WithTimeout(t.Context(), 5*time.Second)
			defer stop()
			// Block parsing until both readers have observed the same revision.
			a.slots = make(chan struct{}, 1)
			a.slots <- struct{}{}
			type result struct {
				code string
				err  error
			}
			start := func() (context.CancelFunc, <-chan result) {
				t.Helper()
				child, cancel := context.WithCancel(ctx)
				waiter := &viewer79Wait{Context: child, waiting: make(chan struct{})}
				out := make(chan result, 1)
				go func() {
					code, err := a.ListOTP(waiter, name, "", "登录验证码", true)
					out <- result{code, err}
				}()
				select {
				case <-waiter.waiting:
				case <-ctx.Done():
					cancel()
					t.Fatal("reader did not reach queue")
				}
				return cancel, out
			}
			cancelOwner, owner := start()
			defer cancelOwner()
			cancelOther, other := start()
			defer cancelOther()
			check := func(read <-chan result, want string, err error) {
				t.Helper()
				select {
				case got := <-read:
					if got.code != want || !errors.Is(got.err, err) {
						t.Fatalf("got %q, %v; expected %q, %v", got.code, got.err, want, err)
					}
				case <-ctx.Done():
					t.Fatal("reader stalled")
				}
			}
			replace("654321")
			switch mode {
			case "cancel-owner":
				cancelOwner()
				check(owner, "", context.Canceled)
			case "cancel-waiter":
				cancelOther()
				check(other, "", context.Canceled)
			}
			<-a.slots
			if mode != "cancel-owner" {
				check(owner, "654321", nil)
			}
			if mode != "cancel-waiter" {
				check(other, "654321", nil)
			}
			if len(a.pending) != 0 || len(a.slots) != 0 || allowFileCache && len(a.cache) != 1 {
				t.Fatal("stale pending reader, slot, or duplicate cache entry")
			}
			// A warm MIME cache must not bypass history gating.
			if got, e := a.ListOTP(ctx, name, "", "通知", false); got != "" || e != nil {
				t.Fatalf("history bypass: %q %v", got, e)
			}
			if err := os.Remove(filepath.Join(root, name)); err != nil {
				t.Fatal(err)
			}
			if got, e := a.ListOTP(ctx, name, "123456", "Verify your email", true); got != "123456" || e != nil {
				t.Fatalf("fallback used stale MIME: %q %v", got, e)
			}
			replace("036912")
			if got, e := a.ListOTP(ctx, name, "", "登录验证码", true); got != "036912" || e != nil {
				t.Fatalf("negative lookup cached: %q %v", got, e)
			}
		})
	}
}

package viewer

import (
	"os"
	"syscall"
)

// Even a same-length in-place replacement with a restored mtime changes ctime.
func sameRevision(a, b os.FileInfo) bool {
	x, ok := a.Sys().(*syscall.Stat_t)
	y, valid := b.Sys().(*syscall.Stat_t)
	return ok && valid && os.SameFile(a, b) && x.Size == y.Size && x.Mtim == y.Mtim && x.Ctim == y.Ctim
}

const allowFileCache = true
const readFlags = os.O_RDONLY | syscall.O_NONBLOCK

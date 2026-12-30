//go:build !linux

package viewer

import "os"

// Do not reuse across requests on systems without the Linux change timestamp.
func sameRevision(a, b os.FileInfo) bool {
	return os.SameFile(a, b) && a.Size() == b.Size() && a.ModTime() == b.ModTime()
}

const allowFileCache = false
const readFlags = os.O_RDONLY

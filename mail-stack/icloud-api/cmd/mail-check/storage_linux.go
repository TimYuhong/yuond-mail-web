package main

import (
	"math"
	"syscall"
)

// Use blocks available to this unprivileged service, not root's reserve.
func availableBytes(dir string) *uint64 {
	var st syscall.Statfs_t
	if syscall.Statfs(dir, &st) != nil || st.Bsize <= 0 || st.Blocks == 0 || st.Bavail > st.Blocks || st.Bavail > math.MaxUint64/uint64(st.Bsize) {
		return nil
	}
	n := st.Bavail * uint64(st.Bsize)
	return &n
}

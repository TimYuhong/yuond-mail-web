package main

import (
	"math"
	"os"
	"path/filepath"
	"strings"
)

const mib = 1 << 20

type storageLimits struct {
	minStateFree, minArchiveFree, maxWAL uint64
}

func (l storageLimits) valid() bool {
	return max(l.minStateFree, l.minArchiveFree, l.maxWAL) <= math.MaxUint64/mib
}

// Nil denotes an unavailable sample, distinct from a full volume or a zero
// byte WAL. Never expose directories, credentials or filesystem error strings.
type storage struct {
	StateBytes       *uint64 `json:"state_bytes"`
	WALBytes         *uint64 `json:"wal_bytes"`
	SHMBytes         *uint64 `json:"shm_bytes"`
	StateFreeBytes   *uint64 `json:"state_free_bytes"`
	ArchiveFreeBytes *uint64 `json:"archive_free_bytes"`
}

// WAL file length can include reusable space and does not count pending pages.
// Do not checkpoint the live database, pin a snapshot or walk the archive.
func sampleStorage(state string) *storage {
	size := func(path string) *uint64 {
		info, err := os.Lstat(path)
		if err != nil || !info.Mode().IsRegular() || info.Size() < 0 {
			return nil
		}
		n := uint64(info.Size())
		return &n
	}
	archive := strings.TrimSpace(os.Getenv("ICLOUD_API_MAIL_CONTENT_DIR"))
	if archive == "" {
		archive = "/app/mail-archive"
	}
	s := &storage{
		StateBytes: size(state), WALBytes: size(state + "-wal"), SHMBytes: size(state + "-shm"),
		StateFreeBytes: availableBytes(filepath.Dir(state)),
	}
	if filepath.IsAbs(archive) {
		if info, err := os.Lstat(archive); err == nil && info.IsDir() {
			s.ArchiveFreeBytes = availableBytes(archive)
		}
	}
	return s
}

func (s *storage) check(l storageLimits) string {
	if l.minStateFree > 0 {
		if s.StateFreeBytes == nil {
			return "state_space_unavailable"
		}
		if *s.StateFreeBytes < l.minStateFree*mib {
			return "state_space_low"
		}
	}
	if l.minArchiveFree > 0 {
		if s.ArchiveFreeBytes == nil {
			return "archive_space_unavailable"
		}
		if *s.ArchiveFreeBytes < l.minArchiveFree*mib {
			return "archive_space_low"
		}
	}
	if l.maxWAL > 0 {
		if s.WALBytes == nil {
			return "wal_size_unavailable"
		}
		if *s.WALBytes > l.maxWAL*mib {
			return "wal_size_high"
		}
	}
	return ""
}

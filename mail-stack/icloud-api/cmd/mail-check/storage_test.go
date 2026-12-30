package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestStorageLimits(t *testing.T) {
	zero, low, exact, high := uint64(0), uint64(mib-1), uint64(mib), uint64(mib+1)
	state := storageLimits{minStateFree: 1}
	archive := storageLimits{minArchiveFree: 1}
	wal := storageLimits{maxWAL: 1}
	for _, tc := range []struct {
		s    storage
		l    storageLimits
		want string
	}{
		{storage{}, storageLimits{}, ""},
		{storage{}, state, "state_space_unavailable"},
		{storage{}, archive, "archive_space_unavailable"},
		{storage{}, wal, "wal_size_unavailable"},
		{storage{StateFreeBytes: &zero}, state, "state_space_low"},
		{storage{StateFreeBytes: &low}, state, "state_space_low"},
		{storage{ArchiveFreeBytes: &low}, archive, "archive_space_low"},
		{storage{WALBytes: &high}, wal, "wal_size_high"},
		{storage{WALBytes: &zero}, wal, ""},
		{storage{StateFreeBytes: &exact, ArchiveFreeBytes: &exact, WALBytes: &exact}, storageLimits{minStateFree: 1, minArchiveFree: 1, maxWAL: 1}, ""},
	} {
		if got := tc.s.check(tc.l); got != tc.want {
			t.Errorf("got %q, want %q", got, tc.want)
		}
	}
}

func TestStorageSamples(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "reads.db")
	t.Setenv("ICLOUD_API_MAIL_CONTENT_DIR", "relative")
	if err := os.WriteFile(path, []byte("test"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path+"-wal", nil, 0600); err != nil {
		t.Fatal(err)
	}
	s := sampleStorage(path)
	if s.StateBytes == nil || *s.StateBytes != 4 || s.WALBytes == nil || *s.WALBytes != 0 || s.SHMBytes != nil || s.ArchiveFreeBytes != nil {
		t.Fatal("expected sizes 4, 0, missing sidecar and unavailable archive")
	}
	if err := os.Symlink(path, path+"-shm"); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	if sampleStorage(path).SHMBytes != nil {
		t.Fatal("followed sidecar symlink")
	}
}

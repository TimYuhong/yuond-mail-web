package store

// ArchiveTiming contains only numeric metadata. One entry per new alias link,
// delivered after COMMIT returns. Rollbacks and unchanged replays never emit.
type ArchiveTiming struct {
	MessageID   int64  `json:"message_id"`
	AliasID     int64  `json:"alias_id"`
	AccountID   int64  `json:"account_id,omitempty"`
	UIDValidity uint32 `json:"uid_validity,omitempty"`
	UID         uint32 `json:"uid,omitempty"`
	HeaderSec   int64  `json:"header_unix_s,omitempty"`
	InternalSec int64  `json:"internal_unix_s,omitempty"`
	WakeMS      int64  `json:"idle_batch_ms,omitempty"`
	ObservedMS  int64  `json:"imap_observed_ms,omitempty"`
	FetchedMS   int64  `json:"imap_fetched_ms,omitempty"`
	StagedMS    int64  `json:"files_staged_ms,omitempty"`
	LinkedMS    int64  `json:"alias_linked_ms,omitempty"`
	CommitMS    int64  `json:"commit_ack_ms,omitempty"`
}

type ArchiveObserver func(ArchiveTiming)

// SetArchiveObserver installs the local timing sink before starting the sync workers.
func (s *Store) SetArchiveObserver(fn ArchiveObserver) {
	if fn == nil {
		s.archiveObserver.Store(nil)
		return
	}
	s.archiveObserver.Store(&fn)
}

// Package viewer implements the administrator's mail reader over the existing
// archive and live read-state stores. It never owns either database connection.
package viewer

import (
	"database/sql"
	"strconv"
	"time"

	"icloud-api/internal/inbox"
)

type Reader struct {
	archive, state *sql.DB
	content        *Archive
	stats          statsState
}

func New(archive, state *sql.DB, root string) *Reader {
	return &Reader{archive: archive, state: state, content: NewArchive(root)}
}

func sender(raw string) string {
	if value := inbox.AddressList(raw); value != "" {
		return value
	}
	return "-"
}

func subject(raw string) string {
	if raw == "" {
		return "(无主题)"
	}
	return raw
}

var viewerZone = time.FixedZone("UTC+8", 8*60*60)

// The legacy viewer accepts seconds, milliseconds and nanoseconds, and
// displays dates in a fixed timezone independent of the server locale.
func formatTS(value int64) string {
	if value == 0 {
		return ""
	}
	n := value
	switch {
	case n > 1e15:
		n /= 1e9
	case n > 1e12:
		n /= 1e3
	}
	stamp := time.Unix(n, 0).In(viewerZone)
	if stamp.Year() < 1 || stamp.Year() > 9999 {
		return strconv.FormatInt(value, 10)
	}
	return stamp.Format("2006-01-02 15:04:05")
}

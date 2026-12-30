package domain

// MaddyCatchall is an explicit allow-list for a single deployment's SMTP
// relay. Its zero value disables catch-all inference.
type MaddyCatchall struct {
	Host       string
	ServerName string
	Port       int
}

// DeliveryGap records a disposition for a concrete IMAP UID, never for a
// numeric gap in UID numbering (which can legitimately be sparse). Addresses,
// headers, credentials and content are deliberately not retained here.
type DeliveryGap struct {
	UID    uint32
	Reason string
}

const (
	GapHeader    = "invalid_header"
	GapMIME      = "invalid_mime"
	GapConflict  = "recipient_conflict"
	GapUnmatched = "unmatched"
)

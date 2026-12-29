package hmesync

import (
	"context"
	"strings"
	"time"

	"icloud-api/internal/apple"
)

// PendingReservationClient is optional for compatibility with existing adapters.
// It must retry only the stored candidate, never generate another address.
type PendingReservationClient interface {
	ReserveExistingAlias(context.Context, apple.Session, string, string, string) (apple.Alias, apple.Session, error)
}

// Let ordinary propagation finish before attempting one recovery per scheduled
// run. Existing per-account scheduling/locking bounds request frequency.
const pendingReservationRecoveryDelay = 15 * time.Minute

// A successful reserve is authoritative even when /list omits that address.
// Apple can omit forwardToEmail from reserve: verify the account-wide setting
// in a fresh list instead. A generated candidate or an ambiguous reserve is
// not proof; callers invoke this only after a successful reserve response.
func confirmedReservedAlias(reserved apple.Alias, current apple.ListResult, address string, forwards ...string) (apple.Alias, bool) {
	if strings.TrimSpace(reserved.AnonymousID) == "" || !reserved.IsActive ||
		!sameEmail(reserved.HME, address) || !matchesAnyEmail(current.SelectedForwardTo, forwards) {
		return apple.Alias{}, false
	}
	if strings.TrimSpace(reserved.ForwardToEmail) != "" && !matchesAnyEmail(reserved.ForwardToEmail, forwards) {
		return apple.Alias{}, false
	}
	reserved.ForwardToEmail = current.SelectedForwardTo
	return reserved, true
}

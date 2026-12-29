package apple

import (
	"context"
	"fmt"
	"net/http"
)

// ReserveExistingAlias retries reservation of ONE durable candidate. It never
// generates a replacement address. The caller must first reconcile a complete
// directory and must verify that directory again before publishing credentials.
func (c *Client) ReserveExistingAlias(ctx context.Context, session Session, candidate, label, note string) (created Alias, result Session, err error) {
	result = session
	candidate, err = normalizeHMEAddress(candidate)
	if err != nil {
		return created, result, fmt.Errorf("%w: invalid recovery candidate", ErrInvalidConfig)
	}
	op, err := c.newOperation(&result)
	if err != nil {
		return created, result, err
	}
	defer op.persist(&result)
	if result.PremiumMailSettingsURL == "" || result.DSID == "" {
		return created, result, operationError("recover Hide My Email reservation", ErrInvalidSession, 0, nil)
	}
	u, err := c.premiumMailSettingsRequestURL(result, "/v1/hme/reserve")
	if err != nil {
		return created, result, fmt.Errorf("%w: invalid premium mail service URL", ErrInvalidSession)
	}
	response, err := op.request(ctx, "recover Hide My Email reservation", http.MethodPost, u,
		map[string]string{"hme": candidate, "label": label, "note": note}, op.serviceHeaders())
	if err != nil {
		return created, result, nonRetryableAppleError(err)
	}
	raw, err := decodeHMEResult("recover Hide My Email reservation", response)
	if err != nil {
		return created, result, nonRetryableAppleError(err)
	}
	created, err = decodeReservedAlias(raw, candidate)
	if err != nil {
		return Alias{}, result, nonRetryableAppleError(operationError("decode recovered Hide My Email reservation", ErrInvalidResponse, response.status, err))
	}
	return created, result, nil
}

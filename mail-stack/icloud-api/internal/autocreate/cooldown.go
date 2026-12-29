package autocreate

import (
	"context"
	"icloud-api/internal/apple"
	"time"
)

type rateLimitRepository interface {
	RecordAliasRateLimit(context.Context, int64, time.Time) (int, error)
	ResetAliasRateLimit(context.Context, int64) error
}

func cooldownForFailures(count int) time.Duration {
	switch count {
	case 1:
		return 10 * time.Minute
	case 2:
		return 20 * time.Minute
	case 3:
		return 40 * time.Minute
	default:
		return 61 * time.Minute
	}
}

func (m *Manager) rateLimitWait(ctx context.Context, id int64, cause error) time.Duration {
	// Persistence failure must not cause a fast retry. Compatibility adapters
	// without the optional interface get the conservative first-probe interval.
	wait := appleRateLimitCooldown
	if repo, ok := m.repo.(rateLimitRepository); ok {
		count, err := repo.RecordAliasRateLimit(ctx, id, m.now())
		if err != nil {
			wait = 61 * time.Minute
		} else {
			wait = cooldownForFailures(count)
		}
	}
	if upstream := apple.MaxRetryAfter(cause); upstream > wait {
		wait = upstream
	}
	return wait
}

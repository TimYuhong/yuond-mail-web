package store

import (
	"context"
	"icloud-api/internal/domain"
	"time"
)

// The counter is persisted per account, so restarts do not erase backoff.
// Starting a new user task does not reset an upstream throttle; success does.
func (s *Store) RecordAliasRateLimit(ctx context.Context, id int64, at time.Time) (int, error) {
	if err := s.CheckAliasCreationTask(ctx, id); err != nil {
		return 0, err
	}
	var count int
	err := s.queryRowContext(ctx, `INSERT INTO alias_creation_rate_limits(account_id,failures,limited_at) VALUES(?,1,?)
 ON CONFLICT(account_id) DO UPDATE SET failures=CASE WHEN alias_creation_rate_limits.failures<4 THEN alias_creation_rate_limits.failures+1 ELSE 4 END,limited_at=excluded.limited_at RETURNING failures`, id, timestamp(at)).Scan(&count)
	return count, err
}

func (s *Store) ResetAliasRateLimit(ctx context.Context, id int64) error {
	task := domain.AliasCreationTaskID(ctx)
	q := `DELETE FROM alias_creation_rate_limits WHERE account_id=?`
	args := []any{id}
	if task != "" {
		q += ` AND EXISTS(SELECT 1 FROM alias_creation_tasks WHERE account_id=? AND task_id=?)`
		args = append(args, id, task)
	}
	_, err := s.execContext(ctx, q, args...)
	return err
}

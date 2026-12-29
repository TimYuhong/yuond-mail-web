package autocreate

import (
	"context"
	"errors"
	"icloud-api/internal/domain"
	"time"
)

type taskRepository interface {
	StartAliasCreationTask(context.Context, int64, int, []time.Time, time.Time) error
}

func (m *Manager) SubmitTask(ctx context.Context, accountID int64, target int) (domain.AliasCreationSchedule, error) {
	if err := validateAccountID(accountID); err != nil {
		return domain.AliasCreationSchedule{}, err
	}
	if target < 1 || target > 1000 {
		return domain.AliasCreationSchedule{}, errors.New("target count must be between 1 and 1000")
	}
	repo, ok := m.repo.(taskRepository)
	if !ok {
		return domain.AliasCreationSchedule{}, errors.New("task persistence unavailable")
	}
	now := m.now()
	planned, err := m.newPlan(now)
	if err != nil {
		return domain.AliasCreationSchedule{}, err
	}
	if err = repo.StartAliasCreationTask(ctx, accountID, target, planned, now); err != nil {
		return domain.AliasCreationSchedule{}, err
	}
	return m.GetSchedule(ctx, accountID)
}

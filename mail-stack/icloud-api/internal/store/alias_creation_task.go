package store

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"errors"
	"icloud-api/internal/domain"
	"strings"
	"time"
)

var ErrAliasTaskRunning = errors.New("alias generation task is already running")
var ErrAliasTaskInactive = errors.New("alias generation task is not active")
var ErrAliasTaskTarget = errors.New("alias generation target must be between 1 and 1000")

// Additive tables keep the previous binary rollback-compatible. No mailbox or
// archived-message table is rewritten. Legacy unbounded schedules are paused.
func (s *Store) ensureAliasCreationTasks(ctx context.Context) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, q := range []string{
		`CREATE TABLE IF NOT EXISTS alias_creation_rate_limits (account_id BIGINT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE, failures INTEGER NOT NULL CHECK(failures BETWEEN 1 AND 4), limited_at BIGINT NOT NULL)`,
		`CREATE TABLE IF NOT EXISTS alias_creation_tasks (
		 account_id BIGINT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
		 task_id TEXT NOT NULL UNIQUE, target_count INTEGER NOT NULL CHECK(target_count BETWEEN 1 AND 1000),
		 completed_count INTEGER NOT NULL DEFAULT 0 CHECK(completed_count >= 0 AND completed_count <= target_count),
		 state TEXT NOT NULL CHECK(state IN ('running','stopped','completed')),
		 started_at BIGINT NOT NULL, completed_at BIGINT)`,
		`CREATE TABLE IF NOT EXISTS alias_creation_task_items (
		 alias_id BIGINT PRIMARY KEY REFERENCES aliases(id) ON DELETE CASCADE,
		 task_id TEXT NOT NULL, confirmed BOOLEAN NOT NULL DEFAULT FALSE)`,
		`CREATE INDEX IF NOT EXISTS idx_alias_creation_task_items_task ON alias_creation_task_items(task_id)`,
		`UPDATE alias_creation_schedules SET enabled=FALSE, next_run_at=NULL, planned_at_json='[]'
		 WHERE enabled=TRUE AND NOT EXISTS (SELECT 1 FROM alias_creation_tasks t WHERE t.account_id=alias_creation_schedules.account_id AND t.state='running')`,
	} {
		if _, err = s.txExecContext(ctx, tx, q); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func (s *Store) loadAliasCreationTask(ctx context.Context, schedule *domain.AliasCreationSchedule) error {
	err := s.queryRowContext(ctx, `SELECT task_id,target_count,completed_count,state FROM alias_creation_tasks WHERE account_id=?`, schedule.AccountID).Scan(&schedule.TaskID, &schedule.TargetCount, &schedule.CompletedCount, &schedule.TaskState)
	if err == sql.ErrNoRows {
		return nil
	}
	return err
}

func (s *Store) StartAliasCreationTask(ctx context.Context, accountID int64, target int, planned []time.Time, now time.Time) error {
	if target < 1 || target > 1000 {
		return ErrAliasTaskTarget
	}
	if len(planned) == 0 {
		return ErrAliasTaskTarget
	}
	encoded, err := encodePlannedAliasCreationTimes(planned)
	if err != nil {
		return err
	}
	var token [16]byte
	if _, err = rand.Read(token[:]); err != nil {
		return err
	}
	id := hex.EncodeToString(token[:])
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err = s.lockAccountVersionForUpdate(ctx, tx, accountID); err != nil {
		return err
	}
	state, err := s.readAccountMailboxStateTx(ctx, tx, accountID)
	if err != nil {
		return err
	}
	if !state.Enabled {
		return ErrAccountDisabled
	}
	if state.MailboxType != domain.MailboxTypeICloud {
		return ErrICloudMailboxRequired
	}
	var enabled bool
	err = s.txQueryRowContext(ctx, tx, `SELECT enabled FROM alias_creation_schedules WHERE account_id=?`, accountID).Scan(&enabled)
	if err != nil && err != sql.ErrNoRows {
		return err
	}
	if enabled {
		return ErrAliasTaskRunning
	}
	_, err = s.txExecContext(ctx, tx, `INSERT INTO alias_creation_tasks(account_id,task_id,target_count,completed_count,state,started_at,completed_at)
	 VALUES(?,?,?,0,'running',?,NULL) ON CONFLICT(account_id) DO UPDATE SET task_id=excluded.task_id,target_count=excluded.target_count,completed_count=0,state='running',started_at=excluded.started_at,completed_at=NULL`, accountID, id, target, timestamp(now))
	if err != nil {
		return err
	}
	_, err = s.txExecContext(ctx, tx, `INSERT INTO alias_creation_schedules(account_id,enabled,planned_at_json,next_run_at,last_attempted_at,last_created_at,last_alias_address,last_error,created_at,updated_at)
	 VALUES(?,TRUE,?,?,NULL,NULL,'','',?,?) ON CONFLICT(account_id) DO UPDATE SET enabled=TRUE,planned_at_json=excluded.planned_at_json,next_run_at=excluded.next_run_at,last_created_at=NULL,last_alias_address='',last_error='',updated_at=excluded.updated_at`, accountID, encoded, timestamp(planned[0]), timestamp(now), timestamp(now))
	if err != nil {
		return err
	}
	return tx.Commit()
}

// A queued worker from a stopped/replaced task must not reach Apple's mutation.
func (s *Store) CheckAliasCreationTask(ctx context.Context, accountID int64) error {
	id := domain.AliasCreationTaskID(ctx)
	if id == "" {
		return nil
	}
	var count int
	err := s.queryRowContext(ctx, `SELECT COUNT(*) FROM alias_creation_tasks t JOIN alias_creation_schedules s ON s.account_id=t.account_id WHERE t.account_id=? AND t.task_id=? AND t.state='running' AND t.completed_count<t.target_count AND s.enabled=TRUE`, accountID, id).Scan(&count)
	if err != nil {
		return err
	}
	if count != 1 {
		return ErrAliasTaskInactive
	}
	return nil
}

func (s *Store) attachAliasCreationTaskTx(ctx context.Context, tx *sql.Tx, accountID, aliasID int64) error {
	id := domain.AliasCreationTaskID(ctx)
	if id == "" {
		return nil
	}
	result, err := s.txExecContext(ctx, tx, `INSERT INTO alias_creation_task_items(alias_id,task_id,confirmed) SELECT ?,task_id,FALSE FROM alias_creation_tasks WHERE account_id=? AND task_id=? AND state='running' AND completed_count<target_count`, aliasID, accountID, id)
	if err != nil {
		return err
	}
	return requireAffected(result, "active alias generation task")
}

// Confirmation and quota accounting commit together. Retrying a confirmation
// never counts twice; deleting an address later does not reduce completed_count.
func (s *Store) recordAliasTaskConfirmationTx(ctx context.Context, tx *sql.Tx, accountID, aliasID int64, now time.Time) error {
	r, err := s.txExecContext(ctx, tx, `UPDATE alias_creation_task_items SET confirmed=TRUE WHERE alias_id=? AND confirmed=FALSE AND task_id=(SELECT task_id FROM alias_creation_tasks WHERE account_id=? AND state='running' AND completed_count<target_count)`, aliasID, accountID)
	if err != nil {
		return err
	}
	n, err := r.RowsAffected()
	if err != nil || n == 0 {
		return err
	}
	_, err = s.txExecContext(ctx, tx, `UPDATE alias_creation_tasks SET completed_count=completed_count+1,
	 state=CASE WHEN completed_count+1>=target_count THEN 'completed' ELSE state END,
	 completed_at=CASE WHEN completed_count+1>=target_count THEN ? ELSE completed_at END WHERE account_id=? AND state='running'`, timestamp(now), accountID)
	if err != nil {
		return err
	}
	_, err = s.txExecContext(ctx, tx, `UPDATE alias_creation_schedules SET enabled=FALSE,next_run_at=NULL,planned_at_json='[]',updated_at=? WHERE account_id=? AND EXISTS(SELECT 1 FROM alias_creation_tasks WHERE account_id=? AND state='completed')`, timestamp(now), accountID, accountID)
	return err
}

func (s *Store) recordAliasTaskResult(ctx context.Context, accountID int64, at time.Time, address, message string) error {
	id := domain.AliasCreationTaskID(ctx)
	message = strings.TrimSpace(sanitizePostgresText(message))
	if len([]rune(message)) > 240 {
		message = string([]rune(message)[:240])
	}
	query := `UPDATE alias_creation_schedules SET last_attempted_at=?,last_error=?,updated_at=?`
	args := []any{timestamp(at), message, timestamp(s.now())}
	if address != "" {
		query += `,last_created_at=?,last_alias_address=?`
		args = append(args, timestamp(at), sanitizePostgresText(address))
	}
	query += ` WHERE account_id=? AND EXISTS(SELECT 1 FROM alias_creation_tasks WHERE account_id=? AND task_id=?)`
	args = append(args, accountID, accountID, id)
	_, err := s.execContext(ctx, query, args...)
	return err
}

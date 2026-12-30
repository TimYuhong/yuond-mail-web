package store

import (
	"context"
	"os"
	"path/filepath"

	"icloud-api/internal/domain"
)

// DeleteDeliveries removes one recipient's delivery links, retaining shared
// archives and every unselected delivery. Publishing uses the same account lock.
func (s *Store) DeleteDeliveries(ctx context.Context, a domain.Alias, id, through int64) ([]int64, int, error) {
	if id < 0 || through < 0 || a.ID <= 0 || a.AccountID <= 0 || a.Address == "" {
		return nil, 0, ErrNotFound
	}
	unlock := s.lockMailArchiveAccount(a.AccountID)
	defer unlock()
	tx, e := s.db.BeginTx(ctx, nil)
	if e != nil {
		return nil, 0, e
	}
	defer tx.Rollback()
	var aid int64
	e = tx.QueryRowContext(ctx, "SELECT id FROM aliases WHERE id=$1 AND address=$2 AND account_id=$3 FOR UPDATE", a.ID, a.Address, a.AccountID).Scan(&aid)
	if e != nil {
		return nil, 0, e
	}
	rows, e := tx.QueryContext(ctx, `DELETE FROM alias_messages WHERE alias_id=$1 AND
 ($2::bigint=0 OR message_id=$2) AND ($3::bigint=0 OR message_id<=$3) RETURNING message_id`, aid, id, through)
	if e != nil {
		return nil, 0, e
	}
	defer rows.Close()
	var ids []int64
	for rows.Next() {
		var mid int64
		if e = rows.Scan(&mid); e != nil {
			return nil, 0, e
		}
		ids = append(ids, mid)
	}
	if e = rows.Err(); e != nil {
		return nil, 0, e
	}
	if id != 0 && len(ids) == 0 {
		return nil, 0, ErrNotFound
	}
	if len(ids) > 0 {
		_, e = tx.ExecContext(ctx, `DELETE FROM latest_messages lm WHERE lm.alias_id=$1 AND
   (NOT EXISTS(SELECT 1 FROM alias_messages WHERE alias_id=$1)
    OR EXISTS(SELECT 1 FROM archived_messages m WHERE m.id=ANY($2::bigint[]) AND m.account_id=$3
    AND lm.uid_validity=m.uid_validity AND lm.uid=m.upstream_uid))`, aid, ids, a.AccountID)
		if e != nil {
			return nil, 0, e
		}
	} else if through == 0 {
		if _, e = tx.ExecContext(ctx, "DELETE FROM latest_messages WHERE alias_id=$1", aid); e != nil {
			return nil, 0, e
		}
	}
	candidates := map[string]bool{}
	if len(ids) > 0 {
		rows, e := tx.QueryContext(ctx, `DELETE FROM archived_messages m WHERE m.id=ANY($1::bigint[]) AND m.account_id=$2
  AND NOT EXISTS (SELECT 1 FROM alias_messages am WHERE am.message_id=m.id) RETURNING content_path`, ids, a.AccountID)
		if e != nil {
			return nil, 0, e
		}
		defer rows.Close()
		for rows.Next() {
			var path string
			if e = rows.Scan(&path); e != nil {
				return nil, 0, e
			}
			if path != "" {
				candidates[path] = true
			}
		}
		if e = rows.Err(); e != nil {
			return nil, 0, e
		}
	}
	if e = tx.Commit(); e != nil {
		return nil, 0, e
	}
	if len(candidates) == 0 || s.mailArchiveDir == "" {
		return ids, 0, nil
	}
	// Commit before unlinking. Inability to check remaining references always
	// leaves the file for reconciliation, never discards another recipient's file.
	root, e := os.OpenRoot(s.mailArchiveDir)
	if e != nil {
		return ids, 0, nil
	}
	defer root.Close()
	paths := make([]string, 0, len(candidates))
	for path := range candidates {
		paths = append(paths, path)
	}
	refs, e := s.db.QueryContext(ctx, "SELECT DISTINCT content_path FROM archived_messages WHERE content_path=ANY($1::text[])", paths)
	if e != nil {
		return ids, 0, nil
	}
	defer refs.Close()
	for refs.Next() {
		var path string
		if refs.Scan(&path) != nil {
			return ids, 0, nil
		}
		delete(candidates, path)
	}
	if refs.Err() != nil {
		return ids, 0, nil
	}
	removed := 0
	for path := range candidates {
		if _, ok := s.safeArchivePath(path); !ok || filepath.Clean(path) != path {
			continue
		}
		st, err := root.Lstat(path)
		if err == nil && st.Mode().IsRegular() && root.Remove(path) == nil {
			removed++
		}
	}
	return ids, removed, nil
}

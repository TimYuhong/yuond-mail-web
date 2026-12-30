package store

import (
	"context"

	"icloud-api/internal/domain"
)

// Fetch credential-bearing rows only for the final authorized page.
func (s *Store) AliasesByIDs(ctx context.Context, ids []int64) ([]domain.Alias, error) {
	out := make([]domain.Alias, 0, len(ids))
	if len(ids) == 0 {
		return out, nil
	}
	rows, e := s.db.QueryContext(ctx, "SELECT "+aliasColumns+aliasJoins+" WHERE al.id=ANY($1::bigint[]) ORDER BY al.address,al.id", ids)
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	for rows.Next() {
		a, e := scanAlias(rows)
		if e != nil {
			return nil, e
		}
		out = append(out, a)
	}
	return out, rows.Err()
}

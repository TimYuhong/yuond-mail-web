package viewer

import (
	"context"
	"fmt"
	"time"
)

type TrendResult struct {
	AsOf   int64     `json:"as_of"`
	Hourly [24]int64 `json:"hourly"`
	Daily  [7]int64  `json:"daily"`
}

type trendWindow struct {
	data       TrendResult
	archive    string
	start, end int64
}

func (r *Reader) Trend(ctx context.Context) (TrendResult, error) {
	return r.trendAt(ctx, time.Now().UnixNano())
}

const hourNS = int64(time.Hour)

func (r *Reader) trendAt(ctx context.Context, now int64) (TrendResult, error) {
	s := &r.stats
	if err := s.trend.lock(ctx); err != nil {
		return TrendResult{}, err
	}
	defer s.trend.unlock()
	version := r.snapshot(ctx)
	w := s.window
	if version != "" && version == w.archive && w.start <= now && now < w.end {
		w.data.AsOf = now / int64(time.Second)
		return w.data, nil
	}

	hour := now / hourNS
	// Seven calendar days in UTC+8, plus a rolling 24 whole-hour buckets.
	first := hour - (hour+8)%24 - 6*24
	w = trendWindow{archive: version, start: now, end: min((hour+1)*hourNS, now+int64(statsLifetime))}
	w.data.AsOf = now / int64(time.Second)
	// One archive copied to two recipients counts once. Include the first
	// future timestamp as a deadline, never as a visible arrival.
	rows, err := r.archive.QueryContext(ctx, `
        SELECT CASE WHEN m.internal_date>$1 THEN -1 ELSE (m.internal_date-$2)/3600000000000 END AS bucket,
               COUNT(*), MIN(m.internal_date)
        FROM archived_messages m
        WHERE m.internal_date >= $2
          AND EXISTS (SELECT 1 FROM alias_messages am WHERE am.message_id=m.id)
        GROUP BY 1`, now, first*hourNS)
	if err != nil {
		return TrendResult{}, err
	}
	defer rows.Close()
	for rows.Next() {
		var bucket, total, earliest int64
		if err := rows.Scan(&bucket, &total, &earliest); err != nil {
			return TrendResult{}, err
		}
		if bucket == -1 {
			w.end = min(w.end, earliest)
			continue
		}
		if bucket < 0 || bucket > hour-first {
			return TrendResult{}, fmt.Errorf("unexpected arrival hour %d", bucket)
		}
		w.data.Daily[bucket/24] += total
		if i := bucket + first - hour + 23; i >= 0 {
			w.data.Hourly[i] = total
		}
	}
	if err := rows.Err(); err != nil {
		return TrendResult{}, err
	}
	s.window = w
	return w.data, nil
}

// Package light defines the two fixed schedules shared by the test host and
// its disposable client. It is not linked into the mail service.
package light

import "time"

type Plan struct {
	Duration, First, Gap time.Duration
	Count                int
}

func Schedule(seconds string) (Plan, bool) {
	switch seconds {
	case "45":
		return Plan{45 * time.Second, 5 * time.Second, 17 * time.Second, 2}, true
	case "1800":
		// Cross the 27-minute IDLE renewal, then measure a quiet tail.
		return Plan{30 * time.Minute, time.Minute, time.Minute, 28}, true
	}
	return Plan{}, false
}

func (p Plan) Due(n int) time.Duration { return p.First + time.Duration(n-1)*p.Gap }

const Sessions = 8
const Ready = "sessions=8 unique_cookies=8 unique_csrf=8 csrf_isolation=403"
const Done = "all 8 sessions revoked"
const Counters = "uptime_s process_cpu_s rss_mb heap_live_bytes open_fds goroutines idle_push_count idle_sync_calls idle_sync_failures idle_connected_mailboxes idle_retrying_accounts pg_pool_wait_count readiness_failures pending_events sqlite_size_bytes state_wal_bytes pg_pool_size pg_pool_in_use pg_pool_max state_pool_wait_count state_read_pool_wait_count idle_renewals idle_reconnects archive_bytes archive_files"

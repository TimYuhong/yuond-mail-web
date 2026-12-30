package viewer

import (
	"context"
	"database/sql"
	"errors"
	"maps"
	"math/rand/v2"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"icloud-api/internal/inbox"
)

func statsExec(t *testing.T, db *sql.DB, query string, values ...any) {
	t.Helper()
	if _, err := db.Exec(query, values...); err != nil {
		t.Fatal(err)
	}
}

func statsFixture(t *testing.T, n int) (*Reader, string) {
	t.Helper()
	r, root := messageFixture(t, n)
	state, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "reads.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { r.Close(); state.Close() })
	statsExec(t, state, `
        PRAGMA journal_mode=WAL;
        CREATE TABLE read_messages(alias_id INTEGER,message_id INTEGER,PRIMARY KEY(alias_id,message_id));
        CREATE TABLE vault_aliases(alias_id INTEGER PRIMARY KEY,account_id INTEGER,address TEXT,note TEXT,created_at INTEGER);
        INSERT INTO vault_aliases VALUES(2,1,'two@example.test','自用',7);`)
	r.state = state
	return r, root
}

// The reference model is set subtraction by (alias,message), even after
// deletions and stale reads. Changing a returned map must not affect later calls.
func TestUnreadSetDifference(t *testing.T) {
	const n = 71
	r, _ := statsFixture(t, n)
	first := strings.ToLower(mailBox)
	rng := rand.New(rand.NewPCG(1, 73))
	hidden := true
	flags := map[[2]int]bool{}
	for step := range 120 {
		a, m := 1+rng.IntN(3), 1+rng.IntN(n+7)
		flags[[2]int{a, m}] = true
		statsExec(t, r.state, "INSERT OR IGNORE INTO read_messages VALUES (?,?)", a, m)
		if step%9 == 0 {
			hidden = !hidden
			if hidden {
				statsExec(t, r.state, "INSERT INTO vault_aliases VALUES (2,1,'two@example.test','私密',8)")
			} else {
				statsExec(t, r.state, "DELETE FROM vault_aliases")
			}
		}
		if step == 20 {
			statsExec(t, r.archive, "DELETE FROM alias_messages WHERE alias_id=1 AND message_id=1")
		}
		want := map[string]MailCount{}
		for id := 1; id <= n; id++ {
			if step >= 20 && id == 1 {
				continue
			}
			entry := want[first]
			entry.Total++
			if !flags[[2]int{1, id}] {
				entry.Unread++
			}
			want[first] = entry
		}
		if !hidden {
			want["two@example.test"] = MailCount{Total: 1, Unread: 1}
			if flags[[2]int{2, 1}] {
				want["two@example.test"] = MailCount{Total: 1}
			}
		}
		filter := " , "
		if step%3 == 1 {
			filter = "  " + mailBox + "," + first
			delete(want, "two@example.test")
		}
		got, err := r.Unread(t.Context(), filter)
		if err != nil || !maps.Equal(got.Summary, want) {
			t.Fatalf("step %d: %+v %v, want %+v", step, got, err, want)
		}
		clear(got.Summary)
	}
	statsExec(t, r.state, "DROP TABLE read_messages")
	if _, err := r.Unread(t.Context(), ""); err == nil {
		t.Fatal("unavailable read state must not return a stale aggregate")
	}
}

// Compare every hour of a UTC+8 day against calendar arithmetic, including a
// year change, a duplicated delivery, and the two edges of the seven-day range.
func TestTrendTimePartition(t *testing.T) {
	r, _ := statsFixture(t, 171)
	base := time.Date(2026, 1, 1, 0, 0, 0, 0, viewerZone)
	times := []time.Time{base, base.Add(-144*time.Hour - time.Nanosecond), base.Add(-144 * time.Hour)}
	for i := -144; i < 24; i++ {
		times = append(times, base.Add(time.Duration(i)*time.Hour+time.Nanosecond))
	}
	for i, when := range times {
		statsExec(t, r.archive, "UPDATE archived_messages SET internal_date=? WHERE id=?", when.UnixNano(), i+1)
	}
	statsExec(t, r.archive, "DELETE FROM alias_messages WHERE message_id=6")
	for hour := range 24 {
		for _, delta := range []time.Duration{0, time.Nanosecond} {
			now := base.Add(time.Duration(hour)*time.Hour + delta)
			want := TrendResult{AsOf: now.Unix()}
			for i, when := range times {
				if i == 5 || when.After(now) {
					continue
				}
				day := int(when.Sub(base.Add(-144*time.Hour)).Hours() / 24)
				if !when.Before(base.Add(-144 * time.Hour)) {
					want.Daily[day]++
				}
				ago := int(now.Truncate(time.Hour).Sub(when.Truncate(time.Hour)).Hours())
				if ago < 24 {
					want.Hourly[23-ago]++
				}
			}
			got, err := r.trendAt(t.Context(), now.UnixNano())
			if err != nil || got != want {
				t.Fatalf("%v: %+v %v, want %+v", now, got, err, want)
			}
		}
	}
}

func TestArrivalWindowRevalidation(t *testing.T) {
	r, root := statsFixture(t, 62)
	if err := os.WriteFile(filepath.Join(root, "ok.eml"), []byte("Content-Type: text/plain; charset=utf-8\r\n\r\n確認碼：583924"), 0600); err != nil {
		t.Fatal(err)
	}
	now := time.Now().UnixNano()
	statsExec(t, r.archive, "UPDATE archived_messages SET content_state='available',content_path='ok.eml',created_at=?", now)
	statsExec(t, r.archive, "UPDATE archived_messages SET content_path='missing.eml' WHERE id>53")
	statsExec(t, r.archive, "UPDATE archived_messages SET created_at=? WHERE id=52", now+1)
	statsExec(t, r.archive, "UPDATE archived_messages SET created_at=? WHERE id=53", now-recentWindow)
	for _, n := range []int{51, 50, 49} {
		statsExec(t, r.archive, "DELETE FROM alias_messages WHERE message_id>?", n)
		got, err := r.recentAt(t.Context(), 0, 0, func() int64 { return now })
		if err != nil || got.More != (n+1 > 50) || len(got.Items) != min(n+1, 50) {
			t.Fatalf("length %d: count %d, more %v, err %v", n, len(got.Items), got.More, err)
		}
		if got.Items[0].MessageID != int64(n) || got.Items[0].OTP != "583924" {
			t.Fatalf("wrong DTO for %d", n)
		}
		if n == 49 && (!got.Items[48].Vaulted || got.Items[48].Note != "自用" || got.Items[49].Vaulted) {
			t.Fatal("incorrect vault identity on tie")
		}
	}
	// Simulate a write or window expiry between MIME extraction and copy.
	for i, q := range []string{"UPDATE aliases SET label='new' WHERE id=2", "UPDATE vault_aliases SET note='changed'", "UPDATE alias_messages SET otp='552133' WHERE alias_id=2", ""} {
		calls := 0
		got, err := r.recentAt(t.Context(), 2, 1, func() int64 {
			calls++
			if calls == 2 && q != "" {
				db := r.archive
				if i == 1 {
					db = r.state
				}
				statsExec(t, db, q)
			}
			if i == 3 && calls > 1 {
				return now + recentWindow
			}
			return now
		})
		if err != nil || len(got.Items) != 0 {
			t.Fatalf("mutation %d was not rejected: %v", i, err)
		}
	}
	statsExec(t, r.archive, "UPDATE archived_messages SET content_path='missing.eml' WHERE id=1")
	for _, c := range []struct{ a, m, status int64 }{{2, 1, 503}, {2, 0, 400}, {0, 1, 400}, {-1, 1, 400}} {
		_, err := r.recentAt(t.Context(), c.a, c.m, func() int64 { return now })
		var e *inbox.Error
		if !errors.As(err, &e) || int64(e.Status) != c.status {
			t.Fatalf("case %v: %v", c, err)
		}
	}
}

func TestArrivalScanThroughMissingFiles(t *testing.T) {
	r, root := statsFixture(t, 120)
	if err := os.WriteFile(filepath.Join(root, "ok.eml"), []byte("Subject: sample\r\n\r\nText"), 0600); err != nil {
		t.Fatal(err)
	}
	now := time.Now().UnixNano()
	statsExec(t, r.archive, "UPDATE archived_messages SET content_state='available',content_path='ok.eml',created_at=?", now)
	statsExec(t, r.archive, "UPDATE archived_messages SET content_path='missing.eml' WHERE id>52")
	got, err := r.recentAt(t.Context(), 0, 0, func() int64 { return now })
	if err != nil || !got.More || !got.Retry || len(got.Items) != 50 || got.Items[0].MessageID != 52 {
		t.Fatalf("wrong missing-file recovery: %d items, %v", len(got.Items), err)
	}
	statsExec(t, r.state, "UPDATE vault_aliases SET address='moved'")
	if _, err := r.recentAt(t.Context(), 2, 1, func() int64 { return now }); err == nil {
		t.Fatal("accepted moved vault alias")
	}
}

func TestStatsGateCancellation(t *testing.T) {
	var g serialGate
	if err := g.lock(t.Context()); err != nil {
		t.Fatal(err)
	}
	defer g.unlock()
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if !errors.Is(g.lock(ctx), context.Canceled) {
		t.Fatal("waiting request did not detach")
	}
}

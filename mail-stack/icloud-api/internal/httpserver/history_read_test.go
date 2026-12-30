package httpserver

import (
	"icloud-api/internal/inbox"
	"icloud-api/internal/viewer"
	"sync/atomic"
	"testing"
)

func TestHistoryRead(t *testing.T) {
	l := newLab79(t, 510)
	viewer79SQL(t, l.db, "UPDATE aliases SET api_key_hash=sha256(int8send(id))")
	endpoint := l.mail + "/inbox/mark-all-read"
	get := func(path string) []byte { return l.request(t, "GET", l.mail+path, nil, 200) }
	page := contract79JSON[inbox.Page](t, get("/inbox?limit=30"))
	if page.NextCursor == nil || page.FirstCursor == nil {
		t.Fatal("missing page bounds")
	}
	var wakes atomic.Int64
	l.srv.SetSeenNotifier(func() { wakes.Add(1) })
	apply := func(scope string, account int64, search string) historyReceipt {
		t.Helper()
		return contract79JSON[historyReceipt](t, l.request(t, "POST", endpoint, historySelection{
			Scope: scope, Account: &account, Search: &search, First: *page.FirstCursor, Notices: []string{"5:5", "1:1", "2:2", "1:511"},
		}, 200))
	}
	for _, bad := range []any{
		map[string]any{"scope": "all", "first_cursor": *page.FirstCursor},
		map[string]any{"scope": "all", "account_id": 0, "q": "", "first_cursor": *page.NextCursor},
		map[string]any{"scope": "other", "account_id": 0, "q": "", "first_cursor": *page.FirstCursor},
		map[string]any{"scope": "all", "account_id": 0, "q": "", "first_cursor": *page.FirstCursor, "limit": 30},
	} {
		l.request(t, "POST", endpoint, bad, 422)
	}
	saved := l.csrf
	l.csrf = ""
	l.request(t, "POST", endpoint, nil, 403)
	l.csrf = saved
	// Same alias, later arrival, plus two aliases sharing an archive message.
	viewer79SQL(t, l.db, `INSERT INTO archived_messages(id,account_id,uid_validity,upstream_uid,created_at,internal_date,subject,from_json,synced_at)
 SELECT 511,1,1,511,created_at+1000,internal_date,subject,from_json,synced_at FROM archived_messages WHERE id=510;
 INSERT INTO alias_messages(alias_id,message_id,mailbox_uid,created_at) SELECT 1,511,4,created_at FROM archived_messages WHERE id=511;
 INSERT INTO alias_messages(alias_id,message_id,mailbox_uid,created_at) SELECT 31,1,4,created_at FROM archived_messages WHERE id=1;`)
	counts := func() viewer.UnreadResult { return contract79JSON[viewer.UnreadResult](t, get("/unread")) }
	before := counts()
	if before.Summary["box1@example.test"].Unread != 4 {
		t.Fatal("bad fixture")
	}
	// Failure part-way through the second batch rolls back flags and queued work.
	viewer79SQL(t, l.state, `CREATE TRIGGER fail_batch BEFORE INSERT ON read_messages WHEN new.message_id=1 BEGIN SELECT RAISE(ABORT,'failed'); END`)
	l.request(t, "POST", endpoint, map[string]any{"scope": "all", "account_id": 0, "q": "", "first_cursor": *page.FirstCursor}, 503)
	contract79Check(t, l.state, "SELECT count(*) FROM read_messages", int64(2))
	contract79Check(t, l.db, "SELECT count(*) FROM imap_seen_tasks", int64(0))
	viewer79SQL(t, l.state, "DROP TRIGGER fail_batch")
	first := apply("external", 1, "BoX1@")
	if first.Changed != 3 || first.Queued != 3 || len(first.Notices) != 1 || first.Notices[0] != "1:1" {
		t.Fatalf("scoped %v", first)
	}
	if counts().Summary["box1@example.test"].Unread != 1 {
		t.Fatal("later delivery changed or unread cache stale")
	}
	contract79Check(t, l.state, "SELECT count(*) FROM read_messages WHERE alias_id=31 AND message_id=1", int64(0))
	if repeat := apply("external", 1, "BoX1@"); repeat.Changed != 0 || repeat.Queued != 0 || wakes.Load() != 1 {
		t.Fatalf("repeat %v", repeat)
	}
	vault := apply("vault", 5, "box5@")
	if vault.Changed != 3 || len(vault.Notices) != 1 || vault.Notices[0] != "5:5" {
		t.Fatalf("vault %v", vault)
	}
	folder := contract79JSON[struct{ Items []struct{ Unread int } }](t, get("/vault?account_id=5&query=box5@"))
	if len(folder.Items) != 1 || folder.Items[0].Unread != 0 {
		t.Fatal("vault count did not reconcile")
	}
	if apply("external", 1, "box2@").Changed != 0 {
		t.Fatal("wrong account")
	}
	rest := apply("all", 0, "")
	if rest.Changed != 503 || rest.Queued != 502 || wakes.Load() != 3 {
		t.Fatalf("all pages %v, wakes %d", rest, wakes.Load())
	}
	unread := contract79JSON[inbox.Page](t, get("/inbox?state=unread"))
	if len(unread.Items) != 1 || unread.Items[0].ID != 511 {
		t.Fatal("unread history crossed cursor or omitted pages")
	}
	contract79Check(t, l.db, "SELECT count(*) FROM imap_seen_tasks", int64(508))
	contract79Check(t, l.db, "SELECT count(*) FROM imap_seen_tasks WHERE uid=511", int64(0))
	contract79Check(t, l.db, "SELECT count(*) FROM consumed_messages", int64(0))
}

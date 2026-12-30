package viewer

import (
	"fmt"
	"testing"
)

// Cross both SQLite recipient batches and archive pair batches. Every mailbox
// shares a message ID and has an obsolete marker that must not reduce its total.
func TestReadMarkerBatches85(t *testing.T) {
	r, _ := statsFixture(t, 5)
	statsExec(t, r.archive, `WITH RECURSIVE ids(i) AS (SELECT 4 UNION ALL SELECT i+1 FROM ids WHERE i<1028)
		INSERT INTO aliases(id,account_id,address,api_key_hash,api_key_prefix,created_at,updated_at)
		SELECT i,1,'box'||i||'@example.test',CAST('alias-'||i AS blob),'t',1,1 FROM ids;
		INSERT INTO alias_messages(alias_id,message_id,mailbox_uid,created_at)
		SELECT a.id,m.id,m.id,1 FROM aliases a CROSS JOIN archived_messages m WHERE a.id>=4`)
	statsExec(t, r.state, `WITH RECURSIVE ids(i) AS (SELECT 4 UNION ALL SELECT i+1 FROM ids WHERE i<1028)
		INSERT INTO read_messages SELECT i,column1 FROM ids CROSS JOIN (VALUES (1),(2),(3),(4),(999));
		INSERT INTO read_messages VALUES(2,1),(9999,5)`)
	got, err := r.Unread(t.Context(), "")
	if err != nil || len(got.Summary) != 1026 {
		t.Fatalf("aliases=%d err=%v", len(got.Summary), err)
	}
	for i := 4; i <= 1028; i++ {
		address := fmt.Sprintf("box%d@example.test", i)
		if c := got.Summary[address]; c != (MailCount{Total: 5, Unread: 1}) {
			t.Fatalf("alias %d: %+v", i, c)
		}
	}
	if c := got.Summary["box+one@example.test"]; c != (MailCount{Total: 5, Unread: 5}) {
		t.Fatalf("unrelated recipient: %+v", c)
	}
}

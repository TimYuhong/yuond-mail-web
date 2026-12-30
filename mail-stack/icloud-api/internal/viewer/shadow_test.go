package viewer

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"slices"
	"testing"
)

// Both writers are confined to separate :memory: stores. The Go callback
// exists only in this test and receives the reader's resolved delivery.
func TestShadowReadMarks(t *testing.T) {
	if os.Getenv("YUOND_VIEWER_ORACLE") != "1" {
		t.Skip("opt-in comparison with Python ReadStateStore")
	}
	cmd := exec.CommandContext(t.Context(), "python3", "-B", "../../../../tests/console-v72-shadow.py")
	cmd.Stderr = os.Stderr
	raw, err := cmd.Output()
	if err != nil {
		t.Fatal(err)
	}
	var steps []struct {
		Op                     string
		Alias, Message, Second int64
		Rows                   [][3]int64
	}
	if err := json.Unmarshal(raw, &steps); err != nil {
		t.Fatal(err)
	}
	if len(steps) != 264 {
		t.Fatal("incomplete read-state sequence")
	}
	r, _ := messageFixture(t, 3)
	statsExec(t, r.state, `
        DELETE FROM read_messages;
        ALTER TABLE read_messages ADD COLUMN read_at INTEGER NOT NULL DEFAULT 0;
        INSERT INTO alias_messages(alias_id,message_id,mailbox_uid,created_at)
          VALUES (2,2,2,1),(2,3,3,1);`)
	ctx := t.Context()
	for i, s := range steps {
		address := []string{"", mailBox, "two@example.test"}[s.Alias]
		calls := 0
		mark := func(ctx context.Context, a, m int64, _ string) error {
			calls++
			if a != s.Alias || m != s.Message {
				t.Fatalf("step %d marked a different delivery", i)
			}
			_, err := r.state.ExecContext(ctx, `INSERT INTO read_messages(alias_id,message_id,read_at)
                VALUES(?,?,?) ON CONFLICT(alias_id,message_id) DO NOTHING`, a, m, s.Second)
			return err
		}
		switch s.Op {
		case "preview", "open":
			_, err = r.Detail(ctx, address, s.Message, "/admin", s.Op == "preview", mark)
		case "html":
			_, err = r.HTML(ctx, address, s.Message, mark)
		case "unread":
			_, err = r.state.ExecContext(ctx, "DELETE FROM read_messages WHERE alias_id=? AND message_id=?", s.Alias, s.Message)
		default:
			t.Fatal("unknown shadow operation")
		}
		if err != nil {
			t.Fatalf("step %d: %v", i, err)
		}
		if (s.Op == "open" || s.Op == "html") != (calls == 1) || calls > 1 {
			t.Fatalf("step %d: %s triggered %d writes", i, s.Op, calls)
		}
		rows, err := r.state.QueryContext(ctx, "SELECT alias_id,message_id,read_at FROM read_messages ORDER BY alias_id,message_id")
		if err != nil {
			t.Fatal(err)
		}
		var got [][3]int64
		for rows.Next() {
			var row [3]int64
			if err := rows.Scan(&row[0], &row[1], &row[2]); err != nil {
				rows.Close()
				t.Fatal(err)
			}
			got = append(got, row)
		}
		if err := rows.Err(); err != nil {
			t.Fatal(err)
		}
		if !slices.Equal(got, s.Rows) {
			t.Fatalf("step %d %s: got %v, want %v", i, s.Op, got, s.Rows)
		}
	}
	t.Logf("matched %d complete read-state snapshots including first-read timestamps", len(steps))
}

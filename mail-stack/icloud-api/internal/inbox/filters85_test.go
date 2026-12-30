package inbox

import (
	"slices"
	"testing"
)

func TestVaultReadLookahead85(t *testing.T) {
	r, writer := fixture(t)
	seed(t, r, smallSet+1)
	execSQL(t, r.archive, "INSERT INTO alias_messages SELECT 2,id,id,'',1 FROM archived_messages")
	execSQL(t, writer, `WITH RECURSIVE ids(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM ids WHERE i<?)
		INSERT INTO read_messages SELECT 1,i,1 FROM ids`, smallSet+1)
	q := Query{Scope: "vault", State: "read", Limit: 1}
	hints := func(wantEmpty bool) selection {
		t.Helper()
		s, empty, err := r.filters(t.Context(), q)
		if err != nil || empty != wantEmpty {
			t.Fatalf("empty=%v, err=%v", empty, err)
		}
		return s
	}
	hints(true)
	execSQL(t, writer, `WITH RECURSIVE ids(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM ids WHERE i<?)
		INSERT INTO read_messages SELECT 2,i,1 FROM ids`, smallSet)
	s := hints(false)
	if len(s.pairs) != smallSet || len(s.aliases) != 0 || s.pairs[0] != (pair{2, 1}) {
		t.Fatal("external flags displaced complete vault pairs")
	}
	expect(t, page(t, r, q), pair{2, smallSet})

	// One more vault flag makes this a partial set. The archive fallback
	// must still return the newest delivery, beyond the first 256 keys.
	execSQL(t, writer, "INSERT INTO read_messages VALUES(2,?,1)", smallSet+1)
	s = hints(false)
	if len(s.pairs) != 0 || !slices.Equal(s.aliases, []int64{2}) {
		t.Fatal("used partial pairs or lost the complete recipient set")
	}
	first := page(t, r, q)
	expect(t, first, pair{2, smallSet + 1})
	if first.NextCursor == nil {
		t.Fatal("missing next page")
	}
	q.Cursor = *first.NextCursor
	expect(t, page(t, r, q), pair{2, smallSet})
}

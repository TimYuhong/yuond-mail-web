package httpserver

import (
	"bytes"
	"context"
	"database/sql"
	"testing"

	"icloud-api/internal/domain"
)

// For any sequence of delivered (alias,message) marks, the persisted set
// equals the last action per pair, and unrelated recipients are unchanged.
func FuzzViewerFlags(f *testing.F) {
	f.Add([]byte{0, 0, 16, 128, 128, 16, 0, 144, 127, 255})
	f.Add([]byte{1, 1, 1, 129, 2, 2, 2, 255})
	f.Fuzz(func(t *testing.T, operations []byte) {
		db, e := sql.Open("sqlite", ":memory:")
		if e != nil {
			t.Fatal(e)
		}
		defer db.Close()
		db.SetMaxOpenConns(1)
		if _, e = db.Exec("CREATE TABLE read_messages(alias_id INTEGER,message_id INTEGER,read_at INTEGER,PRIMARY KEY(alias_id,message_id))"); e != nil {
			t.Fatal(e)
		}
		s := Server{next: &nextService{state: db}}
		type pair struct{ alias, message int64 }
		model := map[pair]bool{}
		for _, op := range operations[:min(len(operations), 128)] {
			p := pair{int64(op>>4&7) + 1, int64(op&15) + 1}
			unread := op&128 != 0
			changed, e := s.updateFlags(t.Context(), p.alias, []int64{p.message, p.message}, unread)
			if e != nil || changed != (model[p] == unread) {
				t.Fatalf("idempotence %v changed=%t err=%v", p, changed, e)
			}
			if unread {
				delete(model, p)
			} else {
				model[p] = true
			}
		}
		rows, e := db.Query("SELECT alias_id,message_id FROM read_messages")
		if e != nil {
			t.Fatal(e)
		}
		defer rows.Close()
		for rows.Next() {
			var p pair
			if e := rows.Scan(&p.alias, &p.message); e != nil || !model[p] {
				t.Fatalf("unexpected key %v %v", p, e)
			}
			delete(model, p)
		}
		if rows.Err() != nil || len(model) != 0 {
			t.Fatal("lost read marker")
		}
	})
}

func TestOwnerLinkAtomicity(t *testing.T) {
	db, e := sql.Open("sqlite", ":memory:")
	if e != nil {
		t.Fatal(e)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	if _, e = db.Exec("CREATE TABLE short_links(code TEXT PRIMARY KEY,alias_id INTEGER,api_key_hash_hex TEXT,created_at INTEGER,UNIQUE(alias_id,api_key_hash_hex))"); e != nil {
		t.Fatal(e)
	}
	n := nextService{state: db}
	a := domain.Alias{ID: 7, APIKeyHash: bytes.Repeat([]byte{1}, 32)}
	if _, e = n.issueLinks(t.Context(), []domain.Alias{a, {ID: 9}}); e == nil {
		t.Fatal("accepted invalid credential")
	}
	var count int
	if e = db.QueryRow("SELECT count(*) FROM short_links").Scan(&count); e != nil || count != 0 {
		t.Fatal("partial batch")
	}
	const workers = 24
	codes := make(chan string, workers)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	for range workers {
		go func() {
			m, e := n.issueLinks(ctx, []domain.Alias{a})
			if e != nil {
				codes <- ""
				return
			}
			codes <- m[a.ID]
		}()
	}
	first := <-codes
	if !linkPattern.MatchString(first) {
		t.Fatal("invalid link")
	}
	for i := 1; i < workers; i++ {
		if <-codes != first {
			t.Fatal("duplicate code generation")
		}
	}
	a.APIKeyHash[0]++
	second, e := n.issueLinks(ctx, []domain.Alias{a})
	if e != nil || second[a.ID] == first {
		t.Fatal("stale link reused")
	}
}

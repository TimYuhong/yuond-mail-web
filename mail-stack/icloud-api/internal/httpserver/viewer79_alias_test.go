package httpserver

import (
	"encoding/json"
	"fmt"
	"maps"
	"net/url"
	"slices"
	"strings"
	"testing"
)

// Compare the real paged, authenticated API with a full-list reference model.
// The upstream boundary was 500. Zero-padding preserves the same ordinal
// position of the late unread delivery after address ordering moved into SQL.
type viewer79Alias struct {
	ID             int
	Account        int `json:"account_id"`
	Address, Label string
	Enabled        bool
	Unread         int
}

func viewer79Aliases(t *testing.T, l *lab79, n int) []viewer79Alias {
	t.Helper()
	viewer79SQL(t, l.db, "TRUNCATE aliases, archived_messages CASCADE")
	viewer79SQL(t, l.db, `INSERT INTO aliases(id,account_id,address,label,api_key_hash,api_key_prefix,mailbox_uid_next,created_at,updated_at)
 SELECT i,1+(i-1)%4,'alias'||lpad(i::text,4,'0')||'@example.com','alias label '||i,sha256(int8send(i::bigint)),'unused',3,1,1 FROM generate_series(1,$1::int) i`, n)
	viewer79SQL(t, l.db, `INSERT INTO archived_messages(id,account_id,uid_validity,upstream_uid,created_at,internal_date,synced_at)
 SELECT id*2,account_id,1,id*2,1,1,1 FROM aliases WHERE id%7=0 OR id=501
 UNION ALL SELECT id*2+1,account_id,1,id*2+1,1,1,1 FROM aliases WHERE id%7=0;
 INSERT INTO alias_messages(alias_id,message_id,mailbox_uid,created_at)
 SELECT id/2,id,id%2+1,1 FROM archived_messages`)
	tx, err := l.state.Begin()
	labMust79(t, err)
	defer tx.Rollback()
	_, err = tx.Exec("DELETE FROM vault_aliases;DELETE FROM read_messages")
	labMust79(t, err)
	var rows []viewer79Alias
	for i := 1; i <= n; i++ {
		row := viewer79Alias{ID: i, Account: 1 + (i-1)%4, Address: fmt.Sprintf("alias%04d@example.com", i), Label: fmt.Sprintf("alias label %d", i), Enabled: true}
		if i%13 == 3 {
			_, err = tx.Exec("INSERT INTO vault_aliases(alias_id,address,account_id,note,created_at) VALUES(?,?,?,'private',1)", i, row.Address, row.Account)
			labMust79(t, err)
		}
		switch {
		case i%21 == 0:
			_, err = tx.Exec("INSERT INTO read_messages VALUES(?,?,1)", i, i*2)
			labMust79(t, err)
			row.Unread = 1
		case i%7 == 0:
			row.Unread = 2
		case i == 501:
			row.Unread = 1
		}
		rows = append(rows, row)
	}
	labMust79(t, tx.Commit())
	return rows
}

func TestViewer79AliasFilters(t *testing.T) {
	l := newLab79(t, 1)
	viewer79SQL(t, l.db, `UPDATE accounts SET email=' CUSTOM@one.test ' WHERE id=1;
 UPDATE accounts SET imap_username=' InBoX@three.test ' WHERE id=3;
 ALTER TABLE alias_messages DISABLE TRIGGER mail_events_after_row`)
	pages, lists, counterexamples := 0, 0, 0
	for _, modern := range []bool{false, true} {
		if modern {
			viewer79SQL(t, l.db, `ALTER TABLE accounts ADD COLUMN mailbox_type text;
    UPDATE accounts SET mailbox_type=' Custom ' WHERE id=4;
    ALTER TABLE alias_messages ENABLE TRIGGER mail_events_after_row`)
		}
		for _, n := range []int{0, 1, 499, 500, 501, 1003} {
			rows := viewer79Aliases(t, l, n)
			for _, scope := range []struct {
				account int
				query   string
			}{{}, {0, "LaBeL 50"}, {4, ""}, {2, "missing"}} {
				var all []viewer79Alias
				groups := map[string][]viewer79Alias{"all": {}, "custom": {}, "icloud": {}, "unread": {}}
				for _, r := range rows {
					if (scope.account != 0 && scope.account != r.Account) || !strings.Contains(r.Label, strings.ToLower(scope.query)) {
						continue
					}
					all = append(all, r)
					if r.ID%13 == 3 {
						continue
					}
					groups["all"] = append(groups["all"], r)
					typ := "icloud"
					if r.Account == 1 || r.Account == 3 || modern && r.Account == 4 {
						typ = "custom"
					}
					groups[typ] = append(groups[typ], r)
					if r.Unread > 0 {
						groups["unread"] = append(groups["unread"], r)
					}
				}
				counts := map[string]int{}
				for k, v := range groups {
					counts[k] = len(v)
				}
				for mode, want := range groups {
					var joined []viewer79Alias
					check := func(offset, limit int) {
						t.Helper()
						query := url.Values{"filter": {mode}, "offset": {fmt.Sprint(offset)}, "limit": {fmt.Sprint(limit)}}
						if scope.account != 0 {
							query.Set("account_id", fmt.Sprint(scope.account))
						}
						if scope.query != "" {
							query.Set("query", scope.query)
						}
						body, _ := viewer79Read(t, l.client, l.base+l.api+"/aliases?"+query.Encode(), 200)
						var res struct {
							Data struct {
								Items      []viewer79Alias
								Counts     map[string]int
								Pagination struct {
									Limit, Offset, Total int
									More                 bool `json:"has_more"`
								}
							}
						}
						labMust79(t, json.Unmarshal(body, &res))
						data := res.Data
						p := data.Pagination
						expected := want[min(offset, len(want)):min(offset+limit, len(want))]
						if data.Items == nil || !slices.Equal(data.Items, expected) || !maps.Equal(data.Counts, counts) || p.Limit != limit || p.Offset != offset || p.Total != len(want) || p.More != (offset+limit < len(want)) {
							t.Fatalf("modern=%v n=%d scope=%v %s %d:%d counts=%v want=%v rows=%d want=%d pagination=%v", modern, n, scope, mode, offset, limit, data.Counts, counts, len(data.Items), len(expected), p)
						}
						if limit == 127 {
							joined = append(joined, data.Items...)
						}
						var premature []viewer79Alias
						for _, r := range all[min(offset, len(all)):min(offset+limit, len(all))] {
							if slices.Contains(want, r) {
								premature = append(premature, r)
							}
						}
						if !slices.Equal(premature, expected) {
							counterexamples++
						}
						pages++
					}
					for offset := 0; offset < max(1, len(want)); offset += 127 {
						check(offset, 127)
					}
					check(1, 2)
					check(499, 3)
					check(len(want), 1)
					if !slices.Equal(joined, want) {
						t.Fatal("missing or duplicated aliases across page boundary")
					}
					lists++
				}
			}
		}
	}
	t.Logf("2 schemas, %d pages, %d complete lists, %d page-before-filter counterexamples", pages, lists, counterexamples)
	if pages != 830 || lists != 192 || counterexamples != 208 {
		t.Fatal("alias coverage changed")
	}
}

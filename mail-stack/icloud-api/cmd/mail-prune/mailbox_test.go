package main

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"math"
	"net"
	"strings"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"
)

type peer struct {
	plain, noUV          bool
	matches, fail, after string
}

func (s peer) run(t *testing.T, p policy, verify evidence) (outcome, error, string) {
	t.Helper()
	local, remote := net.Pipe()
	done := make(chan string, 1)
	go func() {
		defer remote.Close()
		_ = remote.SetDeadline(time.Now().Add(4 * time.Second))
		caps := "IMAP4rev1"
		if !s.plain {
			caps += " UIDPLUS"
		}
		fmt.Fprintf(remote, "* PREAUTH [CAPABILITY %s] test\r\n", caps)
		var wire strings.Builder
		scanner := bufio.NewScanner(remote)
		for scanner.Scan() {
			tag, cmd, _ := strings.Cut(scanner.Text(), " ")
			wire.WriteString(cmd + "\n")
			if s.fail != "" && strings.HasPrefix(cmd, s.fail) {
				fmt.Fprintf(remote, "%s NO synthetic rejection\r\n", tag)
				continue
			}
			switch {
			case cmd == "CAPABILITY":
				fmt.Fprintf(remote, "* CAPABILITY %s\r\n", caps)
			case strings.HasPrefix(cmd, "SELECT "), strings.HasPrefix(cmd, "EXAMINE "):
				fmt.Fprint(remote, "* 6 EXISTS\r\n")
				if !s.noUV {
					fmt.Fprint(remote, "* OK [UIDVALIDITY 42] stable\r\n")
				}
			case strings.HasPrefix(cmd, "UID SEARCH BEFORE "):
				fmt.Fprintf(remote, "* SEARCH%s\r\n", s.matches)
			case strings.HasPrefix(cmd, "UID SEARCH UID "):
				fmt.Fprintf(remote, "* SEARCH%s\r\n", s.after)
			case strings.HasPrefix(cmd, "LIST "), strings.HasPrefix(cmd, "UID STORE "):
			case strings.HasPrefix(cmd, "UID EXPUNGE "):
				fmt.Fprint(remote, "* 1 EXPUNGE\r\n")
			default:
				t.Errorf("unexpected command %q", cmd)
			}
			fmt.Fprintf(remote, "%s OK success\r\n", tag)
		}
		done <- wire.String()
	}()
	c := imapclient.New(exactConn{local}, nil)
	if err := c.WaitGreeting(); err != nil {
		t.Fatal(err)
	}
	result, err := prune(t.Context(), c, p, verify)
	c.Close()
	return result, err, <-done
}

var sample = policy{batch: 2, before: time.Date(2025, time.December, 13, 0, 0, 0, 0, time.UTC)}

func fixed(_ context.Context, uv uint32, ids []imap.UID) (proof, error) {
	if uv != 42 || len(ids) > 2 {
		return proof{}, errProof
	}
	return proof{cursor: 5, blocked: map[imap.UID]bool{2: true}, archived: map[imap.UID]bool{1: true, 2: true, 3: true, 5: true, 6: true}}, nil
}

func TestIMAP(t *testing.T) {
	s := peer{matches: " 1 2 3 4 5 6"}
	got, err, wire := s.run(t, sample, fixed)
	if err != nil || got.matched != 3 || got.deleted != 3 || got.retained != 3 || !strings.Contains(wire, "UID SEARCH BEFORE \"13-Dec-2025\"\n") {
		t.Fatalf("%+v %v\n%s", got, err, wire)
	}
	if strings.Count(wire, "UID STORE ") != 3 || strings.Count(wire, "UID EXPUNGE ") != 3 {
		t.Fatal(wire)
	}
	for _, id := range []string{"1", "3", "5"} {
		if !strings.Contains(wire, "UID STORE "+id+" +FLAGS.SILENT (\\Deleted)\nUID EXPUNGE "+id+"\n") {
			t.Error(wire)
		}
	}
	p := sample
	p.dry = true
	got, err, wire = s.run(t, p, fixed)
	if err != nil || got.deleted != 0 || got.matched != 3 || !strings.Contains(wire, "EXAMINE ") || strings.Contains(wire, "STORE") || strings.Contains(wire, "EXPUNGE") {
		t.Fatalf("%+v %v\n%s", got, err, wire)
	}
}

func TestIMAPFailClosed(t *testing.T) {
	for _, tc := range []struct {
		name                  string
		server                peer
		reject, require, fail bool
	}{
		{"no exact removal", peer{matches: " 1", plain: true}, false, false, false},
		{"cannot list staging", peer{matches: " 1", fail: "LIST"}, false, false, true},
		{"incomplete proof", peer{matches: " 1"}, true, false, true},
		{"UIDPLUS required", peer{matches: " 1", plain: true}, false, true, false},
		{"missing UIDVALIDITY", peer{matches: " 1", noUV: true}, false, false, false},
		{"search error", peer{matches: " 1", fail: "UID SEARCH"}, false, true, true},
		{"empty inbox", peer{}, false, false, false},
		{"unsafe only", peer{matches: " 2 4 6"}, false, false, false},
		{"malformed reply", peer{matches: " 1 broken"}, false, false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p := sample
			p.requirePlus = tc.require
			verify := fixed
			if tc.reject {
				verify = func(context.Context, uint32, []imap.UID) (proof, error) { return proof{}, errProof }
			}
			result, err, wire := tc.server.run(t, p, verify)
			if (err != nil) != tc.fail || result.deleted != 0 || strings.Contains(wire, "STORE") || strings.Contains(wire, "EXPUNGE") {
				t.Fatalf("%+v %v\n%s", result, err, wire)
			}
		})
	}
	for _, cmd := range []string{"UID STORE", "UID EXPUNGE"} {
		result, err, wire := (peer{matches: " 1 3 5", fail: cmd}).run(t, sample, fixed)
		if err == nil || result.deleted != 0 || strings.Count(wire, "UID STORE ") != 1 || cmd == "UID STORE" && strings.Contains(wire, "EXPUNGE") {
			t.Fatalf("%+v %v\n%s", result, err, wire)
		}
	}
	for _, changed := range []string{" 1", " 1 9", " 1 foo"} {
		result, err, wire := (peer{matches: " 1", after: changed}).run(t, sample, fixed)
		if err == nil || result.deleted != 0 || strings.Contains(wire, "\nEXPUNGE") {
			t.Fatalf("post-EXPUNGE verification: %+v %v %s", result, err, wire)
		}
	}
}

func TestUIDBoundary(t *testing.T) {
	var count int
	err := walk(imap.UIDSet{{Start: math.MaxUint32 - 1, Stop: math.MaxUint32}}, func(uid imap.UID) error {
		count++
		if uid == 0 || count > 2 {
			return errProof
		}
		return nil
	})
	if err != nil || count != 2 {
		t.Fatal(count, err)
	}
	if err = walk(imap.UIDSet{{Start: 0, Stop: 1}}, func(imap.UID) error { t.Fatal("wildcard"); return nil }); err == nil {
		t.Fatal("wildcard accepted")
	}
}

func FuzzRetention(f *testing.F) {
	f.Add(uint32(0), []byte{3, 0, 1})
	f.Add(uint32(math.MaxUint32), []byte{1, 2, 0, 2, 3})
	f.Fuzz(func(t *testing.T, cursor uint32, states []byte) {
		if len(states) > 512 {
			return
		}
		p := proof{cursor: imap.UID(cursor), archived: map[imap.UID]bool{}, blocked: map[imap.UID]bool{}}
		ids := make([]imap.UID, len(states))
		for i, state := range states {
			id := imap.UID(i)
			p.archived[id] = state&1 != 0
			p.blocked[id] = state&2 != 0
			ids[i] = id
		}
		var actual imap.UIDSet
		count := 0
		for len(ids) > 0 {
			n := min(len(ids), 1+int(cursor%512))
			part, matched := p.selectBatch(ids[:n])
			actual.AddSet(part)
			count += matched
			ids = ids[n:]
		}
		if actual.Dynamic() || p.permits(0) {
			t.Fatal("wildcard")
		}
		for i := 1; i < len(states); i++ {
			allowed := states[i]%4 == 1 && uint32(i) <= cursor
			if allowed {
				count--
			}
			if actual.Contains(imap.UID(i)) != allowed {
				t.Fatalf("uid=%d cursor=%d state=%d", i, cursor, states[i])
			}
		}
		if count != 0 {
			t.Fatal("miscounted verified UIDs")
		}
	})
}

func TestBlockGlobalExpunge(t *testing.T) {
	for _, op := range []string{"EXPUNGE", "CLOSE", "UID COPY 7 YuondPrune-abc", "COPY 7 archive"} {
		client, peer := net.Pipe()
		_ = client.SetDeadline(time.Now().Add(time.Second))
		n, err := (exactConn{client}).Write([]byte("T20 " + op + "\r\n"))
		if n != 0 || err == nil {
			t.Fatal("unsafe fallback command", op)
		}
		var buf [1]byte
		if n, err := peer.Read(buf[:]); n != 0 || err != io.EOF {
			t.Fatal("connection still usable", op)
		}
		peer.Close()
	}
}

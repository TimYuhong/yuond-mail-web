package mail

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"net"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/emersion/go-imap/v2/imapclient"
	"icloud-api/internal/domain"
)

func TestMaddyReaderScope(t *testing.T) {
	cfg := domain.MaddyCatchall{Host: "maddy", ServerName: "mail.example.test", Port: 993}
	a := domain.Account{ID: 1, IMAPHost: "maddy", IMAPPort: 993, Enabled: true, IMAPUsername: "inbox@example.test", PasswordCiphertext: "fixture"}
	makeKey := func(acct domain.Account, pass string) readerKey {
		_, addr, user, err := accountEndpoint(acct)
		if err != nil {
			t.Fatal(err)
		}
		return maddyReaderKey(acct, cfg, addr, user, pass)
	}
	k := makeKey(a, "a")
	hme := a
	hme.IMAPUsername = "hme1@example.test"
	hme.MailboxType = domain.MailboxTypeICloud
	if other := makeKey(hme, "a"); other.id == 0 || other == k || catchallMailbox(hme, cfg) != "" {
		t.Fatal("HME reader must be isolated from catch-all routing")
	}
	if k.id == 0 || k == makeKey(a, "b") {
		t.Fatal("credential was not part of the reader key")
	}
	for _, mutate := range []func(*domain.Account){
		func(a *domain.Account) { a.ID++ },
		func(a *domain.Account) { a.PasswordCiphertext = "new" },
		func(a *domain.Account) { a.IMAPHost = cfg.ServerName },
		func(a *domain.Account) { a.IMAPUsername = "inbox@other.test" },
		func(a *domain.Account) { a.CreatedAt = time.Now() },
	} {
		b := a
		mutate(&b)
		if k == makeKey(b, "a") {
			t.Fatal("reader would cross an account change")
		}
	}
	for _, mutate := range []func(*domain.Account){
		func(a *domain.Account) { a.IMAPHost = "unrelated.test" },
		func(a *domain.Account) { a.IMAPPort = 1993 },
		func(a *domain.Account) { a.IMAPHost = "imap.mail.me.com" },
		func(a *domain.Account) { a.Enabled = false },
		func(a *domain.Account) { a.PasswordCiphertext = "" },
	} {
		b := a
		mutate(&b)
		if makeKey(b, "a").id != 0 {
			t.Fatal("reader would be shared outside relay scope")
		}
	}
}

func syntheticReader(t *testing.T, id int64) (*archiveReader, net.Conn) {
	t.Helper()
	conn, peer := net.Pipe()
	r := &archiveReader{key: readerKey{id: id}, client: imapclient.New(conn, nil), validity: 17, expires: time.Now().Add(readerMaxAge)}
	t.Cleanup(func() { peer.Close(); r.client.Close() })
	fmt.Fprint(peer, "* PREAUTH [CAPABILITY IMAP4rev1] ready\r\n")
	return r, peer
}

func TestReaderPoolOwnershipExpiryAndCapacity(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := NewFetcher()
		defer f.Close()
		state := &domain.IMAPSyncState{AccountID: 1, UIDValidity: 17}
		r, _ := syntheticReader(t, 1)
		if !f.readers.park(r) {
			t.Fatal("check-in failed")
		}
		time.Sleep(readerMaxIdle - time.Second)
		current := f.readers.take(1, r.key, state)
		if current == nil || f.readers.take(1, r.key, state) != nil {
			t.Fatal("lease was not exclusive")
		}
		if !f.readers.park(current) {
			t.Fatal("check-in failed")
		}
		time.Sleep(2 * time.Second)
		synctest.Wait()
		select {
		case <-r.client.Closed():
			t.Fatal("previous timer closed reused connection")
		default:
		}
		time.Sleep(readerMaxIdle)
		synctest.Wait()
		select {
		case <-r.client.Closed():
		default:
			t.Fatal("idle reader leaked")
		}
		for i := 1; i <= maxParkedReaders+1; i++ {
			x, _ := syntheticReader(t, int64(i))
			if ok := f.readers.park(x); ok != (i <= maxParkedReaders) {
				t.Fatal("unexpected capacity")
			}
		}
		state.UIDValidity++
		if f.readers.take(1, r.key, state) != nil {
			t.Fatal("reused a reader across UIDVALIDITY")
		}
		f.Close()
		if len(f.readers.parked) > 0 || f.readers.park(current) {
			t.Fatal("pool repopulated on shutdown")
		}
	})
}

func TestReaderFreshSnapshotAndStaleConnection(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		r, peer := syntheticReader(t, 1)
		go func() {
			in := bufio.NewReader(peer)
			for _, generation := range []int{17, 18, 0} {
				line, err := in.ReadString('\n')
				tag, verb, _ := strings.Cut(line, " ")
				if err != nil || !strings.HasPrefix(verb, "EXAMINE ") {
					t.Error("expected fresh read-only EXAMINE")
					peer.Close()
					return
				}
				if generation != 0 {
					fmt.Fprintf(peer, "* 1 EXISTS\r\n* OK [UIDVALIDITY %d] generation\r\n* OK [UIDNEXT 6] next\r\n%s OK [READ-ONLY] ready\r\n", generation, tag)
				}
			}
		}()
		box, err := r.examine(t.Context(), "", "", time.Minute)
		if err != nil || box.UIDNext != 6 {
			t.Fatalf("missing snapshot %v, %v", box, err)
		}
		var mismatch *UIDValidityMismatchError
		if _, err = r.examine(t.Context(), "", "", time.Minute); !errors.As(err, &mismatch) {
			t.Fatalf("accepted a replaced mailbox: %v", err)
		}
		start := time.Now()
		if _, err = r.examine(t.Context(), "", "", time.Minute); err == nil || time.Since(start) > time.Second {
			t.Fatal("stale connection probe did not fail quickly")
		}
	})
}

// Kill the cached connection in the middle of EXAMINE. A scratch TCP listener
// accepts and immediately drops the fresh TLS connection. Neither failed read
// may advance the cursor or leak a parked reader.
func TestReaderDisconnectRetriesFromCommittedUID(t *testing.T) {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	port := listener.Addr().(*net.TCPAddr).Port
	redial := make(chan bool, 1)
	go func() {
		conn, err := listener.Accept()
		if err == nil {
			conn.Close()
		}
		redial <- err == nil
	}()
	a := domain.Account{ID: 1, IMAPHost: "127.0.0.1", IMAPPort: port, IMAPUsername: "hme1@example.test", Enabled: true, PasswordCiphertext: "fixture"}
	f := NewFetcher()
	defer f.Close()
	f.MaddyCatchall = domain.MaddyCatchall{Host: a.IMAPHost, ServerName: a.IMAPHost, Port: a.IMAPPort}
	r, peer := syntheticReader(t, a.ID)
	r.key = maddyReaderKey(a, f.MaddyCatchall, listener.Addr().String(), a.IMAPUsername, "test")
	if !f.readers.park(r) {
		t.Fatal("check-in failed")
	}
	examined := make(chan bool, 1)
	go func() {
		line, _ := bufio.NewReader(peer).ReadString('\n')
		examined <- strings.Contains(line, " EXAMINE ")
		peer.Close()
	}()
	ctx, cancel := context.WithTimeout(t.Context(), 4*time.Second)
	defer cancel()
	prev := domain.IMAPSyncState{AccountID: a.ID, UIDValidity: 17, LastUID: 144}
	result, err := f.FetchIncremental(ctx, a, "test", nil, &prev, nil)
	if err == nil || result.State != prev || len(f.readers.parked) > 0 {
		t.Fatal("lost cursor or cached a dead socket")
	}
	for _, checked := range []chan bool{examined, redial} {
		select {
		case ok := <-checked:
			if !ok {
				t.Fatal("expected EXAMINE then a new TLS attempt")
			}
		case <-ctx.Done():
			t.Fatal("missing fallback on broken connection")
		}
	}
}

// Model the interval after EXAMINE.Wait has delivered a fresh UIDNEXT, but
// before go-imap has published its SelectedMailbox pointer. Consuming UID 1
// without performing SEARCH would strand that first delivery permanently.
func TestArchiveFirstUIDBeforeMailboxCache702(t *testing.T) {
	for _, exists := range []uint32{0, 1} {
		r, peer := syntheticReader(t, 1)
		if r.client.Mailbox() != nil {
			t.Fatal("expected an unpublished mailbox")
		}
		if err := peer.SetDeadline(time.Now().Add(3 * time.Second)); err != nil {
			t.Fatal(err)
		}
		go func() {
			line, err := bufio.NewReader(peer).ReadString('\n')
			tag, verb, ok := strings.Cut(line, " ")
			if err != nil || !ok || !strings.HasPrefix(verb, "UID SEARCH ") {
				peer.Close()
				return
			}
			fmt.Fprintf(peer, "* SEARCH 1\r\n%s OK searched\r\n", tag)
		}()
		found, more, through, err := discoverArchiveUIDs(r.client, 0, 1, exists, 64)
		if err != nil || len(found) != 1 || found[0] != 1 || through != 1 || more {
			t.Fatalf("initial discovery exists=%d found=%v through=%d more=%v err=%v", exists, found, through, more, err)
		}
	}
}

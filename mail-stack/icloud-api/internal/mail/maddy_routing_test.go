package mail

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"net"
	"strings"
	"testing"
	"time"

	imapclientv2 "github.com/emersion/go-imap/v2/imapclient"

	"icloud-api/internal/domain"
)

func TestMaddyCatchallRecipientIsolation(t *testing.T) {
	const delivered = "Delivered-To: inbox@example.test\r\n"
	const visible = "To: Test <Alias@EXAMPLE.test>\r\n"
	relay := domain.MaddyCatchall{Host: "maddy", ServerName: "mail.example.test", Port: 993}
	s := NewFetcher().settings()
	s.maddyCatchall = relay
	aliases := map[string][]int64{"alias@example.test": {3}, "other@example.test": {4}, "alias@foreign.test": {5}, "duplicate@example.test": {6, 7}}
	for _, kind := range []string{domain.MailboxTypeCustom, domain.MailboxTypeICloud} {
		account := domain.Account{ID: 1, MailboxType: kind, IMAPHost: "maddy", IMAPPort: 993, IMAPUsername: "inbox@example.test"}
		for _, tt := range []struct {
			name, fields, reason string
		}{
			{"normal SMTP", delivered + visible, ""},
			{"single Cc", delivered + "Cc: alias@example.test\r\n", ""},
			{"matching hints", delivered + "X-Original-To: alias@example.test\r\nOriginal-Recipient: rfc822; Alias@example.test\r\n" + visible, ""},
			{"wrong mailbox", "Delivered-To: inbox@foreign.test\r\n" + visible, domain.GapConflict},
			{"missing delivery", visible, domain.GapConflict},
			{"multiple deliveries", delivered + delivered + visible, domain.GapConflict},
			{"multiple aliases", delivered + visible + "Cc: other@example.test\r\n", domain.GapConflict},
			{"multiple recipients", delivered + "To: alias@example.test, unknown@example.test\r\n", domain.GapConflict},
			{"multiple headers", delivered + visible + visible, domain.GapConflict},
			{"cross-domain even if registered", delivered + "To: alias@foreign.test\r\n", domain.GapConflict},
			{"strong hint conflict", delivered + "X-Original-To: other@example.test\r\n" + visible, domain.GapConflict},
			{"strong hints disagree", delivered + "X-Original-To: alias@example.test\r\nX-Envelope-To: other@example.test\r\n" + visible, domain.GapConflict},
			{"invalid strong header", delivered + "Original-Recipient: alias@example.test\r\n" + visible, domain.GapConflict},
			{"untrusted hint", delivered + "Apparently-To: alias@example.test\r\n", domain.GapConflict},
			{"forged HME", delivered + visible + "X-ICLOUD-HME: p=alias@example.test; f=inbox@example.test; r=to\r\n", domain.GapConflict},
			{"duplicate alias mapping", delivered + "To: duplicate@example.test\r\n", domain.GapConflict},
			{"unregistered", delivered + "To: unknown@example.test\r\n", domain.GapUnmatched},
			{"undisclosed", delivered + "To: undisclosed-recipients:;\r\n", domain.GapUnmatched},
			{"physical only", delivered, domain.GapUnmatched},
			{"invalid header", "not a header\r\n", domain.GapHeader},
		} {
			t.Run(kind+"/"+tt.name, func(t *testing.T) {
				for _, host := range []string{"Maddy", "mail.example.test."} {
					account.IMAPHost = host
					var c archiveCandidate
					got := assignArchiveHeader(&c, []byte(tt.fields+"\r\n"), false, aliases, account, s)
					if got != tt.reason || (tt.reason == "" && (len(c.aliasIDs) != 1 || c.aliasIDs[0] != 3)) || (tt.reason != "" && len(c.aliasIDs) != 0) {
						t.Fatalf("host %s got aliases %v reason %q, want reason %q", host, c.aliasIDs, got, tt.reason)
					}
				}
			})
		}
		var c archiveCandidate
		if got := assignArchiveHeader(&c, []byte(delivered+visible+"\r\n"), true, aliases, account, s); got != domain.GapHeader || len(c.aliasIDs) != 0 {
			t.Fatalf("truncated header: %q %v", got, c.aliasIDs)
		}
		for _, key := range []string{"disabled", "host", "port", "user", "suffix", "unknown type"} {
			acct, cfg := account, s
			switch key {
			case "disabled":
				cfg.maddyCatchall = domain.MaddyCatchall{}
			case "host":
				acct.IMAPHost = "unrelated.test"
			case "port":
				acct.IMAPPort = 994
			case "user":
				acct.IMAPUsername = "other@example.test"
			case "suffix":
				acct.IMAPUsername = "inbox@foreign.test"
			case "unknown type":
				acct.MailboxType = "unknown"
			}
			var candidate archiveCandidate
			if got := assignArchiveHeader(&candidate, []byte(delivered+visible+"\r\n"), false, aliases, acct, cfg); got == "" || len(candidate.aliasIDs) != 0 {
				t.Fatalf("outside relay scope %s: reason %q aliases %v", key, got, candidate.aliasIDs)
			}
		}
	}
}

func TestMaddyCatchallPreservesExternalProviders(t *testing.T) {
	s := NewFetcher().settings()
	s.maddyCatchall = domain.MaddyCatchall{Host: "maddy", ServerName: "mail.example.test", Port: 993}
	account := domain.Account{ID: 1, MailboxType: domain.MailboxTypeCustom, IMAPHost: "external.test", IMAPPort: 993, IMAPUsername: "inbox@example.test"}
	aliases := map[string][]int64{"alias@example.test": {3}}
	check := func(raw string, want int64) {
		t.Helper()
		var c archiveCandidate
		reason := assignArchiveHeader(&c, []byte(raw+"\r\n\r\n"), false, aliases, account, s)
		if reason != "" || want != 0 && (len(c.aliasIDs) != 1 || c.aliasIDs[0] != want) || want == 0 && len(c.aliasIDs) != 0 {
			t.Fatalf("external: reason %q aliases %v want %d", reason, c.aliasIDs, want)
		}
	}
	check("Delivered-To: inbox@example.test\r\nTo: inbox@example.test", 0)
	check("X-Original-To: alias@example.test\r\nDelivered-To: inbox@example.test", 3)
	account.MailboxType = domain.MailboxTypeICloud
	check("X-ICLOUD-HME: p=alias@example.test; f=inbox@example.test; r=to\r\nTo: alias@example.test", 3)
}

func TestCandidateHeaderFetchDoesNotCommitIncompleteResponse(t *testing.T) {
	for _, response := range []string{"", "* 1 FETCH (UID 3)\r\n"} {
		conn, peer := net.Pipe()
		deadline := time.Now().Add(5 * time.Second)
		_ = conn.SetDeadline(deadline)
		_ = peer.SetDeadline(deadline)
		go func() {
			defer peer.Close()
			fmt.Fprint(peer, "* PREAUTH [CAPABILITY IMAP4rev1] ready\r\n")
			line, err := bufio.NewReader(peer).ReadString('\n')
			if err != nil || !strings.Contains(line, "UID FETCH") {
				return
			}
			tag, _, _ := strings.Cut(line, " ")
			fmt.Fprintf(peer, "%s%s OK done\r\n", response, tag)
		}()
		client := imapclientv2.New(conn, nil)
		var gaps []domain.DeliveryGap
		_, err := fetchArchiveCandidateHeaders(client, []uint32{3}, nil, domain.Account{}, NewFetcher().settings(), &gaps)
		client.Close()
		if !errors.Is(err, io.ErrUnexpectedEOF) || len(gaps) != 0 {
			t.Fatalf("response %q got %v, gaps %v, want retryable error", response, err, gaps)
		}
	}
}

func TestArchiveMIMEFailureDisposition(t *testing.T) {
	const malformed = "To: alias@example.test\r\nContent-Type: multipart/mixed\r\n\r\nmissing boundary\r\n"
	for _, tt := range []struct {
		size int64
		want error
	}{
		{int64(len(malformed)), errInvalidArchiveMIME},
		{int64(len(malformed)) + 10, io.ErrUnexpectedEOF},
	} {
		conn, peer := net.Pipe()
		deadline := time.Now().Add(5 * time.Second)
		_ = conn.SetDeadline(deadline)
		_ = peer.SetDeadline(deadline)
		go func() {
			defer peer.Close()
			fmt.Fprint(peer, "* PREAUTH [CAPABILITY IMAP4rev1] ready\r\n")
			line, err := bufio.NewReader(peer).ReadString('\n')
			if err != nil || !strings.Contains(line, "UID FETCH") {
				return
			}
			tag, _, _ := strings.Cut(line, " ")
			fmt.Fprintf(peer, "* 1 FETCH (UID 3 BODY[] {%d}\r\n%s)\r\n%s OK done\r\n", len(malformed), malformed, tag)
		}()
		client := imapclientv2.New(conn, nil)
		settings := NewFetcher().settings()
		settings.archiveTempDir = t.TempDir()
		_, err := fetchArchivedMessage(client, archiveCandidate{uid: 3, rawSize: tt.size}, 1, 1, time.Now().UTC(), settings)
		client.Close()
		if !errors.Is(err, tt.want) {
			t.Fatalf("got %v want %v", err, tt.want)
		}
	}
}

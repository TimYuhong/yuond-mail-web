package main

import (
	"bufio"
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"
	"unicode"

	"icloud-api/internal/opsdb"
	"icloud-api/internal/relay"
)

const defaultLock = "/tmp/maddy-prune.lock"

// A nil verifier denotes an unverified mailbox. It must never be contacted.
type source func(string) (string, evidence, error)
type runner func(context.Context, relay.Config, string, string, policy, evidence) (outcome, error)

func names(raw string) map[string]bool {
	result := map[string]bool{}
	for user := range strings.SplitSeq(raw, ",") {
		if u := strings.ToLower(strings.TrimSpace(user)); u != "" {
			result[u] = true
		}
	}
	return result
}

func inventory(stdin io.Reader, filter string) ([]string, error) {
	selected, seen := names(filter), map[string]bool{}
	var users []string
	s := bufio.NewScanner(stdin)
	for s.Scan() {
		user := strings.ToLower(strings.TrimSpace(s.Text()))
		if user == "" {
			continue
		}
		if strings.Contains(user, ",") || strings.IndexFunc(user, func(r rune) bool { return unicode.IsControl(r) || unicode.IsSpace(r) }) >= 0 {
			return nil, errors.New("malformed mailbox inventory")
		}
		if !seen[user] && (filter == "" || selected[user]) {
			users = append(users, user)
			seen[user] = true
		}
	}
	return users, s.Err()
}

func execute(ctx context.Context, w io.Writer, cfg relay.Config, p policy, users []string, skip map[string]bool, lookup source, run runner) error {
	started := time.Now()
	var matched, deleted, skipped, failed, retained, staged, unmapped, authenticated int
	for i, u := range users {
		label := fmt.Sprintf("mailbox #%d", i+1)
		if err := ctx.Err(); err != nil {
			return err
		}
		if skip[u] {
			skipped++
			fmt.Fprintf(w, "%s: skipped by policy\n", label)
			continue
		}
		pass, verify, err := lookup(u)
		var result outcome
		switch {
		case errors.Is(err, errUnmapped):
			unmapped++
			continue
		case err != nil:
		case verify == nil:
			result.skipped = "unverified or unhealthy"
		case pass == "":
			err = errors.New("missing IMAP password")
		default:
			session, cancel := context.WithTimeout(ctx, 10*time.Minute)
			result, err = run(session, cfg, u, pass, p, verify)
			cancel()
		}
		if errors.Is(err, errStage) {
			staged++
		} else if errors.Is(err, errChanged) {
			result.skipped = errChanged.Error()
			err = nil
		}
		matched += result.matched
		deleted += result.deleted
		retained += result.retained
		if err != nil {
			failed++
			fmt.Fprintf(w, "%s: %v\n", label, err)
			if errors.Is(err, errProof) {
				break
			}
		} else if result.skipped != "" {
			skipped++
			fmt.Fprintf(w, "%s: skipped (%s) deleted=%d\n", label, result.skipped, result.deleted)
		} else {
			authenticated++
			fmt.Fprintf(w, "%s: UIDVALIDITY=%d matched=%d deleted=%d\n", label, result.validity, result.matched, result.deleted)
		}
	}
	fmt.Fprintf(w, "protected: retained=%d staged=%d unmapped=%d authenticated=%d\n", retained, staged, unmapped, authenticated)
	fmt.Fprintf(w, "total: matched=%d deleted=%d elapsed=%.1fs skipped=%d failed=%d dry-run=%t\n", matched, deleted, time.Since(started).Seconds(), skipped, failed, p.dry)
	if failed != 0 {
		return errors.New("prune incomplete")
	}
	return ctx.Err()
}

func cli(ctx context.Context, args []string, stdin io.Reader, w io.Writer) error {
	scheduled := len(args) > 0 && args[0] == "--inventory-stdin"
	if scheduled {
		args = args[1:]
	}
	flags := flag.NewFlagSet("mail-prune [--inventory-stdin]", flag.ContinueOnError)
	flags.SetOutput(w)
	days := flags.Int("days", 3, "retain mail since N days ago (UTC)")
	batch := flags.Int("batch-size", 200, "UIDs per verification/STORE batch, capped at 512")
	dry := flags.Bool("dry-run", false, "use EXAMINE and count only")
	users := flags.String("users", "", "comma separated mailboxes")
	skip := flags.String("skip-users", "", "comma separated exclusions")
	lock := flags.String("lock-file", defaultLock, "direct mode lock file")
	require := flags.Bool("require-uidplus", false, "require UIDPLUS instead of allowing native UID MOVE")
	manifest := flags.String("archived-uids-json", "", "direct mode allowlist, also checked against live archive for writes")
	passwords := flags.String("passwords-json", "", "direct preview passwords (writes use the local account database)")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if flags.NArg() != 0 || *days < 1 || *days > 365000 || *batch < 1 || *lock == "" {
		return errors.New("invalid retention options")
	}
	if scheduled && (*manifest != "" || *passwords != "" || *lock != defaultLock) {
		return errors.New("cannot override scheduled credentials, proof or lock")
	}
	file, err := acquire(*lock)
	if err != nil {
		return err
	}
	if file == nil {
		fmt.Fprintln(w, "prune already running, skipping")
		return nil
	}
	defer file.Close()

	cfg := relay.FromEnv()
	p := policy{before: time.Now().UTC().AddDate(0, 0, -*days), batch: *batch, dry: *dry, requirePlus: *require}
	var target []string
	var lookup source
	if scheduled {
		target, err = inventory(stdin, *users)
		if err != nil {
			return err
		}
		if len(target) == 0 {
			fmt.Fprintln(w, "No Maddy mailboxes found, skipping prune.")
			return nil
		}
	} else {
		if strings.TrimSpace(os.Getenv("MADDY_IMAP_HOST")) == "" {
			cfg.Host = "127.0.0.1"
		}
		raw := *users
		for _, v := range []string{os.Getenv("MADDY_IMAP_USERS"), os.Getenv("MADDY_IMAP_USER"), "inbox@yuond.test"} {
			if strings.TrimSpace(raw) == "" {
				raw = v
			}
		}
		target, err = inventory(strings.NewReader(strings.ReplaceAll(raw, ",", "\n")), "")
		if err != nil {
			return err
		}
		lookup, err = fromFiles(*manifest, *passwords, cfg.Password, p.dry)
		if err != nil {
			return err
		}
	}
	if scheduled || !p.dry {
		conn, err := opsdb.Connect(ctx)
		if err != nil {
			return err
		}
		defer conn.Close(context.Background())
		live, err := discover(ctx, conn, cfg, target)
		if err != nil {
			return err
		}
		if scheduled {
			lookup = live
		} else {
			lookup = restrictToManifest(live, lookup)
		}
	}
	return execute(ctx, w, cfg, p, target, names(*skip), lookup, runMailbox)
}

func main() {
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	if err := cli(ctx, os.Args[1:], os.Stdin, os.Stdout); err != nil && !errors.Is(err, flag.ErrHelp) {
		fmt.Fprintln(os.Stderr, "ERROR:", err)
		os.Exit(1)
	}
}

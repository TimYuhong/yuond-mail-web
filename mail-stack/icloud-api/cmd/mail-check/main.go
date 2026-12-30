// Command mail-check is a bounded, read-only release gate for a live API.
// Only aggregate counters and a fixed vocabulary of check names leave this command.
package main

import (
	"context"
	"encoding/json"
	"flag"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5"

	"icloud-api/internal/inbox"
	"icloud-api/internal/opsdb"
	"icloud-api/internal/store"
)

type options struct {
	storageLimits
	rows, maxPending                                       int
	events, requireIndexes, requireComplete, requireNoGaps bool
	timeout                                                time.Duration
}

type report struct {
	DeliveryGaps        int64    `json:"delivery_gaps"`
	InvalidHeaders      int64    `json:"invalid_headers"`
	InvalidMIME         int64    `json:"invalid_mime"`
	RoutingConflicts    int64    `json:"routing_conflicts"`
	UnmatchedRecipients int64    `json:"unmatched_recipients"`
	OK                  bool     `json:"ok"`
	Failure             string   `json:"failure,omitempty"`
	DurationMS          int64    `json:"duration_ms"`
	Schema              int      `json:"postgres_schema"`
	MissingIndexes      []string `json:"missing_or_invalid_indexes,omitempty"`
	OptionalIndexes     []string `json:"optional_indexes_unavailable,omitempty"`
	Queue               *queue   `json:"events,omitempty"`
	Storage             *storage `json:"storage,omitempty"`
	Rows                int      `json:"sample_limit"`
	SampledAliases      int      `json:"sampled_aliases"`
	UIDConflicts        int      `json:"uid_conflicts"`
	DeliveryConflicts   int      `json:"delivery_owner_conflicts"`
	SampledReads        int      `json:"sampled_reads"`
	HistoricalReads     int      `json:"unmatched_reads"`
	SampledVault        int      `json:"sampled_vault"`
	HistoricalVault     int      `json:"unmatched_vault"`
	VaultConflicts      int      `json:"vault_owner_conflicts"`
	Limited             []string `json:"partial_samples,omitempty"`
}

// After a check fails, later zero-valued counts must not be interpreted as
// successful checks. Never include driver diagnostics (DSNs, SQL, paths, etc.).
func (r *report) inspect(ctx context.Context, o options) string {
	path := strings.TrimSpace(os.Getenv("ICLOUD_API_INBOX_STATE_PATH"))
	if !filepath.IsAbs(path) {
		return "state_path"
	}
	db, e := inbox.OpenReadState(ctx, path)
	if e != nil {
		return "state_wal"
	}
	defer db.Close()
	if e = inbox.VerifyStateSchema(ctx, db); e != nil {
		return "state_schema"
	}
	r.Storage = sampleStorage(path)
	if failure := r.Storage.check(o.storageLimits); failure != "" {
		return failure
	}
	// Keep the WAL snapshot short. Do not pin the SQLite writer's checkpoint
	// while waiting for PostgreSQL, and never acquire the owner lease.
	sample, e := sampleState(ctx, db, r)
	if e != nil {
		return "state_sample"
	}

	conn, e := opsdb.Connect(ctx)
	if e != nil {
		return "postgres_connect"
	}
	defer conn.Close(ctx)
	tx, e := conn.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if e != nil {
		return "postgres_begin"
	}
	defer tx.Rollback(ctx)
	if _, e = tx.Exec(ctx, "SET LOCAL lock_timeout = '1500ms'"); e != nil {
		return "postgres_timeout"
	}
	if e = tx.QueryRow(ctx, schemaSQL).Scan(&r.Schema); e != nil || r.Schema != store.SchemaVersion {
		return "postgres_schema"
	}
	if e = tx.QueryRow(ctx, `SELECT count(*),count(*) FILTER(WHERE reason='invalid_header'),count(*) FILTER(WHERE reason='invalid_mime'),
 count(*) FILTER(WHERE reason='recipient_conflict'),count(*) FILTER(WHERE reason='unmatched')
 FROM public.mail_delivery_gaps`).Scan(&r.DeliveryGaps, &r.InvalidHeaders, &r.InvalidMIME, &r.RoutingConflicts, &r.UnmatchedRecipients); e != nil {
		return "delivery_audit"
	}
	if o.requireNoGaps && r.DeliveryGaps > 0 {
		return "delivery_gaps"
	}
	if e = checkIndexes(ctx, tx, o, r); e != nil {
		return "index_catalog"
	}
	if len(r.MissingIndexes) > 0 || o.requireIndexes && len(r.OptionalIndexes) > 0 {
		return "indexes"
	}
	if o.events {
		r.Queue = &queue{}
		if failure := r.Queue.inspect(ctx, tx, o.maxPending); failure != "" {
			return failure
		}
	}
	if e = sample.checkArchive(ctx, tx, r); e != nil {
		return "archive_sample"
	}
	if r.DeliveryConflicts != 0 || r.UIDConflicts != 0 || r.VaultConflicts != 0 {
		return "ownership_or_uid"
	}
	if o.requireComplete && len(r.Limited) > 0 {
		return "partial_sample"
	}
	return ""
}

func run(ctx context.Context, args []string, output io.Writer) int {
	var o options
	fs := flag.NewFlagSet("mail-check", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	fs.IntVar(&o.rows, "rows", 4096, "maximum rows sampled per relation (1..65536)")
	fs.IntVar(&o.maxPending, "max-pending", 4096, "maximum pending event count (0..100000)")
	fs.Uint64Var(&o.minStateFree, "min-state-free-mib", 0, "minimum free MiB on the SQLite state volume (0 disables)")
	fs.Uint64Var(&o.minArchiveFree, "min-archive-free-mib", 0, "minimum free MiB on the mail archive volume (0 disables)")
	fs.Uint64Var(&o.maxWAL, "max-wal-mib", 0, "maximum SQLite WAL file size in MiB, including reusable space (0 disables)")
	fs.DurationVar(&o.timeout, "timeout", 10*time.Second, "total deadline (1s..2m)")
	fs.BoolVar(&o.requireNoGaps, "require-no-gaps", false, "fail on retained unresolved IMAP delivery diagnostics")
	fs.BoolVar(&o.requireComplete, "require-complete", false, "fail if any sampled relation has more rows than --rows")
	fs.BoolVar(&o.requireIndexes, "require-inbox-indexes", false, "require migration 002 inbox indexes")
	if err := fs.Parse(args); err == flag.ErrHelp {
		fs.SetOutput(output)
		fs.PrintDefaults()
		return 0
	} else if err != nil || fs.NArg() != 0 || !o.storageLimits.valid() || o.rows < 1 || o.rows > 65536 || o.maxPending < 0 || o.maxPending > 100000 || o.timeout < time.Second || o.timeout > 2*time.Minute {
		return 2
	}
	o.events = true
	if v, ok := os.LookupEnv("ICLOUD_API_EVENTS_ENABLED"); ok {
		enabled, err := strconv.ParseBool(strings.TrimSpace(v))
		if err != nil {
			return 2
		}
		o.events = enabled
	}
	started := time.Now()
	ctx, cancel := context.WithTimeout(ctx, o.timeout)
	defer cancel()
	r := report{Rows: o.rows}
	r.Failure = r.inspect(ctx, o)
	if ctx.Err() != nil {
		r.Failure = "deadline_or_cancelled"
	}
	r.OK = r.Failure == ""
	r.DurationMS = time.Since(started).Milliseconds()
	if json.NewEncoder(output).Encode(r) != nil || !r.OK {
		return 1
	}
	return 0
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	code := run(ctx, os.Args[1:], os.Stdout)
	stop()
	os.Exit(code)
}

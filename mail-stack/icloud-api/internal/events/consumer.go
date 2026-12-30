package events

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/stdlib"
)

type Consumer struct {
	DB       *sql.DB
	Hub      *Hub
	Metrics  *Performance
	Readable func(string) bool
	Channel  func(int64) string
	// Published observes each new, readable insert after fanout, even with
	// no clients. The callback runs outside the hub lock and must not block.
	Published func(Signal)
	online    atomic.Bool
}

func (c *Consumer) Online() bool { return c != nil && c.online.Load() }

// A backlog can persuade the planner to hash-join every archive link on
// each drain, even after the backlog clears. A link is unique, so probe at
// most one current owner per insert. Deletes and OTP changes are coarse
// invalidations and need no archive lookup. Preserve orphan rows for ACK.
const selectPending = `
WITH pending AS (
    SELECT id,kind,alias_id,message_id,attempts
      FROM public.mail_events WHERE NOT processed AND (next_attempt_at IS NULL OR next_attempt_at<=$1)
      ORDER BY id LIMIT 256
)
SELECT p.id,p.kind,p.alias_id,p.message_id,p.attempts,
       COALESCE(m.content_state,''),COALESCE(m.content_path,''),COALESCE(m.created_at,0),
       COALESCE(m.internal_date,0),COALESCE(m.account_id,0)
  FROM pending p
  LEFT JOIN LATERAL (
      SELECT ar.content_state,ar.content_path,ar.created_at,ar.internal_date,ar.account_id
        FROM alias_messages am
        JOIN aliases a ON a.id=am.alias_id AND a.enabled
        JOIN accounts ac ON ac.id=a.account_id AND ac.enabled
        JOIN archived_messages ar ON ar.id=am.message_id AND ar.account_id=ac.id
       WHERE p.kind='insert' AND am.alias_id=p.alias_id AND am.message_id=p.message_id
       LIMIT 1
  ) m ON true
 ORDER BY p.id`

const cleanProcessed = `
DELETE FROM public.mail_events WHERE processed AND id IN (
   SELECT id FROM public.mail_events WHERE processed ORDER BY id DESC OFFSET 100000 LIMIT $1
)`

const cleanupBatch = 4096

// One lease owns acknowledgements. Check inherited history on the first tick,
// then only scan the newest 100k processed IDs again if this lease saw work
// or the previous deletion reached its batch limit.
type retention struct {
	next    time.Time
	pending bool
}

func (r *retention) maintain(ctx context.Context, conn *pgx.Conn, now time.Time, work bool) error {
	r.pending = r.pending || work
	if now.Before(r.next) {
		return nil
	}
	r.next = now.Add(time.Minute)
	if !r.pending {
		return nil
	}
	result, err := conn.Exec(ctx, cleanProcessed, cleanupBatch)
	if err == nil {
		r.pending = result.RowsAffected() == cleanupBatch
	}
	return err
}

type delivery struct {
	Signal
	attempts                   int
	state, path                string
	created, received, account int64
}

func retryMS(attempts int) int64 { return int64(1000 * min(60, 1<<min(6, max(0, attempts)))) }

func (c *Consumer) deliver(d delivery) bool {
	now := time.Now()
	d.Started = now
	if d.Kind != "insert" {
		d.Kind = "change"
		c.Hub.Publish(d.Signal)
		return true
	}
	// Withdrawn before consumption, or disabled. Never dispatch to a new owner.
	if d.account == 0 {
		return true
	}
	if d.state != "available" || d.path == "" || !c.Readable(d.path) {
		if d.attempts < 3 {
			return false
		}
		d.Kind = "change"
		c.Hub.Publish(d.Signal)
		return true
	}
	if d.created > 0 {
		d.ArchivedAt = time.Unix(0, d.created)
	}
	if d.received > 0 {
		d.ReceivedAt = time.Unix(0, d.received)
	}
	published, ok := c.Hub.publish(d.Signal)
	if !ok {
		return true
	}
	if c.Published != nil {
		c.Published(published)
	}
	channel := "unknown"
	if c.Channel != nil {
		channel = c.Channel(d.account)
	}
	c.Metrics.Delivery("server.event_dispatch_ms", float64(published.Queued.Sub(now))/1e6, channel)
	if d.attempts == 0 {
		if d.received > 0 && d.received <= d.created {
			c.Metrics.Delivery("server.archive_lag_ms", float64(d.created-d.received)/1e6, channel)
		}
		if d.created > 0 {
			c.Metrics.Delivery("server.event_wait_ms", float64(now.UnixNano()-d.created)/1e6, channel)
		}
		if d.received > 0 {
			c.Metrics.Delivery("server.mail_to_dispatch_ms", float64(published.Queued.UnixNano()-d.received)/1e6, channel)
		}
	}
	return true
}

// Scan committed, currently due rows every time. Late commits can have smaller
// IDs. A failed insert waits in the durable table without blocking newer mail.
func (c *Consumer) drain(ctx context.Context, conn *pgx.Conn) (int, error) {
	rows, err := conn.Query(ctx, selectPending, time.Now().UnixMilli())
	if err != nil {
		return 0, err
	}
	defer rows.Close()
	var batch []delivery
	for rows.Next() {
		var d delivery
		if err := rows.Scan(&d.Event, &d.Kind, &d.Alias, &d.Message, &d.attempts, &d.state, &d.path, &d.created, &d.received, &d.account); err != nil {
			return 0, err
		}
		batch = append(batch, d)
	}
	if err := rows.Err(); err != nil {
		return 0, err
	}
	if len(batch) == 0 {
		return 0, nil
	}
	var ids, retries, next []int64
	retried := 0
	for _, d := range batch {
		if err := ctx.Err(); err != nil {
			return 0, err
		}
		if d.attempts > 0 {
			retried++
		}
		if c.deliver(d) {
			ids = append(ids, d.Event)
		} else {
			retries = append(retries, d.Event)
			next = append(next, time.Now().UnixMilli()+retryMS(d.attempts))
		}
	}
	if len(ids) > 0 {
		if _, err := conn.Exec(ctx, "UPDATE public.mail_events SET processed=true WHERE id=ANY($1::bigint[]) AND NOT processed", ids); err != nil {
			return 0, err
		}
	}
	if len(retries) > 0 {
		if _, err := conn.Exec(ctx, `UPDATE public.mail_events e SET attempts=e.attempts+1,next_attempt_at=t.next_at
            FROM unnest($1::bigint[],$2::bigint[]) t(id,next_at) WHERE e.id=t.id AND NOT e.processed`, retries, next); err != nil {
			return 0, err
		}
	}
	c.Metrics.Count(len(ids), len(retries), retried)
	return len(batch), nil
}

var errConsumerOwned = errors.New("mail event consumer is already active")

// Keep LISTEN, the ownership lock, and all acknowledgements on one PostgreSQL
// session. If it disconnects it cannot keep draining on a borrowed connection.
func (c *Consumer) lease(ctx context.Context, started func()) error {
	dbConn, err := c.DB.Conn(ctx)
	if err != nil {
		return err
	}
	defer dbConn.Close()
	var result error
	err = dbConn.Raw(func(raw any) error {
		driverConn, ok := raw.(*stdlib.Conn)
		if !ok {
			return errors.New("mail events require pgx")
		}
		conn := driverConn.Conn()
		result = c.listen(ctx, conn, started)
		// Never return a session with advisory locks or LISTEN to the pool.
		return driver.ErrBadConn
	})
	if errors.Is(err, driver.ErrBadConn) {
		return result
	}
	return err
}

func (c *Consumer) listen(ctx context.Context, conn *pgx.Conn, started func()) error {
	setup, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	var owner, installed bool
	err := conn.QueryRow(setup, `SELECT pg_try_advisory_lock(1498762572,7401), to_regclass('public.mail_events') IS NOT NULL AND EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgrelid=to_regclass('public.alias_messages')
      AND tgname='mail_events_after_row' AND tgenabled IN ('O','A'))`).Scan(&owner, &installed)
	if err != nil {
		return err
	}
	if !owner {
		return errConsumerOwned
	}
	// Closing a TCP connection alone can race an immediate restart: the
	// server may not have observed the close when the successor takes over.
	// Explicitly wait for unlock on the same session before dropping it.
	defer func() {
		if conn.IsClosed() {
			return
		}
		release, done := context.WithTimeout(context.Background(), 2*time.Second)
		defer done()
		_, _ = conn.Exec(release, "SELECT pg_advisory_unlock(1498762572,7401)")
	}()
	if !installed {
		return errors.New("missing mail_events migration")
	}
	if _, err = conn.Exec(setup, "LISTEN mail_events_channel"); err != nil {
		return err
	}
	cancel()
	c.online.Store(true)
	defer c.online.Store(false)
	started()
	cleanup := retention{next: time.Now().Add(time.Minute), pending: true}
	for ctx.Err() == nil {
		step, finish := context.WithTimeout(ctx, 15*time.Second)
		drained, err := c.drain(step, conn)
		if err == nil {
			err = cleanup.maintain(step, conn, time.Now(), drained != 0)
		}
		finish()
		if err != nil {
			return err
		}
		if drained == 256 {
			continue
		}
		wait, done := context.WithTimeout(ctx, time.Second)
		_, err = conn.WaitForNotification(wait)
		timedOut := errors.Is(wait.Err(), context.DeadlineExceeded)
		done()
		if err != nil && !timedOut {
			return err
		}
	}
	return ctx.Err()
}

// Start verifies the initial lease synchronously and joins the worker on stop.
func (c *Consumer) Start(parent context.Context) (func(), error) {
	ctx, cancel := context.WithCancel(parent)
	ready := make(chan error, 1)
	stopped := make(chan struct{})
	stop := func() { cancel(); <-stopped }
	go func() {
		defer close(stopped)
		first := true
		for {
			connected := false
			err := c.lease(ctx, func() {
				connected = true
				if first {
					first = false
					ready <- nil
				} else {
					c.Hub.Calibrate()
				}
			})
			if first {
				ready <- err
				return
			}
			if ctx.Err() != nil {
				return
			}
			if connected {
				c.Hub.Calibrate()
			}
			select {
			case <-ctx.Done():
				return
			case <-time.After(time.Second):
			}
		}
	}()
	select {
	case err := <-ready:
		if err != nil {
			stop()
			return nil, err
		}
		return stop, nil
	case <-ctx.Done():
		stop()
		return nil, ctx.Err()
	case <-time.After(10 * time.Second):
		stop()
		return nil, errors.New("mail event startup timeout")
	}
}

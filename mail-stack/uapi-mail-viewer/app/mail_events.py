"""PostgreSQL-backed reliable event feed for alias<->message changes.

The Go archiver writes alias_messages rows in the same transaction it archives a
message; a lightweight AFTER row trigger (migrations/001_mail_events.sql) copies
each insert/delete/otp-change into a mail_events table and wakes this listener
via pg_notify. The notify payload carries no sensitive data, and this module only
reads (event_id, kind, alias_id, message_id) then hands them to ``handle``.

``run_mail_events`` is a long-running coroutine. It holds one dedicated LISTEN
connection and drains unprocessed rows through the shared pool in id order,
without a max-id watermark (so rows committed out of order are never skipped).
Rows are confirmed only after ``handle`` succeeds; failures are rate-limited and
retried later without blocking other rows. Processed rows are cleaned up with
bounded retention.
"""

import asyncio
import logging
import time
from contextvars import ContextVar
from typing import Awaitable, Callable

from . import perf

try:
    import psycopg
except ImportError:  # pragma: no cover - local tests without psycopg installed
    psycopg = None

logger = logging.getLogger("mail_events")

Handle = Callable[[int, str, int, int], Awaitable[None]]

# Local to the consumer task and its delivery workers. Keep handler tuples intact.
retry_ids: ContextVar[frozenset[int]] = ContextVar("retry_ids", default=frozenset())

CHANNEL = "mail_events_channel"
FETCH_BATCH = 256
HANDLE_BATCH_SIZE = 16
NOTIFY_TIMEOUT_S = 1.0
RECONNECT_DELAY_S = 1.0
CLEANUP_INTERVAL_S = 60.0
KEEP_PROCESSED = 100_000
RETRY_BASE_S = 1.0
RETRY_MAX_S = 60.0

_SELECT_PENDING = """
SELECT id, kind, alias_id, message_id, attempts
FROM mail_events
WHERE processed = false
  AND (next_attempt_at IS NULL OR next_attempt_at <= %s)
ORDER BY id
LIMIT %s
"""

_MARK_PROCESSED = (
    "UPDATE mail_events SET processed = true WHERE id = ANY(%s::bigint[])"
)

_MARK_FAILED = """
UPDATE mail_events
SET attempts = attempts + 1,
    next_attempt_at = %s
WHERE id = %s
"""

_CLEANUP = """
DELETE FROM mail_events
WHERE processed = true
  AND id <= (
      SELECT id FROM mail_events
      WHERE processed = true
      ORDER BY id DESC
      OFFSET %s
      LIMIT 1
  )
"""


def _now_ms() -> int:
    return int(time.time() * 1000)


def _retry_delay_ms(attempts: int) -> int:
    """Backoff for a row that has already failed ``attempts`` times."""
    exp = min(max(int(attempts), 0), 10)
    return int(min(RETRY_BASE_S * (2 ** exp), RETRY_MAX_S) * 1000)


async def _mark_processed(pool, done_ids) -> None:
    async with pool.connection() as conn:
        async with conn.cursor() as cur:
            await cur.execute(_MARK_PROCESSED, (done_ids,))


async def _mark_failed(pool, failed) -> None:
    async with pool.connection() as conn:
        async with conn.cursor() as cur:
            await cur.executemany(
                _MARK_FAILED,
                [(next_at, eid) for eid, next_at in failed],
            )


async def _drain_events(pool, handle, stop) -> None:
    # Keep pulling while batches come back full: a burst (or a restart backlog)
    # larger than one batch must drain in one pass, because pg_notify with an
    # identical payload only wakes the listener once.
    while not stop.is_set():
        async with pool.connection() as conn:
            async with conn.cursor() as cur:
                await cur.execute(_SELECT_PENDING, (_now_ms(), FETCH_BATCH))
                rows = await cur.fetchall()
        if not rows:
            return

        done_ids: list[int] = []
        failed: list[tuple[int, int]] = []  # (event_id, next_attempt_at_ms)
        batch_fn = getattr(handle, "handle_batch", None)
        collect = perf.delivery_enabled()
        if callable(batch_fn):
            # Subscriptions may change while the previous chunk is in flight.
            batch_size = getattr(handle, "event_batch_size", HANDLE_BATCH_SIZE)
            offset = 0
            while offset < len(rows) and not stop.is_set():
                size = batch_size() if callable(batch_size) else batch_size
                if type(size) is not int or size <= 0:
                    size = HANDLE_BATCH_SIZE
                chunk = rows[offset : offset + size]
                offset += len(chunk)
                events = [
                    (
                        int(row["id"]),
                        str(row["kind"]),
                        int(row["alias_id"]),
                        int(row["message_id"]),
                    )
                    for row in chunk
                ]
                token = None
                if collect:
                    retries = frozenset(
                        int(row["id"]) for row in chunk if (row.get("attempts") or 0) > 0
                    )
                    perf.count_delivery(processed=len(chunk), retried=len(retries))
                    if retries:
                        token = retry_ids.set(retries)
                try:
                    outcomes = await batch_fn(events)
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    if collect:
                        perf.count_delivery(failed=len(chunk))
                    for row, ev in zip(chunk, events):
                        eid, kind = ev[0], ev[1]
                        logger.warning(
                            "mail_events handle failed id=%s kind=%s: %s",
                            eid,
                            kind,
                            exc,
                        )
                        attempts = int(row.get("attempts") or 0)
                        failed.append(
                            (eid, _now_ms() + _retry_delay_ms(attempts))
                        )
                    continue
                finally:
                    if token is not None:
                        retry_ids.reset(token)
                for row, ev in zip(chunk, events):
                    eid, kind = ev[0], ev[1]
                    # Only an explicit success for this event can be acknowledged.
                    err = outcomes[eid] if eid in outcomes else RuntimeError("missing batch outcome")
                    if err is None:
                        done_ids.append(eid)
                    else:
                        if collect:
                            perf.count_delivery(failed=1)
                        logger.warning(
                            "mail_events handle failed id=%s kind=%s: %s",
                            eid,
                            kind,
                            err,
                        )
                        attempts = int(row.get("attempts") or 0)
                        failed.append(
                            (eid, _now_ms() + _retry_delay_ms(attempts))
                        )
        else:
            for row in rows:
                if stop.is_set():
                    break
                eid = int(row["id"])
                kind = str(row["kind"])
                alias_id = int(row["alias_id"])
                message_id = int(row["message_id"])
                token = None
                if collect:
                    retry = (row.get("attempts") or 0) > 0
                    perf.count_delivery(processed=1, retried=int(retry))
                    if retry:
                        token = retry_ids.set(frozenset((eid,)))
                try:
                    await handle(eid, kind, alias_id, message_id)
                    done_ids.append(eid)
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    if collect:
                        perf.count_delivery(failed=1)
                    logger.warning(
                        "mail_events handle failed id=%s kind=%s: %s", eid, kind, exc
                    )
                    attempts = int(row.get("attempts") or 0)
                    # Backoff from the actual failure time, not the batch start.
                    failed.append((eid, _now_ms() + _retry_delay_ms(attempts)))
                finally:
                    if token is not None:
                        retry_ids.reset(token)

        if done_ids:
            await _mark_processed(pool, done_ids)
        if failed:
            await _mark_failed(pool, failed)

        if stop.is_set() or len(rows) < FETCH_BATCH:
            return


async def _cleanup_processed(pool) -> None:
    try:
        async with pool.connection() as conn:
            async with conn.cursor() as cur:
                await cur.execute(_CLEANUP, (KEEP_PROCESSED,))
    except asyncio.CancelledError:
        raise
    except Exception as exc:
        logger.warning("mail_events cleanup failed: %s", exc)


async def run_mail_events(pool, conninfo, handle, stop) -> None:
    """Run the mail-events listener until ``stop`` is set or the task is cancelled.

    ``handle`` is awaited once per event as ``handle(event_id, kind, alias_id,
    message_id)`` with ``kind`` one of "insert"/"delete"/"update". The caller is
    responsible for reading/validating/publishing the message; this function never
    inspects message or OTP content.
    """
    if psycopg is None:
        raise RuntimeError("psycopg is required to run mail events")

    next_cleanup = time.monotonic() + CLEANUP_INTERVAL_S
    while not stop.is_set():
        conn = None
        try:
            conn = await psycopg.AsyncConnection.connect(conninfo, autocommit=True)
            await conn.execute(f"LISTEN {CHANNEL}")
            # Catch-up drain on (re)connect.
            await _drain_events(pool, handle, stop)
            while not stop.is_set():
                # Wait for one notification or the periodic catch-up timeout.
                try:
                    async for _notify in conn.notifies(
                        timeout=NOTIFY_TIMEOUT_S, stop_after=1
                    ):
                        pass
                except TimeoutError:
                    pass  # tolerate psycopg variants that raise on timeout
                if stop.is_set():
                    break
                await _drain_events(pool, handle, stop)
                now = time.monotonic()
                if now >= next_cleanup:
                    await _cleanup_processed(pool)
                    next_cleanup = now + CLEANUP_INTERVAL_S
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.warning("mail_events listener error: %s", exc)
        finally:
            if conn is not None:
                try:
                    await conn.close()
                except Exception:
                    pass
        if stop.is_set():
            break
        try:
            await asyncio.wait_for(stop.wait(), timeout=RECONNECT_DELAY_S)
        except TimeoutError:
            pass

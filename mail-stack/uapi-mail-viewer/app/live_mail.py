"""Per-mailbox live push wired to the reliable mail_events feed.

Responsibilities kept out of app.main:
- LiveMailHub: precise per-alias pub/sub (exact alias_id routing only). A slow
  subscriber's full queue collapses to a ``mailbox_changed`` calibration event so
  no queued summary is ever dropped silently.
- build_event_handle: bridges ``mail_events.run_mail_events`` callbacks to the
  precise hub and the legacy global coarse hub. Database errors on the committed
  row fetch propagate so the event loop retries; the global coarse event carries
  addresses only (never OTP/summary) and hides Vault aliases behind vault_changed.
- single_mailbox_stream: one SSE stream per mailbox. Event mode reads only the
  precise hub and requires an explicit ``auth_check() is True`` before every
  private frame (temporary auth failure ends the stream); non-event mode reads
  only the legacy coarse hub, preserving the old behavior.
"""

import asyncio
import json
import logging
import os
import time
from typing import Any

from fastapi import HTTPException
from fastapi.responses import StreamingResponse

from . import mail_events, mail_reader, perf
from .idle_watcher import EventHubFull

logger = logging.getLogger("uapi_mail_viewer.live_mail")

SSE_HEARTBEAT_S = float(os.environ.get("SSE_HEARTBEAT_S", "25.0"))
SSE_AUTH_RECHECK_S = float(os.environ.get("SSE_AUTH_RECHECK_S", "60.0"))
MAIL_ARCHIVE_DIR = os.environ.get("MAIL_ARCHIVE_DIR", "/app/mail-archive")

# A message whose body is not archived yet is retried a bounded number of times
# (mail_events backs off), then downgraded to mailbox_changed for calibration.
MAX_AVAILABILITY_RETRIES = 3
_MAX_RETRY_TRACK = 2048
_MAX_INSERT_BATCH = 64
_ARCHIVE_CONCURRENCY = 16
_OTP_CLEAN_CONCURRENCY = 4
_MAX_PRECISE_BATCH = 8


def event_mode_enabled() -> bool:
    return os.environ.get("MAIL_EVENTS_ENABLED", "") == "1"


async def redact_idle_global_event(
    event: dict[str, Any], reads: Any
) -> dict[str, Any]:
    """Apply only at global SSE delivery, before serializing the coarse event.

    IDLE supplies sync_ms and can report multiple addresses without alias IDs.
    Committed inserts already passed the per-alias Vault check. Use the event
    source, not the current worker mode, since an open stream can span fallback.
    """
    if event.get("type") != "new_mail" or "sync_ms" not in event:
        return event
    if reads is None:
        return {"type": "resync_required"}
    # Let a failed lookup abort delivery. Never fall back to the unfiltered row.
    vaulted = await reads.alist_vault_aliases()
    addresses = {a.strip().lower() for a in event["addresses"]}
    if not addresses:
        if any(row["account_id"] in event["synced_accounts"] for row in vaulted):
            return {"type": "resync_required"}
        return event
    hidden = {row["address"].strip().lower() for row in vaulted}
    if addresses.isdisjoint(hidden):
        return event
    if addresses <= hidden:
        return {"type": "vault_changed"}
    # A mixed sync includes derived domains and account metadata as well.
    return {"type": "resync_required"}


class LiveMailHubFull(RuntimeError):
    """Raised when the precise per-alias subscriber cap is reached."""


class _LiveEvent(dict):
    """Event dict with non-serialized timing metadata for the SSE pipeline."""

    __slots__ = ("pipeline_started", "queued_at")


class LiveMailHub:
    """In-memory pub/sub for precise per-alias events (exact alias_id routing)."""

    def __init__(self, max_clients: int | None = None, max_per_alias: int | None = None) -> None:
        if max_clients is None:
            max_clients = int(os.environ.get("SSE_MAX_CLIENTS", "500"))
        if max_per_alias is None:
            max_per_alias = int(os.environ.get("SSE_MAX_PER_ALIAS", "20"))
        self.max_clients = max(1, int(max_clients))
        self.max_per_alias = max(1, int(max_per_alias))
        self._queues: dict[asyncio.Queue[dict[str, Any]], int] = {}
        self._by_alias: dict[int, set[asyncio.Queue[dict[str, Any]]]] = {}
        self.dropped_events = 0

    def subscribe(self, alias_id: int) -> asyncio.Queue[dict[str, Any]]:
        if len(self._queues) >= self.max_clients:
            raise LiveMailHubFull("too many SSE clients")
        aid = int(alias_id)
        if len(self._by_alias.get(aid, ())) >= self.max_per_alias:
            raise LiveMailHubFull("too many SSE clients for alias")
        q: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=32)
        self._queues[q] = aid
        self._by_alias.setdefault(aid, set()).add(q)
        return q

    def unsubscribe(self, q: asyncio.Queue[dict[str, Any]]) -> None:
        aid = self._queues.pop(q, None)
        if aid is not None:
            queues = self._by_alias[aid]
            queues.remove(q)
            if not queues:
                del self._by_alias[aid]

    def has_subscribers(self, alias_id: int) -> bool:
        return alias_id in self._by_alias

    def publish(self, alias_id: int, event: dict[str, Any]) -> None:
        queues = self._by_alias.get(int(alias_id))
        if not queues:
            return
        out: dict[str, Any] = event
        if event.get("type") == "new_mail":
            out = _LiveEvent(event)
            out.pipeline_started = getattr(event, "pipeline_started", None)
            out.queued_at = time.perf_counter()
        for q in queues:
            try:
                q.put_nowait(out)
            except asyncio.QueueFull:
                # Queue is bounded: collapse the backlog into one calibration
                # signal so the client refreshes instead of losing a change.
                while True:
                    try:
                        q.get_nowait()
                    except asyncio.QueueEmpty:
                        break
                try:
                    q.put_nowait({"type": "mailbox_changed"})
                except asyncio.QueueFull:
                    pass
                self.dropped_events += 1

    def calibrate_all(self) -> None:
        """Wake every precise subscriber with mailbox_changed (fallback/关闭)."""
        for q in list(self._queues):
            try:
                q.put_nowait({"type": "mailbox_changed"})
            except asyncio.QueueFull:
                while True:
                    try:
                        q.get_nowait()
                    except asyncio.QueueEmpty:
                        break
                try:
                    q.put_nowait({"type": "mailbox_changed"})
                except asyncio.QueueFull:
                    pass
                self.dropped_events += 1

    @property
    def subscriber_count(self) -> int:
        return len(self._queues)


class LightRequest:
    """Minimal request exposing ``app.state`` for mail_reader.item.

    Carries no authentication (empty headers / query params) so callers can
    never forge auth through item construction.
    """

    def __init__(self, app: Any) -> None:
        self.app = app
        self.state = getattr(app, "state", None)
        self.query_params: dict[str, Any] = {}
        self.headers: dict[str, Any] = {}


def _archive_file_exists(content_path: Any) -> bool:
    if not content_path:
        return False
    base = os.path.realpath(MAIL_ARCHIVE_DIR)
    full = os.path.realpath(os.path.join(base, str(content_path).lstrip("/")))
    return full.startswith(base + os.sep) and os.path.isfile(full)


def _is_readable(row: dict[str, Any]) -> bool:
    state = str(row.get("content_state") or "").strip().lower()
    return state == "available" and _archive_file_exists(row.get("content_path"))


async def _fetch_committed_row(pool: Any, alias_id: int, message_id: int) -> dict[str, Any] | None:
    """Fetch the committed row; DB errors propagate so mail_events retries.

    Returns None only when the row genuinely does not exist (deleted/disabled).
    """
    async with pool.connection() as conn:
        async with conn.cursor() as cur:
            await cur.execute(
                """
                SELECT a.id AS alias_id, a.address::text AS address, a.account_id,
                       m.id, m.subject, m.from_json, m.to_json, m.internal_date,
                       m.content_path, m.content_state, am.otp, m.created_at
                FROM alias_messages am
                JOIN aliases a ON a.id = am.alias_id
                JOIN archived_messages m ON m.id = am.message_id
                WHERE am.alias_id = %s AND m.id = %s AND a.enabled = true
                LIMIT 1
                """,
                (int(alias_id), int(message_id)),
            )
            return await cur.fetchone()


async def _fetch_committed_rows(
    pool: Any, pairs: list[tuple[int, int]]
) -> dict[tuple[int, int], dict[str, Any]]:
    """Fetch committed rows for paired (alias_id, message_id) inserts in one query."""
    ordered = list(dict.fromkeys((int(a), int(m)) for a, m in pairs))
    if not ordered:
        return {}
    alias_ids = [a for a, _ in ordered]
    message_ids = [m for _, m in ordered]
    async with pool.connection() as conn:
        async with conn.cursor() as cur:
            await cur.execute(
                """
                SELECT a.id AS alias_id, a.address::text AS address, a.account_id,
                       m.id, m.subject, m.from_json, m.to_json, m.internal_date,
                       m.content_path, m.content_state, am.otp, m.created_at
                FROM unnest(%s::bigint[], %s::bigint[]) AS e(alias_id, message_id)
                JOIN alias_messages am
                  ON am.alias_id = e.alias_id AND am.message_id = e.message_id
                JOIN aliases a ON a.id = am.alias_id
                JOIN archived_messages m ON m.id = am.message_id
                WHERE a.enabled = true
                """,
                (alias_ids, message_ids),
            )
            rows = await cur.fetchall() or []
    wanted = set(ordered)
    out: dict[tuple[int, int], dict[str, Any]] = {}
    for row in rows:
        try:
            aid = int(row["alias_id"])
            mid = int(row["id"])
        except (KeyError, TypeError, ValueError):
            continue
        if (aid, mid) in wanted:
            out[(aid, mid)] = row
    return out


async def _prepare_item(
    app: Any, row: dict[str, Any], started: float | None = None
) -> dict[str, Any]:
    prep_start = time.perf_counter() if started is None else started
    item = await mail_reader.item(LightRequest(app), row, True, measure_otp=True)
    now = time.perf_counter()
    perf.record(
        "server.event_prepare_ms",
        round(max(0.0, (now - prep_start) * 1000.0), 3),
    )
    return item


def _delivery_start() -> tuple[int, float] | None:
    if perf.delivery_enabled():
        try:
            return time.time_ns(), time.perf_counter()
        except Exception:
            logger.debug("Skipped delivery start time")
    return None


def _record_archive(row, started_ns: int, channel: str) -> None:
    # Both database timestamps are epoch nanoseconds. Skip clock inversions.
    archived = row.get("created_at")
    received = row.get("internal_date")
    if type(archived) is not int or archived <= 0:
        return
    if type(received) is int and 0 < received <= archived:
        perf.record_delivery("server.archive_lag_ms", (archived - received) / 1e6, channel)
    if archived <= started_ns:
        perf.record_delivery("server.event_wait_ms", (started_ns - archived) / 1e6, channel)


def build_event_handle(app: Any, pool: Any, on_change):
    """Return async ``handle(event_id, kind, alias_id, message_id)`` for mail_events."""
    live_hub = getattr(app.state, "live_mail_hub", None)
    coarse_hub = getattr(app.state, "event_hub", None)
    unreadable_attempts: dict[int, int] = {}

    def _observe_insert(eid, row, timing):
        if timing is None:
            return None
        channel = "unknown"
        try:
            watcher = getattr(app.state, "idle_watcher", None)
            lookup = getattr(watcher, "delivery_channel", None)
            if callable(lookup):
                channel = lookup(row.get("account_id"))
        except Exception:
            logger.debug("Delivery channel unavailable")
        mail_age_ms = None
        if eid not in mail_events.retry_ids.get():
            try:
                _record_archive(row, timing[0], channel)
            except Exception:
                logger.debug("Skipped archive timing sample")
            try:
                received_ns = row.get("internal_date")
                if type(received_ns) is int and 0 < received_ns <= timing[0]:
                    mail_age_ms = (timing[0] - received_ns) / 1e6
            except Exception:
                logger.debug("Skipped mail age sample")
        return timing[1], channel, mail_age_ms

    async def _build_coarse_event(
        row: dict[str, Any], alias_id: int
    ) -> dict[str, Any] | None:
        if coarse_hub is None or getattr(coarse_hub, "subscriber_count", None) == 0:
            return None
        reads = getattr(app.state, "reads", None)
        if reads is None:
            return None
        # Vault aliases are hidden from ordinary admin lists; never leak them.
        if await reads.ais_vaulted(alias_id) is not False:
            return {"type": "vault_changed"}
        return _address_event(row)

    def _address_event(row: dict[str, Any]) -> dict[str, Any] | None:
        address = str(row.get("address") or "")
        if not address:
            return None
        account_id = int(row.get("account_id") or 0)
        domain = address.split("@", 1)[1] if "@" in address else ""
        return {
            "type": "new_mail",
            "domains": [domain] if domain else [],
            "addresses": [address],
            "synced_accounts": [account_id],
            "exact": True,
            "ts": int(time.time()),
        }

    def _unreadable_should_retry(event_id: int) -> bool:
        if len(unreadable_attempts) > _MAX_RETRY_TRACK:
            unreadable_attempts.clear()
        attempts = unreadable_attempts.get(event_id, 0) + 1
        if attempts <= MAX_AVAILABILITY_RETRIES:
            unreadable_attempts[event_id] = attempts
            return True
        unreadable_attempts.pop(event_id, None)
        return False

    def _needs_summary(alias_id: int) -> bool:
        if live_hub is None:
            return False
        return not isinstance(live_hub, LiveMailHub) or live_hub.has_subscribers(alias_id)

    def _event_batch_size() -> int:
        if live_hub is None or (
            isinstance(live_hub, LiveMailHub) and live_hub.subscriber_count == 0
        ):
            return _MAX_INSERT_BATCH
        return min(mail_events.HANDLE_BATCH_SIZE, _MAX_INSERT_BATCH)

    def _publish_new_mail(
        alias_id: int,
        item: dict[str, Any] | None,
        coarse_event: dict[str, Any] | None,
        pipeline_started: float | None,
        delivery: tuple[float, str, float | None] | None,
    ) -> None:
        published = False
        if item is not None:
            ev = _LiveEvent({"type": "new_mail", "message": item})
            ev.pipeline_started = pipeline_started
            live_hub.publish(alias_id, ev)
            published = True
        elif _needs_summary(alias_id):
            # A first subscriber arrived while the coarse lookup or an earlier
            # event was pending. Reconcile instead of losing this arrival.
            live_hub.publish(alias_id, {"type": "mailbox_changed"})
            published = True
        if coarse_event is not None:
            coarse_hub.publish(coarse_event)
            published = True
        if published and delivery is not None:
            started, channel, mail_age_ms = delivery
            try:
                dispatch_ms = (time.perf_counter() - started) * 1000
                perf.record_delivery("server.event_dispatch_ms", dispatch_ms, channel)
                if mail_age_ms is not None and dispatch_ms >= 0:
                    perf.record_delivery(
                        "server.mail_to_dispatch_ms", mail_age_ms + dispatch_ms, channel
                    )
            except Exception:
                logger.debug("Skipped dispatch timing sample")

    async def handle(event_id: int, kind: str, alias_id: int, message_id: int) -> None:
        timing = _delivery_start()
        await _handle_one(event_id, kind, alias_id, message_id, timing)

    async def _handle_one(event_id, kind, alias_id, message_id, timing) -> None:
        pipeline_started = time.perf_counter()
        aid = int(alias_id)
        on_change(aid)
        if kind != "insert":
            if live_hub is not None:
                live_hub.publish(aid, {"type": "mailbox_changed"})
            return

        row = await _fetch_committed_row(pool, aid, int(message_id))
        if row is None:
            unreadable_attempts.pop(event_id, None)
            return  # genuinely absent or alias disabled: nothing readable to push

        delivery = _observe_insert(event_id, row, timing)
        if not await asyncio.to_thread(_is_readable, row):
            if _unreadable_should_retry(event_id):
                raise RuntimeError("archived content not available yet")
            if live_hub is not None:
                live_hub.publish(aid, {"type": "mailbox_changed"})
            return
        unreadable_attempts.pop(event_id, None)

        item = await _prepare_item(app, row, pipeline_started) if _needs_summary(aid) else None
        coarse_event = await _build_coarse_event(row, aid)
        _publish_new_mail(aid, item, coarse_event, pipeline_started, delivery)

    async def _process_chunk(
        chunk: list[tuple[int, str, int, int]],
        starts: dict[int, float],
        outcomes: dict[int, BaseException | None],
    ) -> None:
        timing = _delivery_start()
        insert_events = [ev for ev in chunk if ev[1] == "insert"]
        rows_map: dict[tuple[int, int], dict[str, Any]] | None = None
        fetch_exc: Exception | None = None
        if len(insert_events) > 1:
            pairs = [(aid, mid) for _eid, _kind, aid, mid in insert_events]
            try:
                rows_map = await _fetch_committed_rows(pool, pairs)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                fetch_exc = exc

        # Keep changes and inserts in one FIFO per mailbox. Preparation can
        # overlap even within a mailbox, bounded across the entire chunk.
        groups: dict[int, list[int]] = {}
        for index, (_, _, aid, _) in enumerate(chunk):
            groups.setdefault(aid, []).append(index)

        sem = asyncio.Semaphore(_OTP_CLEAN_CONCURRENCY)
        prepared: dict[int, asyncio.Task[dict[str, Any]]] = {}
        calibrate_eids: set[int] = set()
        deliveries = {} if timing is not None else None
        ready: list[tuple[int, dict[str, Any] | None, asyncio.Future]] = []

        async def _publish_ready(index, item, lookup):
            # Each alias contributes only its FIFO head. The first worker
            # publishes the whole ready group without yielding after lookup.
            done = asyncio.get_running_loop().create_future()
            ready.append((index, item, done))
            if len(ready) > 1:
                await done
                return
            await asyncio.sleep(0)
            group = ready.copy()
            ready.clear()
            try:
                hidden = None
                if len(group) > 1:
                    hidden = await lookup()
                    if type(hidden) is not set or any(type(a) is not int for a in hidden):
                        raise ValueError("invalid Vault alias set")
                for pos, summary, _ in group:
                    eid, _, aid, mid = chunk[pos]
                    row = rows_map[(aid, mid)]
                    try:
                        if hidden is None:
                            event = await _build_coarse_event(row, aid)
                        elif aid in hidden:
                            event = {"type": "vault_changed"}
                        else:
                            event = _address_event(row)
                        delivery = deliveries.get(eid) if deliveries is not None else None
                        _publish_new_mail(aid, summary, event, starts[eid], delivery)
                    except Exception as exc:
                        outcomes[eid] = exc
            except Exception as exc:
                for pos, _, _ in group:
                    outcomes[chunk[pos][0]] = exc
            finally:
                for _, _, waiter in group:
                    if not waiter.done():
                        waiter.set_result(None)

        async def _clean(row: dict[str, Any], started: float) -> dict[str, Any]:
            async with sem:
                return await _prepare_item(app, row, started)

        async def _deliver(indices: list[int]) -> None:
            previous = -2
            coarse_event = None
            for index in indices:
                eid, kind, aid, mid = chunk[index]
                try:
                    if kind != "insert" or len(insert_events) == 1:
                        await _handle_one(eid, kind, aid, mid, timing)
                        continue
                    on_change(aid)
                    if fetch_exc is not None:
                        outcomes[eid] = fetch_exc
                        continue
                    if outcomes[eid] is not None:
                        continue
                    if eid in calibrate_eids:
                        if live_hub is not None:
                            live_hub.publish(aid, {"type": "mailbox_changed"})
                        continue
                    row = rows_map.get((aid, mid))
                    if row is None:
                        continue
                    task = prepared.get(eid)
                    # Only adjacent rows already ready in this same turn may
                    # share a Vault decision. Recheck after any suspension.
                    if index != previous + 1:
                        coarse_event = None
                    item = None
                    if task is not None:
                        if task.done():
                            item = task.result()
                        else:
                            coarse_event = None
                            item = await task
                    if len(groups) > 1 and getattr(coarse_hub, "subscriber_count", 0):
                        reads = getattr(app.state, "reads", None)
                        lookup = getattr(reads, "aget_vault_alias_ids", None)
                        if callable(lookup):
                            await _publish_ready(index, item, lookup)
                            coarse_event = None
                            continue
                    if coarse_event is None:
                        coarse_event = await _build_coarse_event(row, aid)
                    delivery = deliveries.get(eid) if deliveries is not None else None
                    _publish_new_mail(aid, item, coarse_event, starts[eid], delivery)
                    previous = index
                except Exception as exc:
                    outcomes[eid] = exc

        workers: list[asyncio.Task[None]] = []
        try:
            if rows_map is not None:
                archive_slots = asyncio.Semaphore(_ARCHIVE_CONCURRENCY)

                async def _check(row):
                    async with archive_slots:
                        return await asyncio.to_thread(_is_readable, row)

                checks = await asyncio.gather(
                    *(_check(row) for row in rows_map.values()), return_exceptions=True
                )
                readable = dict(zip(rows_map, checks))
                for eid, _, aid, mid in insert_events:
                    row = rows_map.get((aid, mid))
                    if row is None:
                        unreadable_attempts.pop(eid, None)
                        continue
                    if deliveries is not None:
                        deliveries[eid] = _observe_insert(eid, row, timing)
                    result = readable[(aid, mid)]
                    if isinstance(result, BaseException):
                        if not isinstance(result, Exception):
                            raise result
                        outcomes[eid] = result
                        continue
                    if not result:
                        if _unreadable_should_retry(eid):
                            outcomes[eid] = RuntimeError("archived content not available yet")
                        else:
                            calibrate_eids.add(eid)
                        continue
                    unreadable_attempts.pop(eid, None)
                    # A subscriber joining during a large background fetch
                    # gets calibration via _publish_new_mail, never 64 OTP jobs.
                    if len(chunk) <= mail_events.HANDLE_BATCH_SIZE and _needs_summary(aid):
                        prepared[eid] = asyncio.create_task(_clean(row, starts[eid]))

            if len(groups) == 1:
                await _deliver(next(iter(groups.values())))
            else:
                workers = [asyncio.create_task(_deliver(group)) for group in groups.values()]
                await asyncio.gather(*workers)
        finally:
            for task in (*workers, *prepared.values()):
                if not task.done():
                    task.cancel()
            if workers or prepared:
                await asyncio.gather(*workers, *prepared.values(), return_exceptions=True)

    async def _handle_batch(
        events: list[tuple[int, str, int, int]]
    ) -> dict[int, BaseException | None]:
        starts = {int(ev[0]): time.perf_counter() for ev in events}
        outcomes: dict[int, BaseException | None] = {
            int(ev[0]): None for ev in events
        }
        normalized = [
            (int(eid), str(kind), int(aid), int(mid))
            for eid, kind, aid, mid in events
        ]
        offset = 0
        while offset < len(normalized):
            chunk = normalized[offset : offset + _event_batch_size()]
            await _process_chunk(chunk, starts, outcomes)
            offset += len(chunk)
        return outcomes

    handle.handle_batch = _handle_batch
    handle.event_batch_size = _event_batch_size
    return handle


def _coarse_frame(ev: dict[str, Any]) -> str | None:
    if ev.get("type") != "new_mail":
        return None
    payload = {"type": "new_mail", "ts": int(ev.get("ts") or time.time())}
    return "event: new_mail\ndata: " + json.dumps(payload, ensure_ascii=False) + "\n\n"


def _pipeline_ms(ev: dict[str, Any], now: float) -> float | None:
    start = getattr(ev, "pipeline_started", None)
    if start is None:
        start = getattr(ev, "queued_at", None)
    if start is None:
        return None
    return round(max(0.0, (now - start) * 1000.0), 3)


def _record_queued_metrics(events: list[dict[str, Any]], dequeue_at: float) -> None:
    for ev in events:
        if ev.get("type") != "new_mail":
            continue
        queued_at = getattr(ev, "queued_at", None)
        if queued_at is None:
            continue
        ms = round(max(0.0, (dequeue_at - queued_at) * 1000.0), 3)
        perf.record("server.sse_queue_ms", ms)


async def _timed_auth(auth_check) -> Any:
    start = time.perf_counter()
    try:
        return await auth_check()
    except Exception:
        return None
    finally:
        perf.record(
            "server.sse_auth_ms",
            round((time.perf_counter() - start) * 1000.0, 3),
        )


def _precise_frame(
    ev: dict[str, Any], *, include_server_timing: bool = True
) -> str | None:
    t = ev.get("type")
    if t == "new_mail":
        msg = ev.get("message")
        if not isinstance(msg, dict):
            return None
        payload = {"type": "new_mail", "message": msg}
        if include_server_timing:
            payload["server_emit_ms"] = int(time.time() * 1000.0)
        pipeline = _pipeline_ms(ev, time.perf_counter())
        if pipeline is not None:
            perf.record("server.event_pipeline_ms", pipeline)
            if include_server_timing:
                payload["server_pipeline_ms"] = pipeline
        return "event: new_mail\ndata: " + json.dumps(payload, ensure_ascii=False) + "\n\n"
    if t == "mailbox_changed":
        return 'event: mailbox_changed\ndata: {"type":"mailbox_changed"}\n\n'
    return None


class _TimedSSEResponse(StreamingResponse):
    """StreamingResponse that times each ASGI body send (never inter-frame wait)."""

    async def __call__(self, scope, receive, send):
        async def timed_send(message):
            start = time.perf_counter()
            try:
                await send(message)
            finally:
                if message.get("type") == "http.response.body" and message.get("body"):
                    perf.record(
                        "server.sse_send_ms",
                        round((time.perf_counter() - start) * 1000.0, 3),
                    )

        await super().__call__(scope, receive, timed_send)


def single_mailbox_stream(
    request: Any,
    alias: dict[str, Any],
    auth_check,
    *,
    heartbeat_s: float | None = None,
    auth_recheck_s: float | None = None,
    include_server_timing: bool = True,
    per_frame_auth: bool = False,
) -> StreamingResponse:
    """SSE stream for one mailbox.

    Event mode subscribes only to the precise hub and re-verifies authorization
    immediately before sending private frames (must return exactly True). Already
    queued adjacent new_mail frames may share one fresh re-auth (max 8); public
    short links opt into per-frame auth. Non-event mode subscribes only to the
    legacy coarse hub with the old cadence.
    """
    state = request.app.state
    events_mode = bool(getattr(state, "live_mail_active", False))
    heartbeat = SSE_HEARTBEAT_S if heartbeat_s is None else float(heartbeat_s)
    auth_recheck = SSE_AUTH_RECHECK_S if auth_recheck_s is None else float(auth_recheck_s)
    alias_id = int(alias["id"])
    address = str(alias["address"])
    account_id = int(alias.get("account_id") or 0)
    if any(k in alias for k in ("token", "code", "api_key_hash")):
        per_frame_auth = True
        include_server_timing = False

    q = None
    hub = None
    if events_mode:
        hub = getattr(state, "live_mail_hub", None)
        if hub is None:
            raise HTTPException(status_code=503, detail="live mail unavailable")
        try:
            q = hub.subscribe(alias_id)
        except LiveMailHubFull:
            raise HTTPException(status_code=429, detail="too many SSE clients")
    else:
        hub = getattr(state, "event_hub", None)
        if hub is None:
            raise HTTPException(status_code=503, detail="event hub unavailable")
        try:
            q = hub.subscribe(address, account_id)
        except EventHubFull:
            raise HTTPException(status_code=429, detail="too many SSE clients")

    async def event_generator():
        last_sent = time.monotonic()
        last_auth_check = time.monotonic()
        auth_errors = 0
        pending_event: dict[str, Any] | None = None
        try:
            yield 'event: ready\ndata: {"ok":true}\n\n'
            last_sent = time.monotonic()
            while True:
                if await request.is_disconnected():
                    break
                now = time.monotonic()
                if now - last_auth_check >= auth_recheck:
                    valid = await _timed_auth(auth_check)
                    last_auth_check = time.monotonic()
                    if valid is False:
                        yield "event: revoked\ndata: {}\n\n"
                        return
                    if valid is None:
                        auth_errors += 1
                        if auth_errors >= 3:
                            yield "event: revoked\ndata: {}\n\n"
                            return
                    else:
                        auth_errors = 0
                now = time.monotonic()
                if now - last_sent >= heartbeat:
                    yield ": keepalive\n\n"
                    last_sent = time.monotonic()
                    continue
                remaining_hb = heartbeat - (now - last_sent)
                remaining_auth = auth_recheck - (now - last_auth_check)
                timeout = max(0.5, min(remaining_hb, remaining_auth))
                timeout = min(heartbeat, timeout)
                if pending_event is not None:
                    ev = pending_event
                    pending_event = None
                else:
                    try:
                        ev = await asyncio.wait_for(q.get(), timeout=timeout)
                    except asyncio.TimeoutError:
                        continue
                if events_mode:
                    if not bool(getattr(state, "live_mail_active", False)):
                        # Event worker gave up and the watcher fallback is active:
                        # calibrate and close so the client reconnects on the
                        # coarse stream instead of waiting for precise events.
                        yield 'event: mailbox_changed\ndata: {"type":"mailbox_changed"}\n\n'
                        return
                    if not per_frame_auth and ev.get("type") == "new_mail":
                        batch = [ev]
                        while len(batch) < _MAX_PRECISE_BATCH:
                            try:
                                nxt = q.get_nowait()
                            except asyncio.QueueEmpty:
                                break
                            if nxt.get("type") == "new_mail":
                                batch.append(nxt)
                            else:
                                pending_event = nxt
                                break
                        _record_queued_metrics(batch, time.perf_counter())
                        # Verify permission once for this already-queued adjacent
                        # batch right before sending; never cached across batches.
                        valid = await _timed_auth(auth_check)
                        last_auth_check = time.monotonic()
                        if valid is False:
                            yield "event: revoked\ndata: {}\n\n"
                            return
                        if valid is not True:
                            # Reconnect and reconcile instead of losing arrival.
                            return
                        auth_errors = 0
                        if not bool(getattr(state, "live_mail_active", False)):
                            yield 'event: mailbox_changed\ndata: {"type":"mailbox_changed"}\n\n'
                            return
                        frames = []
                        for queued in batch:
                            frame = _precise_frame(
                                queued,
                                include_server_timing=include_server_timing,
                            )
                            if frame:
                                frames.append(frame)
                        if frames:
                            yield "".join(frames)
                            last_sent = time.monotonic()
                        continue
                    if ev.get("type") == "new_mail":
                        _record_queued_metrics([ev], time.perf_counter())
                    # Verify permission for THIS frame right before sending any
                    # private summary; temporary failures must never leak it.
                    valid = await _timed_auth(auth_check)
                    last_auth_check = time.monotonic()
                    if valid is False:
                        yield "event: revoked\ndata: {}\n\n"
                        return
                    if valid is not True:
                        # Reconnect and reconcile instead of losing the only arrival.
                        return
                    auth_errors = 0
                    frame = _precise_frame(
                        ev, include_server_timing=include_server_timing
                    )
                else:
                    frame = _coarse_frame(ev)
                if frame:
                    yield frame
                    last_sent = time.monotonic()
        finally:
            if hub is not None:
                hub.unsubscribe(q)

    return _TimedSSEResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-store",
            "X-Accel-Buffering": "no",
            "Connection": "keep-alive",
        },
    )

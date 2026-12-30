"""Five-minute snapshots for the authenticated admin notification route."""

import asyncio
from collections.abc import Callable, Coroutine
from time import time_ns
from typing import Any, TypeVar
from weakref import WeakKeyDictionary

from fastapi import HTTPException

from . import live_mail, mail_reader

_MS = 1_000_000
_WINDOW_NS = 300_000 * _MS
_LIMIT = 50
_CONCURRENCY = 4

_Snapshot = TypeVar("_Snapshot")
_inflight: WeakKeyDictionary = WeakKeyDictionary()

_SELECT = """
SELECT a.id AS alias_id, a.account_id, CAST(a.address AS text) AS address, a.label,
       m.id, m.created_at, m.internal_date, m.subject, m.from_json,
       m.content_state, m.content_path, am.otp
FROM archived_messages m
JOIN alias_messages am ON am.message_id = m.id
JOIN aliases a ON a.id = am.alias_id AND a.account_id = m.account_id
JOIN accounts ac ON ac.id = a.account_id
WHERE a.enabled = TRUE AND ac.enabled = TRUE
  AND m.created_at > %s AND m.created_at <= %s
"""
_ORDER = " ORDER BY m.created_at DESC, m.id DESC, a.id DESC LIMIT %s"


async def _candidates(pool, now_ns, alias_id, message_id):
    # Each request replays the whole window. The unique alias/message pair is
    # also the identity for merging overlapping snapshots after reconnecting.
    sql = _SELECT
    params = (now_ns - _WINDOW_NS, now_ns)
    if alias_id is not None:
        sql += " AND am.alias_id = %s AND am.message_id = %s"
        params += (alias_id, message_id)
        limit = 1
    else:
        sql += " AND m.content_state = 'available' AND m.content_path <> ''"
        limit = _LIMIT + 1

    before = ()
    while True:
        seek = " AND (m.created_at, m.id, a.id) < (%s, %s, %s)" if before else ""
        async with pool.connection() as conn:
            async with conn.cursor() as cur:
                await cur.execute(sql + seek + _ORDER, params + before + (limit,))
                rows = await cur.fetchall()
        if not rows:
            return
        yield rows
        if alias_id is not None or len(rows) < limit:
            return
        # Only advance if missing files left fewer than 51 readable entries.
        last = rows[-1]
        before = (last["created_at"], last["id"], last["alias_id"])


def _readable(rows, seen=None):
    if seen is None:
        return [row for row in rows if live_mail._is_readable(row)]
    out = []
    for row in rows:
        key = (str(row.get("content_state") or "").strip().lower(), row.get("content_path"))
        if key not in seen:
            seen[key] = live_mail._is_readable(row)
        if seen[key]:
            out.append(row)
    return out


async def _snapshot(request, alias_id=None, message_id=None, started=None) -> dict:
    if started is not None:
        started()
    single = alias_id is not None or message_id is not None
    state = request.app.state
    ready = []
    missing = False
    seen = {}
    async for rows in _candidates(state.pg_pool, time_ns(), alias_id, message_id):
        available = await asyncio.to_thread(_readable, rows, seen)
        missing |= len(available) != len(rows)
        ready.extend(available)
        if single and not ready:
            raise HTTPException(
                503, "archive not ready",
                headers={"Retry-After": "1", "Cache-Control": "no-store"},
            )
        if len(ready) > _LIMIT:
            break

    if not ready:
        return {"items": [], "more": False, "server_ms": time_ns() // _MS, **({"retry": True} if missing else {})}

    if single:
        entry = await state.reads.aget_vault_alias(alias_id)
        vault = {alias_id: entry} if entry else {}
    else:
        vault = {entry["alias_id"]: entry for entry in await state.reads.alist_vault_aliases()}

    semaphore = asyncio.Semaphore(_CONCURRENCY)

    async def render(row):
        async with semaphore:
            # Each pair is an arrival in its own right, including body-only OTPs.
            item = await mail_reader.item(request, row, unread=False, latest=True)
        entry = vault.get(row["alias_id"])
        if entry and (
            entry["account_id"] != row["account_id"]
            or entry["address"].strip().lower() != row["address"].strip().lower()
        ):
            raise HTTPException(409, "vault membership changed")
        return {
            "alias_id": row["alias_id"],
            "account_id": row["account_id"],
            "address": row["address"],
            "is_vaulted": entry is not None,
            "note": (entry["note"] if entry else row["label"]) or "",
            "message_id": row["id"],
            "received_ms": row["internal_date"] // _MS,
            "archived_ms": row["created_at"] // _MS,
            "sender": item["from"],
            "subject": item["subject"],
            "otp": item["otp"],
        }

    page = ready[:_LIMIT]
    items = await asyncio.gather(*(render(row) for row in page))
    # Verify that the exact pair, its code source and vault status survived the parse.
    if single:
        latest = [r async for batch in _candidates(pool=state.pg_pool, now_ns=time_ns(),
                  alias_id=alias_id, message_id=message_id) for r in batch]
        if not latest or latest[0] != page[0] or await state.reads.aget_vault_alias(alias_id) != vault.get(alias_id):
            return {"items": [], "more": False, "server_ms": time_ns() // _MS}
    # The window can expire while waiting for the MIME parser.
    now = time_ns()
    cutoff = now - _WINDOW_NS
    return {
        "items": [item for row, item in zip(page, items) if row["created_at"] > cutoff],
        "more": len(ready) > _LIMIT and ready[_LIMIT]["created_at"] > cutoff,
        "server_ms": now // _MS,
        **({"retry": True} if missing else {}),
    }


async def recent_arrivals(request, *, alias_id=None, message_id=None) -> dict:
    """Return a fresh snapshot or revalidate one exact pair before copying."""
    single = alias_id is not None or message_id is not None
    if single and not all(
        type(value) is int and 0 < value < 2**63 for value in (alias_id, message_id)
    ):
        raise HTTPException(400, "expected a positive alias_id and message_id")
    if single:
        return await _snapshot(request, alias_id, message_id)

    return await coalesced_snapshot(
        ("arrivals", id(request.app.state)),
        lambda started: _snapshot(request, started=started),
    )


async def coalesced_snapshot(
    token, fetch: Callable[[Callable[[], None]], Coroutine[Any, Any, _Snapshot]],
) -> _Snapshot:
    """Only share waiting work. A request after a write must get a fresh snapshot."""
    loop = asyncio.get_running_loop()
    pending = _inflight.get(loop)
    if pending is None:
        pending = _inflight[loop] = {}
    entry = pending.get(token)
    if entry is None or entry["started"] or entry["task"].done():
        entry = {"started": False, "waiters": 0}
        task = asyncio.create_task(
            fetch(lambda: entry.__setitem__("started", True))
        )
        entry["task"] = task
        pending[token] = entry

        def finished(done: asyncio.Task[_Snapshot], saved=entry) -> None:
            if pending.get(token) is saved:
                pending.pop(token, None)
            if not done.cancelled():
                done.exception()

        task.add_done_callback(finished)
    else:
        task = entry["task"]
    entry["waiters"] += 1
    try:
        return await asyncio.shield(task)
    finally:
        entry["waiters"] -= 1
        if not entry["waiters"] and not task.done():
            if pending.get(token) is entry:
                pending.pop(token, None)
            task.cancel()

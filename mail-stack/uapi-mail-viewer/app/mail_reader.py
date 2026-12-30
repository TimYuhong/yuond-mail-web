"""Shared list/detail helpers for pagination, preview and read-marking.

Kept out of ``main`` so the route wiring stays in ``main.py`` while the
pagination/preview/read logic is testable in isolation.  Every helper lazily
imports ``main`` inside the function body, so it reuses the exact same MIME
parse semaphore and parse cache as the existing endpoints (no duplicate parsing
and no extra concurrency).
"""

from __future__ import annotations

import base64
import json
import time
import re

from fastapi import HTTPException

from .mail_parser import (
    build_safe_html_document,
    clean_otp,
    format_address_list,
    format_ts,
)

# Mirrors the hardcoded "LIMIT 200" on the legacy list endpoints so a
# pathological ?limit=... cannot force unbounded row fetches + OTP parsing.
MAX_PAGE_LIMIT = 200

_UNKNOWN_SUBJECT = "(无主题)"

# Cursor payload is base64url("internal_date_ns:message_id"); keep it small and
# strictly URL-safe.
_CURSOR_RE = re.compile(r"^[A-Za-z0-9_-]+={0,2}$")
_CURSOR_MAX_LEN = 128
_BIGINT_MAX = (1 << 63) - 1


def _main():
    from . import main

    return main


def _encode_cursor(internal_date: int, msg_id: int, *extra_ids: int) -> str:
    payload = ":".join(str(int(n)) for n in (internal_date, msg_id, *extra_ids)).encode("ascii")
    return base64.urlsafe_b64encode(payload).decode("ascii")


def _decode_cursor(cursor: str, *, fields: int = 2) -> tuple[int, ...]:
    """Strictly validate an opaque cursor; 400 on any malformed input.

    Enforces a length cap, the URL-safe base64 alphabet, a canonical
    ``<date>:<id>[:<id>...]`` payload (ASCII digits only, no sign, no leading zeros) and
    64-bit integer ranges.
    """
    if (
        not isinstance(cursor, str)
        or not cursor
        or len(cursor) > _CURSOR_MAX_LEN
        or not _CURSOR_RE.fullmatch(cursor)
    ):
        raise HTTPException(status_code=400, detail="invalid cursor")
    try:
        raw = base64.urlsafe_b64decode(cursor.encode("ascii")).decode("ascii")
    except Exception as exc:
        raise HTTPException(status_code=400, detail="invalid cursor") from exc
    parts = raw.split(":")
    if len(parts) != fields or any(
        not part.isdigit() or (len(part) > 1 and part[0] == "0") for part in parts
    ):
        raise HTTPException(status_code=400, detail="invalid cursor")
    values = tuple(map(int, parts))
    if values[0] > _BIGINT_MAX or any(not 1 <= n <= _BIGINT_MAX for n in values[1:]):
        raise HTTPException(status_code=400, detail="invalid cursor")
    return values


async def page(request, alias: dict, limit: int, cursor: str | None) -> dict:
    """One page of an alias's messages, newest first, keyed by (internal_date, id).

    Returns ``{"alias_id", "address", "messages", "next_cursor", "total_count",
    "max_message_id"}``.  ``total_count`` and ``max_message_id`` always cover the
    whole mailbox (not just this page).  Both queries run inside one explicit
    ``REPEATABLE READ, READ ONLY`` transaction so they share a single snapshot.
    """
    aid = int(alias["id"])
    address = alias.get("address") or ""
    limit = max(1, min(int(limit), MAX_PAGE_LIMIT))

    cursor_date: int | None = None
    cursor_id: int | None = None
    if cursor is not None and cursor.strip():
        cursor_date, cursor_id = _decode_cursor(cursor.strip())

    pool = request.app.state.pg_pool
    async with pool.connection() as conn:
        async with conn.cursor() as cur:
            # Single snapshot for both the aggregate and the page. psycopg3
            # (autocommit off) already opens a transaction on this first
            # execute, so SET TRANSACTION must be that first statement.
            await cur.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
            # Local to this transaction only: avoids parallel Bitmap startup
            # overhead for this targeted alias page (100k-mailbox stress test).
            await cur.execute("SET LOCAL max_parallel_workers_per_gather = 0")

            await cur.execute(
                "SELECT COUNT(*) AS total_count, "
                "COALESCE(MAX(message_id), 0) AS max_message_id "
                "FROM alias_messages WHERE alias_id = %s",
                (aid,),
            )
            agg = await cur.fetchone()
            total_count = int(agg["total_count"] or 0) if agg else 0
            max_message_id = int(agg["max_message_id"] or 0) if agg else 0

            if cursor_date is None:
                await cur.execute(
                    """
                    SELECT m.id, m.subject, m.from_json, m.internal_date,
                           m.content_path, m.content_state, am.otp
                    FROM alias_messages am
                    JOIN archived_messages m ON m.id = am.message_id
                    WHERE am.alias_id = %s
                    ORDER BY m.internal_date DESC, m.id DESC
                    LIMIT %s
                    """,
                    (aid, limit + 1),
                )
            else:
                await cur.execute(
                    """
                    SELECT m.id, m.subject, m.from_json, m.internal_date,
                           m.content_path, m.content_state, am.otp
                    FROM alias_messages am
                    JOIN archived_messages m ON m.id = am.message_id
                    WHERE am.alias_id = %s
                      AND (m.internal_date < %s OR (m.internal_date = %s AND m.id < %s))
                    ORDER BY m.internal_date DESC, m.id DESC
                    LIMIT %s
                    """,
                    (aid, cursor_date, cursor_date, cursor_id, limit + 1),
                )
            rows = await cur.fetchall()

    has_more = len(rows) > limit
    rows = rows[:limit]

    reads = getattr(request.app.state, "reads", None)
    read_ids = await reads.aget_read_set(aid) if reads is not None else set()

    msgs = [
        await item(request, {**row, "alias_id": aid}, int(row["id"]) not in read_ids, latest=cursor_date is None and index == 0)
        for index, row in enumerate(rows)
    ]

    next_cursor = None
    if has_more and rows:
        last = rows[-1]
        next_cursor = _encode_cursor(int(last["internal_date"]), int(last["id"]))

    return {
        "alias_id": aid,
        "address": address,
        "messages": msgs,
        "next_cursor": next_cursor,
        "total_count": total_count,
        "max_message_id": max_message_id,
    }


def headers(row: dict) -> dict[str, str]:
    """Render sender and subject without reading the MIME file or extracting OTPs."""
    try:
        senders = json.loads(row.get("from_json") or "[]")
        sender = format_address_list(senders) if isinstance(senders, list) else ""
    except (TypeError, ValueError, RecursionError):
        sender = ""
    return {"from": sender or "-", "subject": row.get("subject") or _UNKNOWN_SUBJECT}


async def item(request, row: dict, unread: bool, *, measure_otp: bool = False, latest: bool = True) -> dict:
    """Render one list item (same shape as the legacy list endpoints) with OTP cleaned."""
    main = _main()
    start = time.perf_counter() if measure_otp else None
    otp = await main._clean_message_row_otp(row, latest=latest)
    if start is not None:
        main.perf.record("server.otp_ms", (time.perf_counter() - start) * 1000)
    return {
        "id": int(row["id"]),
        **headers(row),
        "received_at": format_ts(row.get("internal_date")),
        "otp": otp,
        "content_state": row.get("content_state") or "",
        "unread": unread,
    }


async def preview(request, row: dict) -> dict:
    """Full detail payload plus sanitised ``html``.  Never marks the message read.

    Returns every field of the legacy detail payload that is derivable from
    ``row`` alone -- ``id``, ``address``, ``subject``, ``from``, ``to``,
    ``received_at``, ``otp``, ``has_html``, ``text``, ``attachments`` -- plus
    ``html``.  The caller adds the route-specific ``alias_id`` (admin only) and
    ``html_url`` (admin/public use different paths).  ``html`` is the same
    ``build_safe_html_document`` output served by the legacy ``/html`` endpoints;
    building it reads only the local ``.eml`` and never loads external resources.
    """
    main = _main()
    html_body, text_body, attachments = await main._parse_eml_content(
        row.get("content_path") or ""
    )
    try:
        to_list = json.loads(row.get("to_json") or "[]")
    except Exception:
        to_list = []
    address = row.get("address") or ""
    return {
        "id": int(row["id"]),
        "address": address,
        **headers(row),
        "to": format_address_list(to_list) or address,
        "received_at": format_ts(row.get("internal_date")),
        "otp": clean_otp(row.get("otp") or "", row.get("subject") or "", text_body, html_body),
        "has_html": bool(html_body),
        "text": text_body,
        "attachments": attachments,
        "html": build_safe_html_document(html_body, text_body),
    }


async def mark_read(request, address: str, msg_id: int) -> int:
    """Verify the message belongs to ``address`` and mark it read; returns alias_id.

    Cache invalidation / SSE refresh is the caller's responsibility.
    """
    main = _main()
    addr = address.strip().lower()
    if not addr:
        raise HTTPException(status_code=400, detail="missing address")
    row = await main._fetch_message_row(request.app.state.pg_pool, addr, msg_id)
    aid = int(row["alias_id"])
    # A Go open can span an alias reassignment. Never apply its write to
    # a new recipient, even when they received the same archived message.
    expected = getattr(request, "headers", {}).get("x-yuond-delivery-alias")
    if expected is not None and expected != str(aid):
        raise HTTPException(status_code=409, detail="delivery changed")
    await request.app.state.reads.amark_read(aid, [msg_id])
    return aid

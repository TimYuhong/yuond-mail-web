"""Admin history across enabled aliases. Listing never opens a MIME file."""

import asyncio
from datetime import datetime, timezone
import re

from fastapi import HTTPException
from fastapi.responses import JSONResponse

from . import mail_reader, recent_arrivals

_MEMBERSHIP = """
FROM archived_messages m
JOIN alias_messages am ON am.message_id = m.id
JOIN aliases a ON a.id = am.alias_id AND a.account_id = m.account_id
JOIN accounts ac ON ac.id = a.account_id
WHERE a.enabled = TRUE AND ac.enabled = TRUE
"""
_SELECT = """
SELECT a.id AS alias_id, a.account_id, CAST(a.address AS text) AS address,
       m.id, m.created_at, m.internal_date, m.subject, m.from_json
""" + _MEMBERSHIP
_ORDER = " ORDER BY m.created_at DESC, m.id DESC, am.alias_id DESC LIMIT %s"
_BATCH = 400
_SMALL_SET = 256


def _key(row):
    # Two recipients of a single archived message are separate deliveries.
    return row["created_at"], row["id"], row["alias_id"]


def _cursor(key, inclusive=False):
    return ("i" if inclusive else "n") + mail_reader._encode_cursor(*key)


def _decode(cursor):
    if cursor is None:
        return None, False
    if not cursor or cursor[0] not in ("i", "n"):
        raise HTTPException(400, "invalid cursor")
    key = mail_reader._decode_cursor(cursor[1:], fields=3)
    inclusive = cursor[0] == "i"
    if _cursor(key, inclusive) != cursor:
        raise HTTPException(400, "invalid cursor")
    return key, inclusive


def _vault_head(aliases, size):
    """Read a dense vault from the archive index without penalizing sparse vaults.

    A direct am.alias_id filter can join and sort the whole archive. Filtering
    a.id alone can instead walk the entire index when a vault is empty. Try
    the newest bounded window, then fall back to the original query *only*
    when that window cannot supply a full batch including the lookahead.
    Both branches see the same database snapshot. Split on the full message
    key so recipients of a single message always stay on the same side.
    """
    ids = "(" + ",".join(["%s"] * len(aliases)) + ")"
    sql = f"""
    WITH head AS (
        {_SELECT}
          AND a.id IN {ids}
          AND (m.created_at, m.id) >= (
              SELECT created_at, id FROM (
                  SELECT created_at, id FROM archived_messages
                  ORDER BY created_at DESC, id DESC LIMIT {_BATCH}
              ) newest ORDER BY created_at, id LIMIT 1
          )
          {_ORDER}
    ), fallback AS (
        {_SELECT}
          AND am.alias_id IN {ids}
          AND (SELECT count(*) FROM head) < %s
          {_ORDER}
    )
    SELECT * FROM head WHERE (SELECT count(*) FROM head) = %s
    UNION ALL SELECT * FROM fallback
    ORDER BY created_at DESC, id DESC, alias_id DESC
    """
    return sql, (*aliases, size, *aliases, size, size, size)


async def _candidates(app, remaining, cursor, after, account_id, scope, state, q):
    before, inclusive = _decode(cursor)
    sql, params = _SELECT, ()
    if after is not None:
        # New-arrival probes must stop at the pinned delivery, even if a
        # sparse read-state filter would otherwise scan all older messages.
        lower, pinned = _decode(after)
        if not pinned:
            raise HTTPException(400, "after requires a first_cursor")
        sql += (" AND (m.created_at, m.id) >= (%s, %s)"
                " AND (m.created_at, m.id, am.alias_id) > (%s, %s, %s)")
        params += lower[:2] + lower
    if account_id is not None:
        sql += " AND m.account_id = %s"
        params += (account_id,)

    # Small positive sets can be pushed down to PostgreSQL. Never send a partial
    # list: for larger sets, seek through bounded batches and check SQLite below.
    aliases = None
    if scope == "vault":
        aliases = await app.reads.alist_vault_alias_ids_after(0, _SMALL_SET + 1)
        if not aliases:
            return
        if len(aliases) > _SMALL_SET:
            aliases = None
    if state == "read":
        pairs = await app.reads.alist_read_pairs_after(limit=_SMALL_SET + 1)
        if not pairs:
            return
        if len(pairs) <= _SMALL_SET:
            # Intersect only complete positive sets. Pushing two separate
            # predicates can make PostgreSQL scan the entire vault first.
            if aliases is not None:
                allowed = set(aliases)
                pairs = [pair for pair in pairs if pair[0] in allowed]
                if not pairs:
                    return
                aliases = None
            # VALUES allows a semi-join on the pair index instead of expanding
            # a row IN list into hundreds of OR branches. Always recheck flags.
            values = ",".join(["(%s,%s)"] * len(pairs))
            sql += f" AND (am.alias_id, am.message_id) IN (VALUES {values})"
            params += tuple(n for pair in pairs for n in pair)
    if aliases is not None:
        sql += " AND am.alias_id IN (" + ",".join(["%s"] * len(aliases)) + ")"
        params += tuple(aliases)

    # Keep spaces in multiword searches and escape LIKE metacharacters. Split
    # only at sender formatting boundaries. Escaped JSON still needs rendering
    # (e.g. unicode escapes), and JSON field names are not searchable headers.
    fragment = max((s.strip() for s in re.split(r"[<>,]", q)), key=len)
    if fragment and fragment not in mail_reader._UNKNOWN_SUBJECT and fragment != "-":
        literal = fragment.replace("!", "!!").replace("%", "!%").replace("_", "!_")
        sql += """ AND (LOWER(CAST(a.address AS text)) LIKE %s ESCAPE '!'
                         OR LOWER(m.subject) LIKE %s ESCAPE '!'
                         OR LOWER(m.from_json) LIKE %s ESCAPE '!'
                         OR m.from_json LIKE %s ESCAPE '!')"""
        params += (f"%{literal}%",) * 3 + (r"%\%",)

    size = remaining()
    while True:
        seek, args = "", ()
        if before:
            # Expose the two-column archive index boundary to the planner; the
            # third key belongs to a different table. Only a pinned first row
            # is inclusive. All other page / batch boundaries are exclusive.
            op = "<=" if inclusive else "<"
            seek = (" AND (m.created_at, m.id) <= (%s, %s)"
                    f" AND (m.created_at, m.id, am.alias_id) {op} (%s, %s, %s)")
            args = before[:2] + before
        if (aliases and state == "all" and not q and before is None
                and after is None and account_id is None):
            statement, values = _vault_head(aliases, size)
        else:
            statement, values = sql + seek + _ORDER, params + args + (size,)
        async with app.pg_pool.connection() as conn:
            async with conn.cursor() as cur:
                await cur.execute(statement, values)
                rows = await cur.fetchall()
        if not rows:
            return
        needed = remaining()
        yield rows
        if len(rows) < size:
            return
        before, inclusive = _key(rows[-1]), False
        # If the page is nearly full, avoid reading four whole batches for
        # just a few more matching rows. Allow for half the observed hit rate.
        # Empty or sparse batches retain the original 4x growth up to the cap.
        left = remaining()
        hits = needed - left
        next_size = min(_BATCH, size * 4)
        if hits:
            estimate = (2 * left * size + hits - 1) // hits
            next_size = min(next_size, max(size, estimate))
        size = next_size


async def _page(app, limit, cursor, after, account_id, scope, state, q):
    items = []
    first = last = None

    def remaining():
        return limit + 1 - len(items)  # Include the following page's first match.

    async for rows in _candidates(app, remaining, cursor, after, account_id, scope, state, q):
        read, vault = await app.reads.ainbox_flags([(r["alias_id"], r["id"]) for r in rows])
        for row in rows:
            aid, mid = row["alias_id"], row["id"]
            vaulted = aid in vault
            if scope != "all" and (scope == "vault") != vaulted:
                continue
            unread = (aid, mid) not in read
            if state != "all" and (state == "unread") != unread:
                continue
            if vaulted and vault[aid] != (row["account_id"], row["address"].strip().lower()):
                raise HTTPException(409, "vault membership changed")

            headers = mail_reader.headers(row)
            if q and not any(q in text.lower() for text in (*headers.values(), row["address"])):
                continue
            if len(items) == limit:
                return {"items": items, "first_cursor": first, "next_cursor": _cursor(last)}
            last = _key(row)
            if not items:
                first = _cursor(last, inclusive=True)
            seconds, ns = divmod(row["internal_date"], 1_000_000_000)
            received = datetime.fromtimestamp(seconds, timezone.utc).replace(microsecond=ns // 1_000)
            items.append({
                "id": mid,
                "alias_id": aid,
                "account_id": row["account_id"],
                "address": row["address"],
                "is_vaulted": vaulted,
                **headers,
                "received_at": received.isoformat(timespec="milliseconds"),
                "archived_ms": row["created_at"] // 1_000_000,
                "archived_ns": str(row["created_at"]),
                "unread": unread,
            })
    return {"items": items, "first_cursor": first, "next_cursor": None}


async def page(
    request, *, limit=30, cursor=None, after=None, account_id=None,
    scope="all", state="all", q="", as_json=False, busy=False,
):
    app = request.app.state
    if "\x00" in q:
        raise HTTPException(400, "invalid search")
    args = (limit, cursor, after, account_id, scope, state, q.strip().lower())
    if not hasattr(app, "inbox_slots"):
        app.inbox_slots = asyncio.Semaphore(4)

    async def fetch(started):
        # Bound the join window once per waiting query, outside the DB
        # semaphore. Arrivals cannot extend it. Never delay new-mail probes
        # or arbitrary searches and never share a read that already started.
        if busy and as_json and after is None and not q:
            await asyncio.sleep(0.032)
        async with app.inbox_slots:
            started()
            data = await _page(app, *args)
        # Each queued HTTP request has already passed its own admin check.
        # Share immutable JSON bytes only, never response headers or a result
        # from an earlier read. Non-HTTP callers still receive the original dict.
        return JSONResponse(data).body if as_json else data

    return await recent_arrivals.coalesced_snapshot(("inbox", id(app), as_json, *args), fetch)


async def mark_unread(request, address, msg_id):
    """Resolve the exact active delivery server-side, never by message ID alone."""
    addr = address.strip().lower()
    if not addr or not 0 < msg_id < 2**63 or "\x00" in addr:
        raise HTTPException(400, "invalid address or message id")
    sql = ("SELECT a.id AS alias_id " + _MEMBERSHIP
           + " AND LOWER(CAST(a.address AS text)) = %s AND m.id = %s LIMIT 1")
    app = request.app.state
    async with app.pg_pool.connection() as conn:
        async with conn.cursor() as cur:
            await cur.execute(sql, (addr, msg_id))
            rows = await cur.fetchall()
    if not rows:
        raise HTTPException(404, "message not found")
    aid = rows[0]["alias_id"]
    await app.reads.aunmark_read(aid, msg_id)
    return aid

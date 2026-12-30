"""589b2e7 and 2e9a49f. Exercise both account schemas on a disposable PostgreSQL.

Run with the same prerequisites as console-pg.py. Only the paged upstream
transport is simulated. The real handler, classification SQL, unread calculation
and SQLite vault checks run in-process. Login is covered by console-v72.py.
"""

import asyncio
from contextlib import closing
import json
import os
from pathlib import Path
import runpy
from types import SimpleNamespace
from unittest.mock import patch

from starlette.datastructures import QueryParams

lab = runpy.run_path(str(Path(__file__).with_name("console-pg.py")))
main = lab["main"]
from app.mail_stats import MailStats  # noqa: E402
from test_vault import FakeUpstreamClient, _alias_items, _aliases_upstream_handler  # noqa: E402

SIZES = (0, 1, 499, 500, 501, 1003)
SCOPES = ({}, {"query": "LaBeL 50"}, {"account_id": "4"}, {"account_id": "2", "query": "missing"})


async def verify(pool, n, modern, reads, checks):
    rows = _alias_items(n)
    unread = {}
    vaulted = set()
    for row in rows:
        i = row["id"]
        row["account_id"] = owner = 1 + (i - 1) % 4
        if i % 13 == 3:
            vaulted.add(i)
            reads.add_vault_alias(i, row["address"], owner, "private")
        # Two deliveries for every seventh alias, one of them read on multiples
        # of 21. Include a late unread delivery beyond the first upstream page.
        if i % 7 == 0 and i % 3 == 0:
            reads.mark_read(i, [2 * i])
        unread[i] = (2 - int(i % 3 == 0)) if i % 7 == 0 else int(i == 501)
    async with pool.connection() as db:
        await db.execute("TRUNCATE aliases, alias_messages")
        await db.execute(
            """
            INSERT INTO aliases SELECT i, 'alias'||i||'@example.com'
            FROM generate_series(1, %s::int) i
        """,
            (n,),
        )
        await db.execute("""
            INSERT INTO alias_messages
            SELECT id,id*2 FROM aliases WHERE id%7=0 OR id=501
            UNION ALL SELECT id,id*2+1 FROM aliases WHERE id%7=0
        """)

    # One schema uses the full incremental stats service, the other exercises
    # the no-event path. Neither supplies hard-coded counts to the handler.
    stats = MailStats(pool, reads) if modern else None
    upstream = FakeUpstreamClient(_aliases_upstream_handler(rows))
    app = SimpleNamespace(state=SimpleNamespace(reads=reads, pg_pool=pool, proxy_http_client=upstream))
    known_custom = {1, 3, 4} if modern else {1, 3}
    with patch.object(main, "_mail_stats", stats):
        for scope in SCOPES:
            base = [
                r
                for r in rows
                if ("account_id" not in scope or r["account_id"] == int(scope["account_id"]))
                and scope.get("query", "").lower() in r["label"]
            ]
            external = [r for r in base if r["id"] not in vaulted]
            groups = {
                "all": external,
                "custom": [r for r in external if r["account_id"] in known_custom],
                "icloud": [r for r in external if r["account_id"] not in known_custom],
                "unread": [r for r in external if unread[r["id"]]],
            }
            counts = {mode: len(group) for mode, group in groups.items()}
            for mode, expected in groups.items():
                # Full concatenation plus probes at offsets independent of the
                # internal 500-row upstream page size, including past the end.
                joined = []
                pages = [(i, 127) for i in range(0, max(1, len(expected)), 127)]
                for offset, limit in pages + [(1, 2), (499, 3), (len(expected), 1)]:
                    query = QueryParams({**scope, "filter": mode, "offset": offset, "limit": limit})
                    response = await main.proxy_uapi_list_aliases(
                        SimpleNamespace(app=app, headers={}, query_params=query)
                    )
                    case = (modern, n, scope, mode, offset, limit)
                    assert response.status_code == 200 and response.headers["cache-control"] == "no-store", (
                        case
                    )
                    data = json.loads(response.body)["data"]
                    target = [{**r, "unread": unread[r["id"]]} for r in expected[offset : offset + limit]]
                    assert data["items"] == target and data["counts"] == counts, case
                    assert data["pagination"] == dict(
                        offset=offset,
                        limit=limit,
                        total=len(expected),
                        has_more=offset + limit < len(expected),
                    ), case
                    if limit == 127:
                        joined.extend(r["id"] for r in data["items"])
                    if [r for r in base[offset : offset + limit] if r in expected] != expected[
                        offset : offset + limit
                    ]:
                        checks["wrong_if_paged_first"] += 1
                    checks["pages"] += 1
                assert joined == [r["id"] for r in expected]
                checks["complete_lists"] += 1
    assert all("filter" not in dict(call["params"]) for call in upstream.calls)


async def run(dsn):
    pool = lab["create_pg_pool"](dsn, min_size=1, max_size=2)
    checks = {"pages": 0, "complete_lists": 0, "wrong_if_paged_first": 0}
    await pool.open(wait=True)
    try:
        async with pool.connection() as db:
            await db.execute("""
                CREATE TABLE accounts (id bigint PRIMARY KEY, email text, imap_username text);
                INSERT INTO accounts VALUES
                  (1,' CUSTOM@one.test ','other'), (2,'two@test','two'),
                  (3,'three@test',' InBoX@three.test '), (4,'four@test','four');
                CREATE TABLE aliases (id bigint PRIMARY KEY, address text);
                CREATE TABLE alias_messages(alias_id bigint, message_id bigint,
                                            PRIMARY KEY(alias_id, message_id))
            """)
        for modern in (False, True):
            if modern:
                async with pool.connection() as db:
                    await db.execute("ALTER TABLE accounts ADD COLUMN mailbox_type text")
                    await db.execute("UPDATE accounts SET mailbox_type=' Custom ' WHERE id=4")
            for n in SIZES:
                with closing(lab["ReadStateStore"](":memory:")) as reads:
                    await verify(pool, n, modern, reads, checks)
    finally:
        await pool.close()
    assert checks["wrong_if_paged_first"] > 0
    print(json.dumps({"schemas": 2, "sizes": SIZES, **checks}))


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Assertions must be enabled")
    for name in list(os.environ):
        if name.startswith("PG"):
            del os.environ[name]
    with lab["database"]() as (dsn, _):
        asyncio.run(run(dsn))

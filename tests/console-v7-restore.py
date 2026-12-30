"""Disposable PostgreSQL template + SQLite recovery drill for the inbox.

Same prerequisites as console-pg.py. Run as non-root with assertions enabled.
No path, DSN, session, credentials, real archive or external service accepted.
"""
import asyncio
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import runpy
import sqlite3
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from urllib.parse import urlsplit

import httpx
import psycopg


def copy_state(source, destination):
    # SQLite online backup includes committed changes still in the WAL.
    with (closing(sqlite3.connect(Path(source).as_uri() + "?mode=ro", uri=True)) as src,
          closing(sqlite3.connect(destination)) as dst):
        src.backup(dst)
        assert dst.execute("PRAGMA integrity_check").fetchone() == ("ok",)


def state_rows(path):
    with closing(sqlite3.connect(Path(path).as_uri() + "?mode=ro", uri=True)) as db:
        return {name: db.execute(f"SELECT * FROM {name} ORDER BY 1, 2").fetchall()
                for name in ("meta", "read_messages", "vault_aliases", "short_links", "staged_maddy_relays")}


def archive(dsn):
    # Check every delivery in inbox order without writing addresses, session
    # data, mail or credentials into logs or comparison artifacts.
    digest = hashlib.sha256()
    with psycopg.connect(dsn) as conn, conn.cursor() as cur:
        counts = cur.execute("""
            SELECT (SELECT count(*) FROM accounts), (SELECT count(*) FROM aliases),
                   (SELECT count(*) FROM archived_messages), (SELECT count(*) FROM alias_messages),
                   (SELECT count(*) FROM admin_sessions)
        """).fetchone()
        assert counts == (6, 240, 60000, 60001, 0), counts
        with cur.copy("""
            COPY (
              SELECT m.created_at, m.id, a.id, a.account_id, a.address, a.enabled,
                     m.subject, m.internal_date, am.mailbox_uid
              FROM archived_messages m
              JOIN alias_messages am ON am.message_id=m.id
              JOIN aliases a ON a.id=am.alias_id AND a.account_id=m.account_id
              ORDER BY m.created_at DESC, m.id DESC, a.id DESC
            ) TO STDOUT (FORMAT BINARY)
        """) as rows:
            for chunk in rows:
                digest.update(chunk)
    return digest.digest()


async def pages(test, dsn, store):
    pool = test["create_pg_pool"](dsn, min_size=1, max_size=2)
    await pool.open(wait=True)
    try:
        state = SimpleNamespace(pg_pool=pool, reads=store)
        request = SimpleNamespace(app=SimpleNamespace(state=state))

        async def fetch(**query):
            return query, await test["inbox"].page(request, **query)

        first = await fetch(limit=1)
        second = await fetch(limit=1, cursor=first[1]["next_cursor"])
        assert [(row["id"], row["alias_id"], row["unread"]) for row in
                first[1]["items"] + second[1]["items"]] == [(60000, 240, True), (60000, 234, False)]
        results = [first, second, await fetch(scope="vault"), await fetch(state="read"),
                   await fetch(scope="external", state="unread", account_id=6, q="通知 59")]
        assert all(page["items"] for _, page in results)
        return results
    finally:
        await pool.close()


def drill():
    if not __debug__:
        raise SystemExit("Python assertions must be enabled")
    for name in list(os.environ):
        if name.startswith("PG"):
            del os.environ[name]
    tests = Path(__file__).resolve().parent
    test = runpy.run_path(str(tests / "console-pg.py"))
    login = runpy.run_path(str(tests / "console-auth.py"))["go_login"]
    with TemporaryDirectory(prefix="v7-drill-") as temp, test["database"]() as (dsn, pg):
        live = Path(temp) / "live.db"
        backup = Path(temp) / "snapshot.db"
        with closing(test["ReadStateStore"](str(live))) as reads:
            with login(pg=pg, check_viewer=True):
                test["seed"](dsn, reads, sessions=1)
            # All login sessions have been revoked. One archive has a second,
            # read recipient on the same account, across the first page edge.
            with psycopg.connect(dsn) as conn:
                conn.execute("""INSERT INTO alias_messages(alias_id, message_id, mailbox_uid, created_at)
                                SELECT 234, id, 251, created_at FROM archived_messages WHERE id=60000""")
                conn.execute("UPDATE aliases SET mailbox_uid_next=252 WHERE id=234")
            reads.seed_old_reads([(234, 60000)])
            reads.get_or_create_short_code(1, (1).to_bytes(8, "big"))
            reads.save_staged_maddy_relay(1, "test@example.test", "imap.test", 993, "v1.fixture")
            previous = asyncio.run(pages(test, dsn, reads))
            expected = archive(dsn)
            expected_rows = state_rows(live)
            assert len(expected_rows["read_messages"]) == 153
            assert len(expected_rows["vault_aliases"]) == 48

            # Both datasets are quiescent. No PG connection remains in the
            # source, and only the disposable cluster's owner is connected.
            with psycopg.connect(dsn, dbname="postgres", autocommit=True) as admin:
                admin.execute("CREATE DATABASE v7_snapshot TEMPLATE yuond_console_test ALLOW_CONNECTIONS false")
            copy_state(live, backup)
            with psycopg.connect(dsn) as conn:
                conn.execute("UPDATE archived_messages SET subject='modified', created_at=1 WHERE id=60000")
            reads.unmark_read(234, 60000)
            reads.remove_vault_alias(240)
            assert archive(dsn) != expected
            assert state_rows(live) != expected_rows

        # Keep the mutated original under a different name. The Go test
        # binary opens only yuond_console_test, never a caller-selected DSN.
        with psycopg.connect(dsn, dbname="postgres", autocommit=True) as admin:
            admin.execute("ALTER DATABASE yuond_console_test RENAME TO v7_modified")
            admin.execute("CREATE DATABASE yuond_console_test TEMPLATE v7_snapshot")
        assert archive(dsn) == expected
        comparison = SimpleNamespace()
        with login(pg=pg, check_viewer=True, comparison=comparison) as (session, cookies):
            origin = urlsplit(session)
            assert origin.scheme == "http" and origin.hostname == "127.0.0.1" and origin.port
            # This new WAL store is owned only by the test harness. Restore
            # via SQLite itself, preserving the live reader's file identity.
            restored = comparison.reads
            copy_state(backup, restored.db_path)
            assert state_rows(restored.db_path) == expected_rows
            assert asyncio.run(pages(test, dsn, restored)) == previous
            endpoint = f"http://127.0.0.1:{origin.port}/admin/api/v1/mail-box/inbox"
            with httpx.Client(trust_env=False, timeout=10) as client:
                for params, expected_page in previous:
                    reply = client.get(endpoint, params=params, headers={"Cookie": cookies[0]})
                    assert reply.status_code == 200
                    assert reply.headers["cache-control"] == "no-store"
                    assert reply.json() == expected_page
            assert state_rows(restored.db_path) == expected_rows
        assert archive(dsn) == expected
    print(json.dumps({"restore": "ok", "deliveries": 60001, "read": 153, "vault": 48,
                      "sqlite_tables": len(expected_rows), "pages_per_backend": len(previous)}))


if __name__ == "__main__":
    drill()

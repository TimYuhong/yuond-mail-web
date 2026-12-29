import asyncio
import sqlite3
import sys
import unittest
from contextlib import asynccontextmanager
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from fastapi import HTTPException

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app import live_mail, main, recent_arrivals as arrivals  # noqa: E402

NOW = 1_800_000_000_123_456_789
MS = 1_000_000
WINDOW = 300_000 * MS


class Archive:
    """Run the actual selection, joins and ordering against in-memory tables."""

    def __init__(self):
        self.calls = []
        self.db = sqlite3.connect(":memory:")
        self.db.row_factory = sqlite3.Row
        self.db.executescript("""
            CREATE TABLE accounts (id INTEGER PRIMARY KEY, enabled INTEGER);
            CREATE TABLE aliases (
                id INTEGER PRIMARY KEY, account_id INTEGER, address TEXT, label TEXT, enabled INTEGER
            );
            CREATE TABLE archived_messages (
                id INTEGER PRIMARY KEY, account_id INTEGER, created_at INTEGER, internal_date INTEGER,
                subject TEXT, from_json TEXT, content_state TEXT, content_path TEXT
            );
            CREATE TABLE alias_messages (
                alias_id INTEGER, message_id INTEGER, otp TEXT, created_at INTEGER,
                PRIMARY KEY (alias_id, message_id)
            );
            INSERT INTO accounts VALUES (11, 1), (12, 1);
            INSERT INTO aliases VALUES
                (1, 11, 'external', 'work', 1), (2, 11, 'personal', 'hidden', 1),
                (3, 12, 'other', NULL, 1);
        """)

    def add(self, mid, archived=NOW, *, received=NOW, aid=1, otp="", state="available"):
        self.db.execute(
            "INSERT INTO archived_messages VALUES (?, 11, ?, ?, ?, ?, ?, ?)",
            (mid, archived, received, f"Message {mid}", '["Sender"]', state, f"{mid}.eml"),
        )
        self.db.execute(
            "INSERT INTO alias_messages VALUES (?, ?, ?, ?)", (aid, mid, otp, NOW - 2 * WINDOW)
        )

    @asynccontextmanager
    async def connection(self):
        yield self

    @asynccontextmanager
    async def cursor(self):
        yield self

    async def execute(self, sql, params):
        self.calls.append((sql, params))
        self.result = self.db.execute(sql.replace("%s", "?"), params)

    async def fetchall(self):
        return [dict(row) for row in self.result.fetchall()]


class RecentArrivalsTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.pool = Archive()
        self.addCleanup(self.pool.db.close)
        self.vault = {"alias_id": 2, "account_id": 11, "address": "personal", "note": "private"}
        self.reads = SimpleNamespace(
            alist_vault_aliases=mock.AsyncMock(return_value=[self.vault]),
            aget_vault_alias=mock.AsyncMock(side_effect=lambda aid: self.vault if aid == 2 else None),
        )
        state = SimpleNamespace(pg_pool=self.pool, reads=self.reads)
        self.request = SimpleNamespace(app=SimpleNamespace(state=state))
        self.clock = self.enterContext(mock.patch.object(arrivals, "time_ns", return_value=NOW))
        self.exists = self.enterContext(mock.patch.object(live_mail, "_archive_file_exists", return_value=True))
        self.parse = self.enterContext(mock.patch.object(main, "_parse_eml_content", return_value=("", "", [])))

    async def fetch(self, **params):
        return await arrivals.recent_arrivals(self.request, **params)

    async def test_concurrent_batch_fetches_share_snapshot_before_query_starts(self):
        self.pool.add(1, otp="243159")
        one, two = await asyncio.gather(self.fetch(), self.fetch())
        self.assertEqual(one, two)
        self.assertEqual(len(self.pool.calls), 1)
        self.reads.alist_vault_aliases.assert_awaited_once_with()
        self.parse.assert_awaited_once_with("1.eml")

        self.pool.add(2)
        await self.fetch()
        self.assertEqual(len(self.pool.calls), 2)

    async def test_late_batch_request_after_old_query_reads_new_arrival(self):
        self.pool.add(1)
        entered, release = asyncio.Event(), asyncio.Event()
        calls = 0

        async def list_vault():
            nonlocal calls
            calls += 1
            if calls == 1:
                entered.set()
                await release.wait()
            return [self.vault]

        self.reads.alist_vault_aliases.side_effect = list_vault
        first = asyncio.create_task(self.fetch())
        try:
            await asyncio.wait_for(entered.wait(), 2)
            self.pool.add(2)
            second = await asyncio.wait_for(self.fetch(), 2)
            self.assertEqual([m["message_id"] for m in second["items"]], [2, 1])
            self.assertEqual(len(self.pool.calls), 2)
        finally:
            release.set()
        old = await asyncio.wait_for(first, 2)
        self.assertEqual([m["message_id"] for m in old["items"]], [1])

    async def test_batch_checks_each_content_path_once(self):
        self.pool.add(1)
        self.pool.db.execute("INSERT INTO alias_messages VALUES (2, 1, '', ?)", (NOW,))
        result = await self.fetch()
        self.assertEqual(len(result["items"]), 2)
        self.exists.assert_called_once_with("1.eml")

    async def test_window_and_pair_order_use_archive_nanoseconds(self):
        old_date = NOW - 3 * WINDOW
        self.pool.add(10, NOW - WINDOW)
        self.pool.add(11, NOW + 1)
        self.pool.add(12, NOW - WINDOW + 1)
        self.pool.add(13, NOW - 1)
        self.pool.add(2, NOW, received=old_date)
        self.pool.add(1, NOW)
        self.pool.db.execute("INSERT INTO alias_messages VALUES (2, 2, '528163', ?)", (NOW,))
        result = await self.fetch()
        items = result["items"]
        self.assertEqual(set(result), {"items", "more", "server_ms"})
        self.assertFalse(result["more"])
        self.assertEqual(result["server_ms"], NOW // MS)
        self.assertEqual(
            [(m["message_id"], m["alias_id"]) for m in items],
            [(2, 2), (2, 1), (1, 1), (13, 1), (12, 1)],
        )
        self.assertEqual(items[0], {
            "alias_id": 2, "account_id": 11, "address": "personal",
            "is_vaulted": True, "note": "private", "message_id": 2,
            "received_ms": old_date // MS, "archived_ms": NOW // MS,
            "sender": "Sender", "subject": "Message 2", "otp": "528163",
        })
        self.assertEqual(items[1]["otp"], "")
        self.assertFalse(items[1]["is_vaulted"])
        self.assertEqual(items[1]["note"], "work")
        self.assertEqual(len(self.pool.calls), 1)
        self.reads.alist_vault_aliases.assert_awaited_once_with()

    async def test_overlap_recovers_delayed_archive_and_scopes_body_code(self):
        self.pool.add(1, NOW - 1, otp="243159")
        self.pool.add(2, state="pending")
        self.pool.add(3)
        self.exists.side_effect = lambda path: path != "3.eml"
        self.assertEqual([m["message_id"] for m in (await self.fetch())["items"]], [1])
        for mid in (2, 3):
            with self.assertRaises(HTTPException) as error:
                await self.fetch(alias_id=1, message_id=mid)
            self.assertEqual(error.exception.status_code, 503)
            self.assertIn("Retry-After", error.exception.headers)
        self.parse.assert_awaited_once_with("1.eml")

        self.pool.db.execute("UPDATE archived_messages SET content_state = 'available'")
        self.exists.side_effect = None
        self.parse.side_effect = lambda path: ("", "驗證碼：074923" if path == "2.eml" else "", [])
        self.clock.return_value += MS
        snapshot = await self.fetch()
        self.assertEqual([(m["message_id"], m["otp"]) for m in snapshot["items"]],
                         [(3, ""), (2, "074923"), (1, "243159")])
        self.assertEqual(await self.fetch(), snapshot)

    async def test_combined_limit_overflow_and_bounded_processing(self):
        for mid in range(1, 52):
            self.pool.add(mid, aid=1 + mid % 2)
        active = peak = 0

        async def parse(path):
            nonlocal active, peak
            active += 1
            peak = max(peak, active)
            await asyncio.sleep(0)
            active -= 1
            return "", "", []

        self.parse.side_effect = parse
        result = await self.fetch()
        self.assertTrue(result["more"])
        self.assertEqual([m["message_id"] for m in result["items"]], list(range(51, 1, -1)))
        self.assertLessEqual(peak, 4)
        self.assertEqual(self.parse.await_count, 50)
        self.assertEqual(len(self.pool.calls), 1)
        exact = await self.fetch(alias_id=2, message_id=1)
        self.assertFalse(exact["more"])
        self.assertEqual([m["message_id"] for m in exact["items"]], [1])
        self.assertEqual(exact["items"][0]["note"], "private")

        self.exists.side_effect = lambda path: path != "51.eml"
        self.assertFalse((await self.fetch())["more"])
        self.pool.add(52)
        self.assertTrue((await self.fetch())["more"])

    async def test_copy_requires_current_pair_account_and_enabled_alias(self):
        self.pool.add(1, otp="234519")
        self.pool.add(2, aid=2)
        self.pool.add(3, aid=3)  # The archive belongs to a different account.
        self.assertEqual(len((await self.fetch())["items"]), 2)
        self.assertEqual((await self.fetch(alias_id=2, message_id=1))["items"], [])
        self.assertEqual((await self.fetch(alias_id=3, message_id=3))["items"], [])
        self.pool.db.execute("UPDATE alias_messages SET otp = '735941' WHERE message_id = 1")
        exact = await self.fetch(alias_id=1, message_id=1)
        self.assertEqual([m["otp"] for m in exact["items"]], ["735941"])
        self.parse.reset_mock()
        for change in (
            "UPDATE aliases SET enabled = 0 WHERE id = 1",
            "UPDATE aliases SET enabled = 1; UPDATE accounts SET enabled = 0",
            "UPDATE accounts SET enabled = 1; DELETE FROM alias_messages WHERE message_id = 1",
        ):
            self.pool.db.executescript(change)
            self.assertEqual((await self.fetch(alias_id=1, message_id=1))["items"], [])
        self.parse.assert_not_awaited()

    async def test_expiry_during_parse_and_subsequent_copy(self):
        self.pool.add(1, NOW - WINDOW + 1, otp="312948")

        async def parse(path):
            self.clock.return_value += MS
            return "", "", []

        self.parse.side_effect = parse
        for _ in range(2):
            result = await self.fetch(alias_id=1, message_id=1)
            self.assertEqual(result, {"items": [], "more": False, "server_ms": NOW // MS + 1})
        self.parse.assert_awaited_once()

    async def test_deleted_while_parsing_cannot_be_copied(self):
        self.pool.add(9, otp="735941")

        async def delete_during_read(path):
            self.pool.db.execute("DELETE FROM alias_messages WHERE message_id=9")
            return "", "確認碼：735941", []

        self.parse.side_effect = delete_during_read
        result = await self.fetch(alias_id=1, message_id=9)
        self.assertEqual(result["items"], [])

    async def test_partial_or_invalid_pair_never_falls_back_to_batch(self):
        for aid, mid in ((None, 1), (1, None), (0, 1), (1, -1), (True, 1), (1, 2**63)):
            with self.assertRaises(HTTPException) as error:
                await self.fetch(alias_id=aid, message_id=mid)
            self.assertEqual(error.exception.status_code, 400)
        self.assertEqual(self.pool.calls, [])

    async def test_store_failure_does_not_look_like_an_empty_snapshot(self):
        self.pool.add(1)
        self.reads.alist_vault_aliases.side_effect = RuntimeError("vault unavailable")
        with self.assertRaisesRegex(RuntimeError, "vault unavailable"):
            await self.fetch()
        with mock.patch.object(self.pool, "execute", side_effect=RuntimeError("query failed")):
            with self.assertRaisesRegex(RuntimeError, "query failed"):
                await self.fetch(alias_id=1, message_id=1)
        self.parse.assert_not_awaited()


class ArrivalRouteTests(unittest.TestCase):
    def test_live_admin_check_and_no_store(self):
        from fastapi.testclient import TestClient
        client = TestClient(main.app)
        path = main.API_PREFIX + "/recent-arrivals"
        with mock.patch.object(arrivals, "recent_arrivals", return_value={"items": []}) as query, \
                mock.patch.object(main, "_verify_admin_session", return_value=True) as verify:
            self.assertEqual(client.get(path).status_code, 401)
            self.assertEqual(client.get(path, headers={"sec-fetch-site": "cross-site"}).status_code, 403)
            client.cookies.set("sid", "fixture")
            self.assertEqual(client.get(path, params={"alias_id": 9}).status_code, 400)
            query.assert_not_called()
            resp = client.get(path)
            self.assertEqual(resp.status_code, 200)
            self.assertEqual(resp.headers["cache-control"], "no-store")
            verify.return_value = False
            self.assertEqual(client.get(path, params={"alias_id": 9, "message_id": 3}).status_code, 401)
            query.assert_awaited_once()
        client.close()

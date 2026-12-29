import sqlite3
import sys
import unittest
from contextlib import asynccontextmanager
from pathlib import Path
from unittest import mock

from fastapi.testclient import TestClient
from starlette.datastructures import State

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app import arrival_trend, main  # noqa: E402

URL = f"{main.API_PREFIX}/arrival-trend"
HOUR = 3_600_000_000_000
# 2025-12-31 16:00 UTC is 2026-01-01 00:00 in Beijing.
MIDNIGHT = 1_767_196_800 * 1_000_000_000
NOW = MIDNIGHT + 123_456_789


class FakePool:
    """Run the integer aggregation against a minimal in-memory archive."""

    def __init__(self):
        self.db = sqlite3.connect(":memory:", check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.db.execute("CREATE TABLE archived_messages (id INTEGER PRIMARY KEY, internal_date INTEGER)")
        self.db.execute("CREATE TABLE alias_messages (alias_id INTEGER, message_id INTEGER)")
        self.calls = []

    def add(self, timestamp, aliases=(1,)):
        mid = self.db.execute(
            "INSERT INTO archived_messages (internal_date) VALUES (?)", (timestamp,)
        ).lastrowid
        self.db.executemany("INSERT INTO alias_messages VALUES (?, ?)", [(a, mid) for a in aliases])

    @asynccontextmanager
    async def connection(self):
        yield self

    @asynccontextmanager
    async def cursor(self):
        yield self

    async def execute(self, sql, params):
        self.calls.append(params)
        self.result = self.db.execute(sql.replace("%s", "?"), params)

    async def fetchall(self):
        return self.result.fetchall()


class ArrivalTrendTests(unittest.TestCase):
    def setUp(self):
        self.pool = FakePool()
        self.addCleanup(self.pool.db.close)
        self.enterContext(mock.patch.object(main.app, "state", State({"pg_pool": self.pool})))
        self.enterContext(mock.patch.dict(main.app.dependency_overrides, {}, clear=True))
        self.enterContext(mock.patch.object(arrival_trend, "time_ns", return_value=NOW))
        self.client = TestClient(main.app)
        self.addCleanup(self.client.close)

    def get_as_admin(self):
        main.app.dependency_overrides[main.require_admin] = lambda: None
        return self.client.get(URL)

    def test_unauthorized_does_not_query(self):
        self.assertEqual(self.client.get(URL).status_code, 401)
        self.assertEqual(self.pool.calls, [])

    def test_empty_archive(self):
        response = self.get_as_admin()
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {
            "as_of": NOW // 1_000_000_000, "hourly": [0] * 24, "daily": [0] * 7,
        })

    def test_beijing_new_year_bounds_and_distinct_linked_messages(self):
        start = MIDNIGHT - 6 * 24 * HOUR
        self.pool.add(start - 1)
        self.pool.add(start)
        self.pool.add(MIDNIGHT - 23 * HOUR - 1)
        self.pool.add(MIDNIGHT - 23 * HOUR)
        self.pool.add(MIDNIGHT - 1)
        self.pool.add(MIDNIGHT, aliases=(1, 2))
        self.pool.add(NOW, aliases=(3,))
        self.pool.add(NOW, aliases=())
        self.pool.add(NOW + 1)

        response = self.get_as_admin()
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["cache-control"], "no-store")
        self.assertEqual(self.pool.calls, [(start, HOUR, start, NOW)])
        body = response.json()
        self.assertEqual(body, {
            "as_of": NOW // 1_000_000_000,
            "hourly": [1] + [0] * 21 + [1, 2],
            "daily": [1, 0, 0, 0, 0, 3, 2],
        })
        self.assertTrue(all(type(n) is int for n in [body["as_of"], *body["hourly"], *body["daily"]]))

    def test_database_failure_propagates(self):
        with mock.patch.object(self.pool, "execute", side_effect=RuntimeError("query failed")):
            with self.assertRaisesRegex(RuntimeError, "query failed"):
                self.get_as_admin()

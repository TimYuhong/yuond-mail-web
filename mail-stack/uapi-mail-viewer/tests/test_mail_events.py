import asyncio
import sys
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app import mail_events as me  # noqa: E402


class EventsTable:
    """In-memory stand-in for the mail_events table."""

    def __init__(self):
        self.rows = {}
        self._next_id = 1
        self.queries = []
        self.batch_calls = []
        self._result = []

    def add(self, kind, alias_id, message_id, eid=None, attempts=0, next_attempt_at=None):
        if eid is None:
            eid = self._next_id
            self._next_id += 1
        else:
            self._next_id = max(self._next_id, eid + 1)
        self.rows[eid] = {
            "id": eid,
            "kind": kind,
            "alias_id": alias_id,
            "message_id": message_id,
            "attempts": attempts,
            "next_attempt_at": next_attempt_at,
            "processed": False,
        }
        return eid

    def execute(self, sql, params):
        norm = " ".join(sql.lower().split())
        self.queries.append(norm)
        self._apply(norm, params)

    def executemany(self, sql, seq):
        norm = " ".join(sql.lower().split())
        self.queries.append(norm)
        self.batch_calls.append(list(seq))
        for params in seq:
            self._apply(norm, params)

    def _apply(self, norm, params):
        self._result = []
        if "from mail_events" in norm and "processed = false" in norm:
            now = params[0]
            limit = params[1]
            pending = [
                dict(self.rows[e])
                for e in sorted(self.rows)
                if not self.rows[e]["processed"]
                and (
                    self.rows[e]["next_attempt_at"] is None
                    or self.rows[e]["next_attempt_at"] <= now
                )
            ]
            self._result = pending[:limit]
        elif "set processed = true" in norm and "any(" in norm:
            for eid in params[0]:
                if eid in self.rows:
                    self.rows[eid]["processed"] = True
        elif "attempts = attempts + 1" in norm:
            next_at, eid = params[0], params[1]
            if eid in self.rows:
                self.rows[eid]["attempts"] += 1
                self.rows[eid]["next_attempt_at"] = next_at
        # "delete from mail_events" (bounded cleanup) is a no-op here.

    @property
    def result(self):
        return self._result


class FakeCursor:
    def __init__(self, table):
        self.table = table

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    async def execute(self, sql, params=None):
        self.table.execute(sql, params)

    async def executemany(self, sql, seq):
        self.table.executemany(sql, seq)

    async def fetchall(self):
        return self.table.result


class FakePoolConn:
    def __init__(self, table):
        self.table = table

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    def cursor(self):
        return FakeCursor(self.table)


class FakePool:
    def __init__(self, table):
        self.table = table

    def connection(self):
        return FakePoolConn(self.table)


class FakeListenConn:
    def __init__(self):
        self.closed = False
        self.listened = []
        self._notify = asyncio.Queue()
        self._waiting = False

    async def execute(self, sql, *args):
        self.listened.append(sql)

    async def close(self):
        self.closed = True

    def push_notify(self):
        self._notify.put_nowait(object())

    def notifies(self, *, timeout=None, stop_after=None):
        async def gen():
            n = 0
            while True:
                self._waiting = True
                try:
                    await asyncio.wait_for(self._notify.get(), timeout=timeout)
                except asyncio.TimeoutError:
                    self._waiting = False
                    return
                self._waiting = False
                yield object()
                n += 1
                if stop_after is not None and n >= stop_after:
                    return

        return gen()


class FakePsycopg:
    def __init__(self):
        self.conns = []
        self.connect_attempts = 0
        self.fail_connect = False
        self.AsyncConnection = _FakeAsyncConnectionType(self)


class _FakeAsyncConnectionType:
    def __init__(self, owner):
        self._owner = owner

    async def connect(self, conninfo, autocommit=True, row_factory=None):
        self._owner.connect_attempts += 1
        if self._owner.fail_connect:
            raise RuntimeError("connect failed")
        conn = FakeListenConn()
        self._owner.conns.append(conn)
        return conn


class MailEventsUnitTests(unittest.TestCase):
    def test_retry_delay_backoff_and_cap(self):
        self.assertEqual(me._retry_delay_ms(0), 1000)
        self.assertEqual(me._retry_delay_ms(1), 2000)
        self.assertEqual(me._retry_delay_ms(10), 60000)
        self.assertEqual(me._retry_delay_ms(100), 60000)

    def test_migrations(self):
        up = (ROOT / "migrations" / "001_mail_events.sql").read_text(encoding="utf-8")
        down = (ROOT / "migrations" / "001_mail_events_down.sql").read_text(encoding="utf-8")
        self.assertIn("CREATE TABLE IF NOT EXISTS mail_events", up)
        self.assertIn("CREATE TRIGGER", up)
        self.assertIn("UPDATE OF otp", up)
        self.assertIn("pg_notify('mail_events_channel', '')", up)
        self.assertIn("SET search_path = pg_catalog", up)
        self.assertIn("INSERT INTO public.mail_events", up)
        self.assertIn("DROP TRIGGER", down)
        self.assertIn("DROP TABLE", down)
        # Event table must not persist OTP (sensitive): only ids/kind/bookkeeping.
        create_table = up.split("CREATE TABLE IF NOT EXISTS mail_events", 1)[1].split(";", 1)[0]
        self.assertNotIn("otp", create_table)


class MailEventsTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.table = EventsTable()
        self.pool = FakePool(self.table)
        self.fake_pg = FakePsycopg()
        self.patchers = [
            mock.patch.object(me, "psycopg", self.fake_pg),
            mock.patch.object(me, "NOTIFY_TIMEOUT_S", 0.02),
            mock.patch.object(me, "RECONNECT_DELAY_S", 0.01),
            mock.patch.object(me, "CLEANUP_INTERVAL_S", 0.1),
            mock.patch.object(me, "RETRY_BASE_S", 0.001),
            mock.patch.object(me, "RETRY_MAX_S", 0.05),
        ]
        for p in self.patchers:
            p.start()

    def tearDown(self):
        for p in self.patchers:
            p.stop()

    async def _wait_until(self, predicate, timeout=3.0):
        loop = asyncio.get_running_loop()
        deadline = loop.time() + timeout
        while not predicate():
            if loop.time() >= deadline:
                raise AssertionError("condition not met before timeout")
            await asyncio.sleep(0.01)

    async def _run_until(self, stop, handle, predicate, timeout=3.0):
        task = asyncio.create_task(
            me.run_mail_events(self.pool, "dbname=example.test", handle, stop)
        )
        try:
            await self._wait_until(predicate, timeout)
        finally:
            stop.set()
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass
        return task

    async def test_drains_in_id_order_and_confirms(self):
        self.table.add("insert", 10, 100)
        self.table.add("update", 11, 101)
        self.table.add("delete", 12, 102)
        calls = []

        async def handle(eid, kind, alias_id, message_id):
            calls.append((eid, kind, alias_id, message_id))

        stop = asyncio.Event()
        await self._run_until(
            stop, handle, lambda: all(r["processed"] for r in self.table.rows.values())
        )

        self.assertEqual(
            calls,
            [(1, "insert", 10, 100), (2, "update", 11, 101), (3, "delete", 12, 102)],
        )
        self.assertTrue(any("listen" in q.lower() for q in self.fake_pg.conns[0].listened))

    async def test_failed_row_is_rate_limited_and_others_proceed(self):
        self.table.add("insert", 10, 11)  # event id=1, fails once
        self.table.add("insert", 20, 22)  # event id=2
        self.table.add("insert", 30, 33)  # event id=3
        order = []

        async def handle(eid, kind, alias_id, message_id):
            if eid == 1 and self.table.rows[1]["attempts"] == 0:
                raise RuntimeError("boom")
            order.append((eid, kind, alias_id, message_id))

        stop = asyncio.Event()
        await self._run_until(
            stop, handle, lambda: all(r["processed"] for r in self.table.rows.values())
        )

        self.assertEqual(
            order,
            [
                (2, "insert", 20, 22),
                (3, "insert", 30, 33),
                (1, "insert", 10, 11),
            ],
        )
        self.assertEqual(self.table.rows[1]["attempts"], 1)

    async def test_lower_id_committing_later_is_not_skipped(self):
        # Transaction A gets seq id=6 but commits first; transaction B gets the
        # lower id=5 and commits later. Row 5 must still be processed after 6.
        self.table.add("insert", 2, 22, eid=6)
        handled = []
        added = [False]

        async def handle(eid, kind, alias_id, message_id):
            handled.append((eid, kind, alias_id, message_id))
            if eid == 6 and not added[0]:
                added[0] = True
                self.table.add("insert", 1, 11, eid=5)  # lower id appears later

        def both_processed():
            return bool(
                self.table.rows.get(5, {}).get("processed")
                and self.table.rows.get(6, {}).get("processed")
            )

        stop = asyncio.Event()
        await self._run_until(stop, handle, both_processed)

        self.assertEqual(
            handled,
            [(6, "insert", 2, 22), (5, "insert", 1, 11)],
        )
        self.assertTrue(self.table.rows[6]["processed"])
        self.assertTrue(self.table.rows[5]["processed"])

    async def test_notification_triggers_drain(self):
        handled = []

        async def handle(eid, kind, alias_id, message_id):
            handled.append((eid, kind, alias_id, message_id))

        stop = asyncio.Event()
        task = asyncio.create_task(
            me.run_mail_events(self.pool, "dbname=example.test", handle, stop)
        )
        try:
            # Initial catch-up drain is done once the listener is blocked in notifies.
            await self._wait_until(lambda: bool(self.fake_pg.conns) and self.fake_pg.conns[0]._waiting)
            self.table.add("insert", 30, 11)  # event id=1
            self.fake_pg.conns[0].push_notify()
            await self._wait_until(lambda: self.table.rows[1]["processed"])
        finally:
            stop.set()
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass

        self.assertEqual(handled, [(1, "insert", 30, 11)])

    async def test_cancellation_releases_listen_connection(self):
        async def noop(eid, kind, alias_id, message_id):
            return None

        stop = asyncio.Event()
        task = asyncio.create_task(
            me.run_mail_events(self.pool, "dbname=example.test", noop, stop)
        )
        await self._wait_until(
            lambda: bool(self.fake_pg.conns) and self.fake_pg.conns[0].listened
        )
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        self.assertTrue(self.fake_pg.conns[0].closed)

    async def test_reconnects_after_connect_failure(self):
        self.table.add("insert", 7, 70)  # event id=1, alias_id=7, message_id=70
        self.fake_pg.fail_connect = True
        handled = []

        async def handle(eid, kind, alias_id, message_id):
            handled.append((eid, kind, alias_id, message_id))

        stop = asyncio.Event()
        task = asyncio.create_task(
            me.run_mail_events(self.pool, "dbname=example.test", handle, stop)
        )
        try:
            await self._wait_until(lambda: self.fake_pg.connect_attempts >= 3)
            self.fake_pg.fail_connect = False
            await self._wait_until(lambda: self.table.rows[1]["processed"])
        finally:
            stop.set()
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass

        self.assertEqual(handled, [(1, "insert", 7, 70)])
        self.assertGreaterEqual(self.fake_pg.connect_attempts, 4)
        self.assertGreaterEqual(len(self.fake_pg.conns), 1)
        self.assertTrue(any("listen" in q.lower() for q in self.fake_pg.conns[0].listened))

    async def test_full_batch_drains_continuously_without_waiting_for_notify(self):
        with mock.patch.object(me, "FETCH_BATCH", 2):
            # event id == i, alias_id == 100 + i, message_id == i * 10
            for i in range(1, 6):
                self.table.add("insert", 100 + i, i * 10)
            handled = []

            async def handle(eid, kind, alias_id, message_id):
                handled.append((eid, kind, alias_id, message_id))

            stop = asyncio.Event()
            await self._run_until(
                stop,
                handle,
                lambda: all(r["processed"] for r in self.table.rows.values()),
            )
            self.assertEqual(
                handled,
                [
                    (1, "insert", 101, 10),
                    (2, "insert", 102, 20),
                    (3, "insert", 103, 30),
                    (4, "insert", 104, 40),
                    (5, "insert", 105, 50),
                ],
            )

    async def test_failed_rows_updated_in_one_batch_with_delayed_retry(self):
        now_ms = 1_700_000_000_000
        with (
            mock.patch.object(me, "NOTIFY_TIMEOUT_S", 5.0),
            mock.patch.object(me, "_now_ms", return_value=now_ms),
        ):
            self.table.add("insert", 10, 11)  # event id=1, fails
            self.table.add("insert", 20, 22)  # event id=2
            calls = []

            async def handle(eid, kind, alias_id, message_id):
                calls.append((eid, kind, alias_id, message_id))
                if eid == 1:
                    raise RuntimeError("boom")

            stop = asyncio.Event()
            task = asyncio.create_task(
                me.run_mail_events(self.pool, "dbname=example.test", handle, stop)
            )
            try:
                await self._wait_until(lambda: bool(self.table.batch_calls))
            finally:
                stop.set()
                task.cancel()
                try:
                    await task
                except asyncio.CancelledError:
                    pass

            self.assertEqual(calls, [(1, "insert", 10, 11), (2, "insert", 20, 22)])
            # One executemany call for the failed row, with both params (delay, id).
            self.assertEqual(len(self.table.batch_calls), 1)
            params = self.table.batch_calls[0]
            self.assertEqual(len(params), 1)
            next_at, eid = params[0]
            self.assertEqual(eid, 1)
            self.assertEqual(next_at, now_ms + 1)
            self.assertTrue(self.table.rows[2]["processed"])
            self.assertFalse(self.table.rows[1]["processed"])

    async def test_batch_handler_chunks_at_16_and_retries_only_failed_row(self):
        for i in range(1, 21):
            self.table.add("insert", 100 + i, i * 10)
        chunks = []
        failed_once = [False]

        async def batch(events):
            chunks.append([ev[0] for ev in events])
            outcomes = {}
            for eid, _kind, _aid, _mid in events:
                if eid == 2 and not failed_once[0]:
                    failed_once[0] = True
                    outcomes[eid] = RuntimeError("single failure")
                else:
                    outcomes[eid] = None
            return outcomes

        async def handle(eid, kind, alias_id, message_id):
            raise AssertionError("batch handler should be used")

        handle.handle_batch = batch
        stop = asyncio.Event()
        await self._run_until(
            stop,
            handle,
            lambda: all(r["processed"] for r in self.table.rows.values()),
        )
        self.assertEqual([len(c) for c in chunks[:2]], [16, 4])
        self.assertLessEqual(max(len(c) for c in chunks), 16)
        flat = [eid for chunk in chunks[:2] for eid in chunk]
        self.assertEqual(flat, list(range(1, 21)))
        self.assertEqual(self.table.rows[2]["attempts"], 1)
        self.assertTrue(all(r["processed"] for r in self.table.rows.values()))

    async def test_opt_in_batch_drains_burst_and_retries_missing_outcome(self):
        for aid in range(1, 1001):
            self.table.add("insert", aid, 1)
        chunks = []

        async def batch(events):
            chunks.append([ev[0] for ev in events])
            return {eid: None for eid in chunks[-1] if eid != 999}

        handle = mock.Mock(handle_batch=batch, event_batch_size=64)
        await me._drain_events(self.pool, handle, asyncio.Event())
        self.assertEqual([len(c) for c in chunks], [64] * 15 + [40])
        self.assertEqual([i for c in chunks for i in c], list(range(1, 1001)))
        pending = [i for i, row in self.table.rows.items() if not row["processed"]]
        self.assertEqual(pending, [999])
        self.assertEqual(self.table.rows[999]["attempts"], 1)

    async def test_drain_resizes_between_chunks_without_skipping_rows(self):
        for aid in range(1, 161):
            self.table.add("insert", aid, 1)
        chunks = []

        async def batch(events):
            chunks.append([ev[0] for ev in events])
            return {ev[0]: None for ev in events}

        handle = mock.Mock(handle_batch=batch)
        handle.event_batch_size = mock.Mock(side_effect=[64, 16, 16, 64])
        await me._drain_events(self.pool, handle, asyncio.Event())
        self.assertEqual([len(chunk) for chunk in chunks], [64, 16, 16, 64])
        self.assertEqual([i for chunk in chunks for i in chunk], list(range(1, 161)))
        self.assertTrue(all(row["processed"] for row in self.table.rows.values()))

    async def test_cancel_during_batch_leaves_unconfirmed_rows_replayable(self):
        for aid in range(1, 66):
            self.table.add("insert", aid, 1)
        entered = asyncio.Event()

        async def batch(events):
            if events[0][0] == 65:
                entered.set()
                await asyncio.Event().wait()
            return {ev[0]: None for ev in events}

        handle = mock.Mock(handle_batch=batch, event_batch_size=64)
        stop = asyncio.Event()
        task = asyncio.create_task(me._drain_events(self.pool, handle, stop))
        await asyncio.wait_for(entered.wait(), 2)
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        self.assertFalse(self.table.rows[65]["processed"])
        handle.handle_batch = mock.AsyncMock(return_value={i: None for i in self.table.rows})
        await me._drain_events(self.pool, handle, stop)
        self.assertTrue(all(r["processed"] for r in self.table.rows.values()))

    async def test_cleanup_issues_bounded_delete(self):
        await me._cleanup_processed(self.pool)
        self.assertTrue(any("delete from mail_events" in q for q in self.table.queries))


if __name__ == "__main__":
    unittest.main()

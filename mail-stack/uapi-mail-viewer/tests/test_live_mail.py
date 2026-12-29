import asyncio
import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app import live_mail  # noqa: E402
from app import main as main_mod  # noqa: E402
from app import perf  # noqa: E402
from app.idle_watcher import EventHub  # noqa: E402


def _row(msg_id=1, alias_id=1, address="a@example.test", **over):
    row = {
        "id": msg_id,
        "alias_id": alias_id,
        "address": address,
        "account_id": 11,
        "subject": f"Subject {msg_id}",
        "from_json": json.dumps([{"name": "Sender", "address": "s@example.test"}]),
        "to_json": json.dumps([{"name": "", "address": address}]),
        "internal_date": 1_700_000_000_000_000_000 + msg_id,
        "content_path": f"box/{msg_id}.eml",
        "content_state": "available",
        "otp": "123456",
    }
    row.update(over)
    return row


class _FakeCursor:
    def __init__(self, pool):
        self.pool = pool
        self._row = None

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    async def execute(self, sql, params=None):
        if self.pool.error is not None:
            raise self.pool.error
        self._row = self.pool.row

    async def fetchone(self):
        return self._row


class _FakeConn:
    def __init__(self, pool):
        self.pool = pool

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    def cursor(self):
        return _FakeCursor(self.pool)


class _FakePool:
    def __init__(self, row=None, error=None):
        self.row = row
        self.error = error

    def connection(self):
        return _FakeConn(self)


class _BatchCursor:
    def __init__(self, pool):
        self.pool = pool
        self._rows = []
        self._row = None

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    async def execute(self, sql, params=None):
        norm = " ".join(str(sql).lower().split())
        self.pool.queries.append((norm, params))
        if self.pool.error is not None:
            raise self.pool.error
        if "unnest" in norm:
            alias_ids, message_ids = params
            self.pool.batch_params.append((list(alias_ids), list(message_ids)))
            if self.pool.batch_error is not None:
                raise self.pool.batch_error
            rows = []
            for aid, mid in zip(alias_ids, message_ids):
                row = self.pool.by_pair.get((int(aid), int(mid)))
                if row is not None:
                    rows.append(row)
            rows.extend(self.pool.extra_batch_rows)
            self._rows = rows
        else:
            self.pool.single_queries.append((norm, params))
            if self.pool.single_error is not None:
                raise self.pool.single_error
            aid, mid = params
            self._row = self.pool.by_pair.get((int(aid), int(mid)))

    async def fetchone(self):
        return self._row

    async def fetchall(self):
        return self._rows


class _BatchConn:
    def __init__(self, pool):
        self.pool = pool

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    def cursor(self):
        return _BatchCursor(self.pool)


class _BatchPool:
    def __init__(
        self,
        rows=None,
        *,
        error=None,
        batch_error=None,
        single_error=None,
        extra_batch_rows=None,
    ):
        self.by_pair = {
            (int(r["alias_id"]), int(r["id"])): r for r in (rows or [])
        }
        self.error = error
        self.batch_error = batch_error
        self.single_error = single_error
        self.extra_batch_rows = list(extra_batch_rows or [])
        self.queries = []
        self.batch_params = []
        self.single_queries = []

    def connection(self):
        return _BatchConn(self)


class _FakeReads:
    def __init__(self, vaulted=False):
        self.vaulted = vaulted
        self.invalidations = []

    async def ais_vaulted(self, alias_id):
        return bool(self.vaulted)

    def invalidate(self, alias_id=None):
        self.invalidations.append(alias_id)


def _app_with_hubs(live_hub=None, coarse_hub=None, reads=None, active=False):
    state = main_mod.app.state
    state.live_mail_hub = live_hub if live_hub is not None else live_mail.LiveMailHub()
    state.event_hub = coarse_hub if coarse_hub is not None else EventHub()
    state.live_mail_active = active
    if reads is not None:
        state.reads = reads
    return main_mod.app


class EventHandleTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.state = main_mod.app.state
        self._saved = {}
        for k in ("live_mail_hub", "event_hub", "live_mail_active", "reads"):
            if hasattr(self.state, k):
                self._saved[k] = getattr(self.state, k)
        self.tmp = tempfile.mkdtemp(prefix="live-mail-archive-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        os.makedirs(os.path.join(self.tmp, "box"), exist_ok=True)
        for i in range(1, 10):
            Path(self.tmp, "box", f"{i}.eml").write_bytes(b"Subject: hi\n\nbody")
        p = mock.patch.object(live_mail, "MAIL_ARCHIVE_DIR", self.tmp)
        p.start()
        self.addCleanup(p.stop)
        self.clean = mock.patch.object(
            main_mod, "_clean_message_row_otp", new=mock.AsyncMock(return_value="***")
        )
        self.clean.start()
        self.addCleanup(self.clean.stop)

    def tearDown(self):
        for k in ("live_mail_hub", "event_hub", "live_mail_active", "reads"):
            if k in self._saved:
                setattr(self.state, k, self._saved[k])
            else:
                try:
                    delattr(self.state, k)
                except AttributeError:
                    pass

    async def _run_handle(self, kind, row=None, error=None, alias_id=1, msg_id=1,
                          vaulted=False, event_id=1):
        live_hub = live_mail.LiveMailHub()
        coarse_hub = EventHub()
        reads = _FakeReads(vaulted=vaulted)
        app = _app_with_hubs(live_hub, coarse_hub, reads)
        q_live = live_hub.subscribe(alias_id)
        q_coarse = coarse_hub.subscribe()
        q_other = live_hub.subscribe(alias_id + 1)
        changes = []
        handle = live_mail.build_event_handle(
            app, _FakePool(row=row, error=error), on_change=lambda aid: changes.append(aid)
        )
        await handle(event_id, kind, alias_id, msg_id)
        return q_live, q_coarse, q_other, changes, reads

    async def test_insert_publishes_precise_summary_to_exact_alias_and_coarse_without_otp(self):
        q_live, q_coarse, q_other, changes, _reads = await self._run_handle(
            "insert", row=_row(1)
        )
        self.assertEqual(changes, [1])
        precise = q_live.get_nowait()
        self.assertEqual(precise["type"], "new_mail")
        msg = precise["message"]
        self.assertEqual(msg["id"], 1)
        self.assertEqual(msg["otp"], "***")
        self.assertNotIn("123456", json.dumps(precise, ensure_ascii=False))
        self.assertTrue(q_other.empty(), "precise summary must not leak to another alias")
        coarse = q_coarse.get_nowait()
        self.assertEqual(coarse["type"], "new_mail")
        self.assertEqual(coarse["addresses"], ["a@example.test"])
        self.assertNotIn("message", coarse)
        self.assertNotIn("otp", coarse)
        self.assertNotIn("123456", json.dumps(coarse, ensure_ascii=False))

    async def test_db_error_propagates_for_retry(self):
        with self.assertRaises(RuntimeError):
            await self._run_handle("insert", error=RuntimeError("db down"))

    async def test_missing_or_disabled_row_skips_without_publish(self):
        q_live, q_coarse, _qo, changes, _reads = await self._run_handle("insert", row=None)
        self.assertEqual(changes, [1])
        self.assertTrue(q_live.empty())
        self.assertTrue(q_coarse.empty())

    async def test_unavailable_content_retries_bounded_then_calibrates(self):
        live_hub = live_mail.LiveMailHub()
        coarse_hub = EventHub()
        reads = _FakeReads()
        app = _app_with_hubs(live_hub, coarse_hub, reads)
        q_live = live_hub.subscribe(1)
        q_coarse = coarse_hub.subscribe()
        handle = live_mail.build_event_handle(app, _FakePool(row=_row(1, content_state="parsed")), on_change=lambda aid: None)
        for _ in range(live_mail.MAX_AVAILABILITY_RETRIES):
            with self.assertRaises(RuntimeError):
                await handle(9, "insert", 1, 1)
            self.assertTrue(q_live.empty())
        await handle(9, "insert", 1, 1)  # bounded retries exhausted -> calibration
        self.assertEqual(q_live.get_nowait(), {"type": "mailbox_changed"})
        self.assertTrue(q_coarse.empty())

    async def test_missing_archive_file_is_not_announced_readable(self):
        live_hub = live_mail.LiveMailHub()
        app = _app_with_hubs(live_hub, EventHub(), _FakeReads())
        handle = live_mail.build_event_handle(
            app, _FakePool(row=_row(5, content_path="box/missing.eml")), on_change=lambda aid: None
        )
        with self.assertRaises(RuntimeError):
            await handle(1, "insert", 1, 5)
        self.assertTrue(live_hub.subscribe(1).empty())

    async def test_vaulted_alias_never_leaks_to_global_coarse_stream(self):
        q_live, q_coarse, _qo, _changes, _reads = await self._run_handle(
            "insert", row=_row(1), vaulted=True
        )
        self.assertEqual(q_live.get_nowait()["type"], "new_mail")
        self.assertEqual(q_coarse.get_nowait(), {"type": "vault_changed"})

    async def test_update_and_delete_publish_mailbox_changed_only(self):
        for kind in ("update", "delete"):
            with self.subTest(kind=kind):
                q_live, q_coarse, _qo, changes, _reads = await self._run_handle(
                    kind, row=_row(1), event_id=3
                )
                self.assertEqual(changes, [1])
                self.assertEqual(q_live.get_nowait(), {"type": "mailbox_changed"})
                self.assertTrue(q_coarse.empty())


class EventBatchTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.state = main_mod.app.state
        self._saved = {}
        for k in ("live_mail_hub", "event_hub", "live_mail_active", "reads"):
            if hasattr(self.state, k):
                self._saved[k] = getattr(self.state, k)
        self.tmp = tempfile.mkdtemp(prefix="live-mail-batch-archive-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        os.makedirs(os.path.join(self.tmp, "box"), exist_ok=True)
        for i in range(1, 30):
            Path(self.tmp, "box", f"{i}.eml").write_bytes(b"Subject: hi\n\nbody")
        p = mock.patch.object(live_mail, "MAIL_ARCHIVE_DIR", self.tmp)
        p.start()
        self.addCleanup(p.stop)
        self.clean = mock.AsyncMock(return_value="***")
        self.clean_patch = mock.patch.object(
            main_mod, "_clean_message_row_otp", new=self.clean
        )
        self.clean_patch.start()
        self.addCleanup(self.clean_patch.stop)

    def tearDown(self):
        for k in ("live_mail_hub", "event_hub", "live_mail_active", "reads"):
            if k in self._saved:
                setattr(self.state, k, self._saved[k])
            else:
                try:
                    delattr(self.state, k)
                except AttributeError:
                    pass

    async def test_batch_insert_paired_unnest_isolates_aliases_and_fast_path(self):
        live_hub = live_mail.LiveMailHub()
        coarse_hub = EventHub()
        app = _app_with_hubs(live_hub, coarse_hub, _FakeReads())
        rows = [
            _row(1, alias_id=101, address="a@example.test", subject="A1", content_path="box/1.eml"),
            _row(2, alias_id=202, address="b@example.test", subject="B2", content_path="box/2.eml"),
        ]
        pool = _BatchPool(rows)
        changes = []
        handle = live_mail.build_event_handle(
            app, pool, on_change=lambda aid: changes.append(aid)
        )
        q101 = live_hub.subscribe(101)
        q202 = live_hub.subscribe(202)
        q303 = live_hub.subscribe(303)
        q_coarse = coarse_hub.subscribe()
        outcomes = await handle.handle_batch([
            (1, "insert", 101, 1),
            (2, "insert", 202, 2),
            (3, "insert", 303, 2),
        ])
        self.assertTrue(all(err is None for err in outcomes.values()))
        self.assertEqual(len(pool.batch_params), 1)
        self.assertEqual(pool.batch_params[0], ([101, 202, 303], [1, 2, 2]))
        sql = pool.queries[0][0]
        self.assertIn("unnest", sql)
        self.assertIn("am.alias_id = e.alias_id", sql)
        self.assertIn("am.message_id = e.message_id", sql)
        self.assertEqual(q101.get_nowait()["message"]["subject"], "A1")
        self.assertEqual(q202.get_nowait()["message"]["subject"], "B2")
        self.assertTrue(q303.empty(), "row from another alias must not leak")
        coarse_a = q_coarse.get_nowait()
        coarse_b = q_coarse.get_nowait()
        self.assertEqual(
            sorted([coarse_a["addresses"][0], coarse_b["addresses"][0]]),
            ["a@example.test", "b@example.test"],
        )
        self.assertEqual(changes, [101, 202, 303])

        # A single insert must keep the existing single-row fast path.
        live_hub2 = live_mail.LiveMailHub()
        app2 = _app_with_hubs(live_hub2, EventHub(), _FakeReads())
        pool2 = _BatchPool(rows)
        handle2 = live_mail.build_event_handle(app2, pool2, on_change=lambda aid: None)
        outcomes2 = await handle2.handle_batch([(4, "insert", 101, 1)])
        self.assertIsNone(outcomes2[4])
        self.assertEqual(pool2.batch_params, [])
        self.assertEqual(len(pool2.single_queries), 1)
        self.assertNotIn("unnest", pool2.queries[0][0])

    async def test_bounded_query_deduplicates_pairs_without_merging_events(self):
        hub = live_mail.LiveMailHub()
        q = hub.subscribe(1)
        app = _app_with_hubs(hub, EventHub(), _FakeReads())
        pool = _BatchPool([_row(1, alias_id=1, content_path="box/1.eml")])
        handle = live_mail.build_event_handle(app, pool, on_change=lambda aid: None)
        size = handle.event_batch_size()
        self.assertEqual(size, 16)
        events = [(i, "insert", max(1, i - 1), 1) for i in range(1, size + 3)]
        outcomes = await handle.handle_batch(events)
        self.assertEqual(outcomes, {ev[0]: None for ev in events})
        self.assertEqual([len(a) for a, _ in pool.batch_params], [size - 1, 2])
        self.assertEqual([q.get_nowait()["message"]["id"] for _ in range(2)], [1, 1])

    async def test_batch_size_tracks_first_and_last_precise_subscriber(self):
        hub = live_mail.LiveMailHub()
        coarse = EventHub()
        coarse.subscribe()
        app = _app_with_hubs(hub, coarse, _FakeReads())
        pool = _BatchPool()
        handle = live_mail.build_event_handle(app, pool, on_change=lambda aid: None)
        events = [(i, "insert", i, 1) for i in range(1, 65)]

        async def check(expected):
            pool.batch_params.clear()
            self.assertEqual(handle.event_batch_size(), expected[0])
            outcomes = await handle.handle_batch(events)
            self.assertTrue(all(error is None for error in outcomes.values()))
            self.assertEqual([len(a) for a, _ in pool.batch_params], expected)

        await check([64])
        first, second = hub.subscribe(1), hub.subscribe(2)
        await check([16] * 4)
        hub.unsubscribe(first)
        await check([16] * 4)
        hub.unsubscribe(second)
        await check([64])

    async def test_archive_error_only_retries_affected_pair(self):
        hub = live_mail.LiveMailHub()
        q = hub.subscribe(2)
        app = _app_with_hubs(hub, EventHub(), _FakeReads())
        pool = _BatchPool([_row(i, alias_id=i) for i in (1, 2)])
        handle = live_mail.build_event_handle(app, pool, on_change=lambda aid: None)

        def check(row):
            if row["id"] == 1:
                raise OSError("archive unavailable")
            return True

        with mock.patch.object(live_mail, "_is_readable", side_effect=check):
            outcomes = await handle.handle_batch([(1, "insert", 1, 1), (2, "insert", 2, 2)])
        self.assertIsInstance(outcomes[1], OSError)
        self.assertIsNone(outcomes[2])
        self.assertEqual(q.get_nowait()["message"]["id"], 2)

    async def test_batch_otp_clean_concurrency_max_4_and_publish_order(self):
        live_hub = live_mail.LiveMailHub()
        app = _app_with_hubs(live_hub, EventHub(), _FakeReads())
        rows = [
            _row(i, alias_id=101, address="a@example.test", content_path=f"box/{i}.eml")
            for i in range(1, 8)
        ]
        pool = _BatchPool(rows)
        handle = live_mail.build_event_handle(app, pool, on_change=lambda aid: None)
        q = live_hub.subscribe(101)
        active = 0
        max_active = 0

        async def fake_clean(row, *, latest):
            self.assertTrue(latest)
            nonlocal active, max_active
            active += 1
            max_active = max(max_active, active)
            try:
                mid = int(row["id"])
                await asyncio.sleep(0.005 * (9 - mid))
                return f"otp-{mid}"
            finally:
                active -= 1

        self.clean.side_effect = fake_clean
        perf.reset_metrics()
        self.addCleanup(perf.reset_metrics)
        outcomes = await handle.handle_batch([
            (i, "insert", 101, i) for i in range(1, 8)
        ])
        self.assertTrue(all(err is None for err in outcomes.values()))
        self.assertLessEqual(max_active, 4)
        self.assertGreater(max_active, 1, "OTP cleaning should run concurrently")
        published = [q.get_nowait()["message"] for _ in range(7)]
        self.assertEqual([m["id"] for m in published], list(range(1, 8)))
        self.assertEqual([m["otp"] for m in published], [f"otp-{i}" for i in range(1, 8)])
        snap = perf._DEFAULT_STORE.snapshot(300)
        self.assertEqual(snap["server.otp_ms"]["count"], 7)
        self.assertEqual(snap["server.event_prepare_ms"]["count"], 7)

    async def test_batch_single_failures_retry_isolated_and_others_publish(self):
        live_hub = live_mail.LiveMailHub()
        coarse_hub = EventHub()
        app = _app_with_hubs(live_hub, coarse_hub, _FakeReads())
        rows = [
            _row(1, alias_id=101, address="a@example.test", content_path="box/1.eml"),
            _row(2, alias_id=101, address="a@example.test", content_path="box/2.eml"),
            _row(3, alias_id=101, address="a@example.test", content_path="box/3.eml"),
            _row(4, alias_id=101, address="a@example.test", content_path="box/4.eml", content_state="parsed"),
        ]
        pool = _BatchPool(rows)
        changes = []
        handle = live_mail.build_event_handle(
            app, pool, on_change=lambda aid: changes.append(aid)
        )
        q = live_hub.subscribe(101)
        q_coarse = coarse_hub.subscribe()

        async def fake_clean(row, *, latest):
            self.assertTrue(latest)
            if int(row["id"]) == 2:
                raise RuntimeError("otp parse failed")
            return "***"

        self.clean.side_effect = fake_clean
        outcomes = await handle.handle_batch([
            (1, "insert", 101, 1),
            (2, "insert", 101, 2),
            (3, "insert", 101, 3),
            (4, "insert", 101, 4),
        ])
        self.assertIsNone(outcomes[1])
        self.assertIsInstance(outcomes[2], RuntimeError)
        self.assertIsNone(outcomes[3])
        self.assertIsInstance(outcomes[4], RuntimeError)
        self.assertEqual([q.get_nowait()["message"]["id"] for _ in range(2)], [1, 3])
        self.assertTrue(q.empty())
        self.assertEqual(q_coarse.get_nowait()["addresses"], ["a@example.test"])
        self.assertEqual(q_coarse.get_nowait()["addresses"], ["a@example.test"])
        self.assertTrue(q_coarse.empty())
        self.assertEqual(changes, [101, 101, 101, 101])

    async def test_batch_mixed_insert_update_delete_keeps_original_order(self):
        live_hub = live_mail.LiveMailHub()
        coarse_hub = EventHub()
        app = _app_with_hubs(live_hub, coarse_hub, _FakeReads())
        rows = [
            _row(1, alias_id=101, address="a@example.test", content_path="box/1.eml"),
            _row(3, alias_id=101, address="a@example.test", content_path="box/3.eml"),
        ]
        pool = _BatchPool(rows)
        changes = []
        handle = live_mail.build_event_handle(
            app, pool, on_change=lambda aid: changes.append(aid)
        )
        q = live_hub.subscribe(101)
        outcomes = await handle.handle_batch([
            (1, "insert", 101, 1),
            (2, "update", 101, 1),
            (3, "insert", 101, 3),
            (4, "delete", 101, 3),
        ])
        self.assertTrue(all(err is None for err in outcomes.values()))
        events = [q.get_nowait() for _ in range(4)]
        self.assertEqual(
            [ev["type"] for ev in events],
            ["new_mail", "mailbox_changed", "new_mail", "mailbox_changed"],
        )
        self.assertEqual(events[0]["message"]["id"], 1)
        self.assertEqual(events[2]["message"]["id"], 3)
        self.assertEqual(changes, [101, 101, 101, 101])

    async def test_batch_fetch_error_does_not_break_non_insert_events(self):
        live_hub = live_mail.LiveMailHub()
        app = _app_with_hubs(live_hub, EventHub(), _FakeReads())
        pool = _BatchPool([], batch_error=RuntimeError("query failed"))
        changes = []
        handle = live_mail.build_event_handle(
            app, pool, on_change=lambda aid: changes.append(aid)
        )
        q = live_hub.subscribe(101)
        outcomes = await handle.handle_batch([
            (1, "insert", 101, 1),
            (2, "insert", 101, 2),
            (3, "update", 101, 1),
        ])
        self.assertIsInstance(outcomes[1], RuntimeError)
        self.assertIsInstance(outcomes[2], RuntimeError)
        self.assertIsNone(outcomes[3])
        self.assertEqual(q.get_nowait(), {"type": "mailbox_changed"})
        self.assertEqual(changes, [101, 101, 101])


class HubTests(unittest.TestCase):
    def test_slow_queue_isolated_and_alias_capacity_released(self):
        hub = live_mail.LiveMailHub(max_clients=3, max_per_alias=2)
        slow, fast, other = hub.subscribe(1), hub.subscribe(1), hub.subscribe(2)
        for i in range(slow.maxsize + 1):
            hub.publish(1, {"type": "new_mail", "message": {"id": i}})
            self.assertEqual(fast.get_nowait()["message"]["id"], i)
        self.assertEqual(slow.get_nowait(), {"type": "mailbox_changed"})
        self.assertTrue(other.empty())
        hub.unsubscribe(slow)
        hub.unsubscribe(slow)
        self.assertTrue(hub.has_subscribers(1))
        hub.unsubscribe(fast)
        self.assertFalse(hub.has_subscribers(1))
        replacement = hub.subscribe(1)
        hub.publish(1, {"type": "mailbox_changed"})
        self.assertEqual(replacement.qsize(), 1)
        self.assertTrue(slow.empty() and fast.empty() and other.empty())

    def test_full_queue_collapses_to_single_calibration_event(self):
        hub = live_mail.LiveMailHub(max_clients=5, max_per_alias=5)
        q = hub.subscribe(1)
        for i in range(32):
            hub.publish(1, {"type": "new_mail", "message": {"id": i}})
        hub.publish(1, {"type": "new_mail", "message": {"id": 99}})
        self.assertEqual(q.qsize(), 1)
        self.assertEqual(q.get_nowait(), {"type": "mailbox_changed"})
        self.assertGreaterEqual(hub.dropped_events, 1)

    def test_exact_alias_routing(self):
        hub = live_mail.LiveMailHub()
        q1 = hub.subscribe(1)
        q2 = hub.subscribe(2)
        hub.publish(1, {"type": "mailbox_changed"})
        self.assertFalse(q1.empty())
        self.assertTrue(q2.empty())


class _StreamRequest:
    def __init__(self, state):
        self.app = SimpleNamespace(state=state)
        self.headers = {"cookie": "sid=ok"}
        self.query_params = {}

    async def is_disconnected(self):
        return False


class SingleMailboxStreamTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.state = main_mod.app.state
        self._saved = {
            k: getattr(self.state, k, None)
            for k in ("live_mail_hub", "event_hub", "live_mail_active", "reads")
        }
        self._had = {
            k: hasattr(self.state, k)
            for k in ("live_mail_hub", "event_hub", "live_mail_active", "reads")
        }

    def tearDown(self):
        for k, v in self._saved.items():
            if self._had[k]:
                setattr(self.state, k, v)
            elif hasattr(self.state, k):
                delattr(self.state, k)

    def _alias(self, alias_id=1, address="a@example.test"):
        return {"id": alias_id, "account_id": 11, "address": address}

    def _make(self, events_mode, hub_live, hub_coarse, auth, alias_id=1):
        self.state.live_mail_hub = hub_live
        self.state.event_hub = hub_coarse
        self.state.live_mail_active = events_mode
        return live_mail.single_mailbox_stream(
            _StreamRequest(self.state),
            self._alias(alias_id),
            auth,
            heartbeat_s=100.0,
            auth_recheck_s=100.0,
        )

    async def test_event_mode_requires_true_auth_before_every_summary(self):
        live_hub = live_mail.LiveMailHub()
        coarse_hub = EventHub()
        auth = mock.AsyncMock(side_effect=[None, True])
        resp = self._make(True, live_hub, coarse_hub, auth)
        gen = resp.body_iterator
        self.assertIn("event: ready", await gen.__anext__())
        self.assertEqual(coarse_hub.subscriber_count, 0)
        self.assertEqual(live_hub.subscriber_count, 1)

        live_hub.publish(1, {"type": "new_mail", "message": {"id": 1, "otp": "***"}})
        with self.assertRaises(StopAsyncIteration):
            await asyncio.wait_for(gen.__anext__(), timeout=2.0)
        self.assertEqual(live_hub.subscriber_count, 0)
        gen = self._make(True, live_hub, coarse_hub, auth).body_iterator
        self.assertIn("event: ready", await gen.__anext__())
        live_hub.publish(1, {"type": "new_mail", "message": {"id": 2, "otp": "***"}})
        frame = await asyncio.wait_for(gen.__anext__(), timeout=2.0)
        data = json.loads(frame.split("data: ", 1)[1])
        self.assertEqual(data["type"], "new_mail")
        self.assertEqual(data["message"]["id"], 2)
        self.assertEqual(auth.await_count, 2)
        await gen.aclose()

    async def test_event_mode_batches_queued_new_mail_max_8_with_timing(self):
        live_hub = live_mail.LiveMailHub()
        auth = mock.AsyncMock(return_value=True)
        resp = self._make(True, live_hub, EventHub(), auth)
        gen = resp.body_iterator
        self.assertIn("event: ready", await gen.__anext__())
        perf.reset_metrics()
        self.addCleanup(perf.reset_metrics)
        for i in range(1, 11):
            live_hub.publish(1, {"type": "new_mail", "message": {"id": i, "otp": "***"}})
        chunk = await asyncio.wait_for(gen.__anext__(), timeout=2.0)
        frames = [f for f in chunk.split("\n\n") if f.strip()]
        self.assertEqual(len(frames), 8)
        self.assertEqual(auth.await_count, 1)
        for idx, frame in enumerate(frames, start=1):
            self.assertTrue(frame.startswith("event: new_mail\ndata: "))
            data = json.loads(frame.split("data: ", 1)[1].strip())
            self.assertEqual(data["type"], "new_mail")
            self.assertEqual(data["message"]["id"], idx)
            self.assertIsInstance(data["server_emit_ms"], int)
            self.assertGreater(data["server_emit_ms"], 1_000_000_000_000)
            self.assertIsInstance(data["server_pipeline_ms"], (int, float))
            self.assertGreaterEqual(data["server_pipeline_ms"], 0)
            self.assertNotIn("address", json.dumps(data))
            self.assertNotIn("otp-address", json.dumps(data))
        chunk2 = await asyncio.wait_for(gen.__anext__(), timeout=2.0)
        frames2 = [f for f in chunk2.split("\n\n") if f.strip()]
        self.assertEqual(len(frames2), 2)
        first2 = json.loads(frames2[0].split("data: ", 1)[1].strip())
        second2 = json.loads(frames2[1].split("data: ", 1)[1].strip())
        self.assertEqual([first2["message"]["id"], second2["message"]["id"]], [9, 10])
        self.assertEqual(auth.await_count, 2)
        snap = perf._DEFAULT_STORE.snapshot(300)
        self.assertGreaterEqual(snap["server.sse_auth_ms"]["count"], 2)
        self.assertEqual(snap["server.sse_queue_ms"]["count"], 10)
        self.assertEqual(snap["server.event_pipeline_ms"]["count"], 10)
        await gen.aclose()

    async def test_event_mode_batch_stops_at_mailbox_changed_and_rechecks_auth(self):
        live_hub = live_mail.LiveMailHub()
        auth = mock.AsyncMock(return_value=True)
        resp = self._make(True, live_hub, EventHub(), auth)
        gen = resp.body_iterator
        await gen.__anext__()
        live_hub.publish(1, {"type": "new_mail", "message": {"id": 1}})
        live_hub.publish(1, {"type": "new_mail", "message": {"id": 2}})
        live_hub.publish(1, {"type": "mailbox_changed"})
        live_hub.publish(1, {"type": "new_mail", "message": {"id": 3}})
        first = await asyncio.wait_for(gen.__anext__(), timeout=2.0)
        self.assertEqual(len([f for f in first.split("\n\n") if f.strip()]), 2)
        self.assertEqual(auth.await_count, 1)
        changed = await asyncio.wait_for(gen.__anext__(), timeout=2.0)
        self.assertIn("mailbox_changed", changed)
        self.assertEqual(auth.await_count, 2)
        third = await asyncio.wait_for(gen.__anext__(), timeout=2.0)
        data = json.loads(third.split("data: ", 1)[1].strip())
        self.assertEqual(data["message"]["id"], 3)
        self.assertEqual(auth.await_count, 3)
        await gen.aclose()

    async def test_public_stream_per_frame_auth_and_hides_server_timing(self):
        live_hub = live_mail.LiveMailHub()
        auth = mock.AsyncMock(return_value=True)
        self.state.live_mail_hub = live_hub
        self.state.event_hub = EventHub()
        self.state.live_mail_active = True
        resp = live_mail.single_mailbox_stream(
            _StreamRequest(self.state),
            self._alias(),
            auth,
            heartbeat_s=100.0,
            auth_recheck_s=100.0,
            include_server_timing=False,
            per_frame_auth=True,
        )
        gen = resp.body_iterator
        await gen.__anext__()
        live_hub.publish(1, {"type": "new_mail", "message": {"id": 1}})
        live_hub.publish(1, {"type": "new_mail", "message": {"id": 2}})
        f1 = await asyncio.wait_for(gen.__anext__(), timeout=2.0)
        data1 = json.loads(f1.split("data: ", 1)[1].strip())
        self.assertEqual(data1["message"]["id"], 1)
        self.assertNotIn("server_emit_ms", data1)
        self.assertNotIn("server_pipeline_ms", data1)
        self.assertEqual(auth.await_count, 1)
        f2 = await asyncio.wait_for(gen.__anext__(), timeout=2.0)
        data2 = json.loads(f2.split("data: ", 1)[1].strip())
        self.assertEqual(data2["message"]["id"], 2)
        self.assertNotIn("server_emit_ms", data2)
        self.assertEqual(auth.await_count, 2)
        await gen.aclose()

    async def test_event_mode_auth_exception_rejects_queued_batch(self):
        live_hub = live_mail.LiveMailHub()
        auth = mock.AsyncMock(side_effect=RuntimeError("go session down"))
        resp = self._make(True, live_hub, EventHub(), auth)
        gen = resp.body_iterator
        await gen.__anext__()
        live_hub.publish(1, {"type": "new_mail", "message": {"id": 1}})
        live_hub.publish(1, {"type": "new_mail", "message": {"id": 2}})
        with self.assertRaises(StopAsyncIteration):
            await asyncio.wait_for(gen.__anext__(), timeout=2.0)
        self.assertEqual(live_hub.subscriber_count, 0)

    async def test_event_mode_false_auth_revokes_and_closes(self):
        live_hub = live_mail.LiveMailHub()
        auth = mock.AsyncMock(return_value=False)
        resp = self._make(True, live_hub, EventHub(), auth)
        gen = resp.body_iterator
        await gen.__anext__()
        live_hub.publish(1, {"type": "mailbox_changed"})
        revoked = await asyncio.wait_for(gen.__anext__(), timeout=2.0)
        self.assertEqual(revoked, "event: revoked\ndata: {}\n\n")
        with self.assertRaises(StopAsyncIteration):
            await gen.__anext__()
        self.assertEqual(live_hub.subscriber_count, 0)

    async def test_event_mode_subscribes_only_precise_hub(self):
        live_hub = live_mail.LiveMailHub()
        coarse_hub = EventHub()
        auth = mock.AsyncMock(return_value=True)
        resp = self._make(True, live_hub, coarse_hub, auth)
        gen = resp.body_iterator
        await gen.__anext__()
        # Coarse/global publication must never be delivered on the precise stream.
        coarse_hub.publish({
            "type": "new_mail",
            "addresses": ["a@example.test"],
            "synced_accounts": [11],
            "exact": True,
            "ts": 1,
        })
        live_hub.publish(1, {"type": "new_mail", "message": {"id": 7, "otp": "***"}})
        frame = await asyncio.wait_for(gen.__anext__(), timeout=2.0)
        self.assertIn('"id": 7', frame)
        self.assertEqual(coarse_hub.subscriber_count, 0)
        await gen.aclose()

    async def test_event_mode_closes_for_coarse_reconnect_when_mode_falls_back(self):
        live_hub = live_mail.LiveMailHub()
        auth = mock.AsyncMock(return_value=True)
        resp = self._make(True, live_hub, EventHub(), auth)
        gen = resp.body_iterator
        await gen.__anext__()
        live_hub.publish(1, {"type": "new_mail", "message": {"id": 8, "otp": "***"}})
        self.state.live_mail_active = False  # events worker crashed; watcher fallback
        frame = await asyncio.wait_for(gen.__anext__(), timeout=2.0)
        self.assertIn("mailbox_changed", frame)
        with self.assertRaises(StopAsyncIteration):
            await gen.__anext__()
        self.assertEqual(live_hub.subscriber_count, 0)

    async def test_non_event_mode_uses_coarse_hub_only(self):
        live_hub = live_mail.LiveMailHub()
        coarse_hub = EventHub()
        auth = mock.AsyncMock(return_value=True)
        resp = self._make(False, live_hub, coarse_hub, auth)
        gen = resp.body_iterator
        await gen.__anext__()
        self.assertEqual(live_hub.subscriber_count, 0)
        self.assertEqual(coarse_hub.subscriber_count, 1)
        coarse_hub.publish({
            "type": "new_mail",
            "addresses": ["a@example.test"],
            "synced_accounts": [11],
            "exact": True,
            "ts": 5,
        })
        frame = await asyncio.wait_for(gen.__anext__(), timeout=2.0)
        data = json.loads(frame.split("data: ", 1)[1])
        self.assertEqual(data, {"type": "new_mail", "ts": 5})
        await gen.aclose()
        self.assertEqual(coarse_hub.subscriber_count, 0)

    async def test_short_link_alias_change_blocks_further_summary(self):
        live_hub = live_mail.LiveMailHub()
        req = _StreamRequest(self.state)
        auth = lambda: main_mod._verify_short_alias_access(req, "Abcd1234Ef", 1)
        with mock.patch.object(
            main_mod,
            "_lookup_short_alias",
            new=mock.AsyncMock(side_effect=[{"id": 1}, {"id": 2}]),
        ):
            resp = self._make(True, live_hub, EventHub(), auth)
            gen = resp.body_iterator
            await gen.__anext__()
            live_hub.publish(1, {"type": "new_mail", "message": {"id": 1, "otp": "***"}})
            frame = await asyncio.wait_for(gen.__anext__(), timeout=2.0)
            self.assertIn('"id": 1', frame)
            # The short link now resolves to a different alias: no summary may leak.
            live_hub.publish(1, {"type": "new_mail", "message": {"id": 2, "otp": "***"}})
            revoked = await asyncio.wait_for(gen.__anext__(), timeout=2.0)
            self.assertEqual(revoked, "event: revoked\ndata: {}\n\n")
            with self.assertRaises(StopAsyncIteration):
                await gen.__anext__()
        self.assertEqual(live_hub.subscriber_count, 0)

    async def test_calibrate_all_wakes_precise_subscriber_to_disconnect(self):
        live_hub = live_mail.LiveMailHub()
        auth = mock.AsyncMock(return_value=True)
        resp = self._make(True, live_hub, EventHub(), auth)
        gen = resp.body_iterator
        await gen.__anext__()
        self.state.live_mail_active = False
        live_hub.calibrate_all()
        frame = await asyncio.wait_for(gen.__anext__(), timeout=2.0)
        self.assertIn("mailbox_changed", frame)
        with self.assertRaises(StopAsyncIteration):
            await gen.__anext__()
        self.assertEqual(live_hub.subscriber_count, 0)

    async def test_expired_short_link_blocks_summary_and_revokes(self):
        live_hub = live_mail.LiveMailHub()
        req = _StreamRequest(self.state)
        auth = lambda: main_mod._verify_short_alias_access(req, "Abcd1234Ef", 1)
        with mock.patch.object(
            main_mod,
            "_lookup_short_alias",
            new=mock.AsyncMock(side_effect=[None]),
        ):
            resp = self._make(True, live_hub, EventHub(), auth)
            gen = resp.body_iterator
            await gen.__anext__()
            live_hub.publish(1, {"type": "new_mail", "message": {"id": 3, "otp": "***"}})
            revoked = await asyncio.wait_for(gen.__anext__(), timeout=2.0)
            self.assertEqual(revoked, "event: revoked\ndata: {}\n\n")
            self.assertNotIn('"id": 3', revoked)
            with self.assertRaises(StopAsyncIteration):
                await gen.__anext__()
        self.assertEqual(live_hub.subscriber_count, 0)


class TimedSSEResponseTests(unittest.IsolatedAsyncioTestCase):
    async def test_asm_send_timing_wraps_send_and_skips_empty_tail(self):
        async def body():
            yield "event: ready\ndata: {}\n\n"

        response = live_mail._TimedSSEResponse(body(), media_type="text/event-stream")
        sent = []

        async def fake_send(message):
            if message.get("type") == "http.response.body" and message.get("body"):
                await asyncio.sleep(0.01)
            sent.append(message)

        async def fake_receive():
            await asyncio.Event().wait()

        recorded = []

        def fake_record(name, ms):
            recorded.append((name, ms))
            return True

        with mock.patch.object(perf, "record", side_effect=fake_record):
            await response(
                {
                    "type": "http",
                    "asgi": {"version": "3.0", "spec_version": "2.3"},
                    "http_version": "1.1",
                    "method": "GET",
                    "scheme": "http",
                    "path": "/events",
                    "raw_path": b"/events",
                    "query_string": b"",
                    "headers": [],
                    "client": ("127.0.0.1", 12345),
                    "server": ("testserver", 80),
                },
                fake_receive,
                fake_send,
            )
        sends = [item for item in recorded if item[0] == "server.sse_send_ms"]
        self.assertEqual(len(sends), 1)
        self.assertGreaterEqual(sends[0][1], 5.0)


class WiringHelperTests(unittest.IsolatedAsyncioTestCase):
    async def test_global_event_payload_never_carries_otp_or_body(self):
        payload = main_mod._sanitize_global_event({
            "type": "new_mail",
            "domains": ["example.test"],
            "addresses": ["a@example.test"],
            "synced_accounts": [11],
            "exact": True,
            "ts": 9,
            "otp": "123456",
            "message": {"otp": "123456", "text": "secret body"},
        })
        self.assertEqual(payload, {
            "type": "new_mail",
            "domains": ["example.test"],
            "addresses": ["a@example.test"],
            "synced_accounts": [11],
            "exact": True,
            "ts": 9,
        })
        self.assertNotIn("123456", json.dumps(payload, ensure_ascii=False))
        self.assertNotIn("secret body", json.dumps(payload, ensure_ascii=False))
        self.assertIsNone(main_mod._sanitize_global_event({"type": "mailbox_changed"}))

    async def test_invalidate_unread_cache_is_alias_scoped(self):
        fake = _FakeReads()
        old = main_mod._mail_stats
        main_mod._mail_stats = fake
        try:
            main_mod.invalidate_unread_cache(42)
            self.assertEqual(fake.invalidations, [42])
            main_mod.invalidate_unread_cache()
            self.assertEqual(fake.invalidations, [42, None])
        finally:
            main_mod._mail_stats = old
            main_mod.invalidate_unread_cache()

    async def test_short_link_auth_check_compares_current_alias_id(self):
        req = SimpleNamespace(app=SimpleNamespace(state=main_mod.app.state))
        with mock.patch.object(
            main_mod, "_lookup_short_alias", new=mock.AsyncMock(return_value={"id": 2})
        ):
            self.assertFalse(await main_mod._verify_short_alias_access(req, "Abcd1234Ef", 1))
            self.assertTrue(await main_mod._verify_short_alias_access(req, "Abcd1234Ef", 2))
            self.assertFalse(await main_mod._verify_short_alias_access(req, "Abcd1234Ef"))


if __name__ == "__main__":
    unittest.main()

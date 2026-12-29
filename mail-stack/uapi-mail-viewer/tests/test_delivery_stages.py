import asyncio
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, call, patch

import httpx

from app import idle_watcher, live_mail, mail_events, perf


class DeliveryStages(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.enabled = self.enterContext(patch.object(perf, "delivery_enabled", return_value=True))
        self.record = self.enterContext(patch.object(perf, "record_delivery"))
        self.count = self.enterContext(patch.object(perf, "count_delivery"))

    def test_explicit_channel_only(self):
        channel = idle_watcher._delivery_channel
        self.assertEqual(channel("custom@unit", "local", "inbox@unit", "local"), "custom")
        self.assertEqual(channel("custom@unit", "local", "inbox@other", "local"), "unknown")
        self.assertEqual(channel("owner@unit", "local", "inbox@unit", "local"), "unknown")
        self.assertEqual(channel("owner@unit", "", "owner", "local"), "unknown")
        self.assertEqual(channel("owner@unit", "imap.mail.icloud.com", "owner", "local"), "icloud")
        self.assertEqual(channel("owner@icloud.com", "local", "inbox@unit", "local"), "relay")

    def test_direct_host_normalization_and_no_suffix_inference(self):
        channel = idle_watcher._delivery_channel
        owner = "demo@icloud.com"
        self.assertEqual(channel(owner, "imap.mail.me.com", owner, "local"), "icloud")
        self.assertEqual(channel(" Demo@unit ", " ImAp.MaIl.Me.CoM ", " Demo ", "local"), "icloud")
        self.assertEqual(channel(owner, "imap.mail.me.com.invalid", owner, "local"), "unknown")
        self.assertEqual(channel(owner, "other", owner, "local"), "unknown")
        self.assertEqual(channel(" Custom@Unit ", " LOCAL ", " Inbox@UNIT ", " Local "), "custom")

    def test_missing_and_inverted_times(self):
        live_mail._record_archive({}, 100, "unknown")
        live_mail._record_archive({"created_at": 200, "internal_date": 300}, 100, "unknown")
        self.record.assert_not_called()

    async def test_first_attempt_failure_then_retry_and_change(self):
        pool = MagicMock()
        # psycopg creates both context managers synchronously.
        conn = MagicMock()
        pool.connection.return_value.__aenter__.return_value = conn
        cursor = MagicMock()
        conn.cursor.return_value.__aenter__.return_value = cursor
        cursor.execute = AsyncMock()
        first = dict(id=1, alias_id=2, message_id=3, kind="insert", attempts=0)
        cursor.fetchall = AsyncMock(return_value=[
            first, dict(first, id=2, message_id=4, attempts=1), dict(first, id=3, kind="update")
        ])
        hub = MagicMock()
        state = SimpleNamespace(live_mail_hub=hub, idle_watcher=MagicMock())
        state.idle_watcher.delivery_channel.return_value = "custom"
        handle = live_mail.build_event_handle(SimpleNamespace(state=state), pool, lambda _: None)
        row = dict(account_id=9, internal_date=1_000_000, created_at=4_000_000)
        with (
            patch.object(live_mail, "_fetch_committed_rows", return_value={
                (2, 3): row, (2, 4): row
            }),
            patch.object(live_mail, "_is_readable", return_value=True),
            patch.object(live_mail, "_prepare_item", side_effect=[RuntimeError("unavailable"), {}]),
            patch.object(live_mail.time, "time_ns", return_value=9_000_000),
            patch.object(mail_events, "_mark_processed") as done,
            patch.object(mail_events, "_mark_failed") as failed,
        ):
            await mail_events._drain_events(pool, handle, asyncio.Event())
        done.assert_awaited_once_with(pool, [2, 3])
        self.assertEqual(failed.await_args.args[1][0][0], 1)
        self.assertEqual(self.count.call_args_list, [
            call(processed=3, retried=1), call(failed=1)
        ])
        self.assertEqual(self.record.call_args_list, [
            call("server.archive_lag_ms", 3, "custom"),
            call("server.event_wait_ms", 5, "custom"),
            call("server.event_dispatch_ms", unittest.mock.ANY, "custom"),
        ])
        self.assertFalse(mail_events.retry_ids.get())

    async def test_mail_to_dispatch_uses_each_row_and_its_publication_time(self):
        hub = MagicMock()
        state = SimpleNamespace(live_mail_hub=hub, idle_watcher=MagicMock())
        state.idle_watcher.delivery_channel.return_value = "relay"
        handle = live_mail.build_event_handle(SimpleNamespace(state=state), None, lambda _: None)
        rows = {
            (2, 3): dict(account_id=9, internal_date=1_000_000, created_at=4_000_000),
            (2, 4): dict(account_id=9, internal_date=6_000_000, created_at=7_000_000),
        }
        clock = SimpleNamespace(time_ns=lambda: 9_000_000, perf_counter=lambda: 10.0)

        def publish(alias_id, event):
            clock.perf_counter = lambda: 10.125 if hub.publish.call_count == 1 else 10.25

        hub.publish.side_effect = publish
        with (
            patch.object(live_mail, "time", clock),
            patch.object(live_mail, "_fetch_committed_rows", return_value=rows),
            patch.object(live_mail, "_is_readable", return_value=True),
            patch.object(live_mail, "_prepare_item", return_value={}),
        ):
            outcomes = await handle.handle_batch([(1, "insert", 2, 3), (2, "insert", 2, 4)])
        self.assertEqual(outcomes, {1: None, 2: None})
        self.assertEqual(hub.publish.call_count, 2)
        self.assertEqual(self.record.call_args_list, [
            call("server.archive_lag_ms", 3, "relay"),
            call("server.event_wait_ms", 5, "relay"),
            call("server.archive_lag_ms", 1, "relay"),
            call("server.event_wait_ms", 2, "relay"),
            call("server.event_dispatch_ms", 125, "relay"),
            call("server.mail_to_dispatch_ms", 133, "relay"),
            call("server.event_dispatch_ms", 250, "relay"),
            call("server.mail_to_dispatch_ms", 253, "relay"),
        ])

    async def test_invalid_mail_time_preserves_dispatch_and_no_publish_skips_total(self):
        hub = live_mail.LiveMailHub()
        state = SimpleNamespace(live_mail_hub=hub)
        handle = live_mail.build_event_handle(SimpleNamespace(state=state), None, lambda _: None)
        row = dict(internal_date=1_000_000, created_at=4_000_000)
        with (
            patch.object(live_mail, "_fetch_committed_row", return_value=row),
            patch.object(live_mail, "_is_readable", return_value=True),
            patch.object(live_mail, "_prepare_item", return_value={}),
            patch.object(live_mail.time, "time_ns", return_value=9_000_000),
        ):
            await handle(1, "insert", 2, 3)
            self.assertEqual(self.record.call_args_list, [
                call("server.archive_lag_ms", 3, "unknown"),
                call("server.event_wait_ms", 5, "unknown"),
            ])
            queue = hub.subscribe(2)
            for invalid in (None, True, "1", 0, -1, 9_000_001):
                with self.subTest(invalid=invalid):
                    self.record.reset_mock()
                    row["internal_date"] = invalid
                    await handle(2, "insert", 2, 4)
                    self.assertEqual(queue.get_nowait()["type"], "new_mail")
                    self.assertEqual(self.record.call_args_list, [
                        call("server.event_wait_ms", 5, "unknown"),
                        call("server.event_dispatch_ms", unittest.mock.ANY, "unknown"),
                    ])

    async def test_chunk_start_and_disabled_collection(self):
        app = SimpleNamespace(state=SimpleNamespace())
        handle = live_mail.build_event_handle(app, None, lambda _: None)
        row = dict(created_at=1_000_000)
        with (
            patch.object(live_mail, "_MAX_INSERT_BATCH", 1),
            patch.object(live_mail, "_fetch_committed_row", return_value=row),
            patch.object(live_mail, "_is_readable", return_value=True),
            patch.object(live_mail.time, "time_ns", side_effect=[2_000_000, 8_000_000]),
        ):
            events = [(1, "insert", 2, 3), (2, "insert", 2, 4)]
            await handle.handle_batch(events)
            self.enabled.return_value = False
            await handle(*events[0])
        self.assertEqual(self.record.call_args_list, [
            call("server.event_wait_ms", 1, "unknown"),
            call("server.event_wait_ms", 7, "unknown"),
        ])

    async def test_coalesced_wait_uses_first_enqueue_until_slot(self):
        watcher = MagicMock(spec=idle_watcher.MaddyIdleWatcher)
        watcher._stop = asyncio.Event()
        watcher._pending_account_ids = set()
        watcher._adaptive_sync_enabled.return_value = False
        watcher.coalesced_events = watcher.sync_batches = 0
        watcher.publish_new_mail = False
        watcher.delivery_channel.return_value = "relay"
        state = {"task": SimpleNamespace(done=lambda: False)}
        watcher._state_for.return_value = state
        watcher._sync_sem = asyncio.Semaphore(1)
        watcher._sync_account = AsyncMock(side_effect=asyncio.CancelledError)
        cls = idle_watcher.MaddyIdleWatcher
        clock = SimpleNamespace(monotonic=MagicMock(side_effect=[1, 1.125, 1.5]), perf_counter=lambda: 0)
        with patch.object(idle_watcher, "time", clock):
            cls._enqueue_accounts(watcher, [1], [])
            cls._enqueue_accounts(watcher, [1], [])
            with self.assertRaises(asyncio.CancelledError):
                await cls._run_account_sync(watcher, 1, set())
        self.record.assert_called_once_with("server.idle_wait_ms", 500, "relay")

    async def test_monitoring_errors_do_not_interrupt_publication(self):
        hub = MagicMock()
        watcher = MagicMock()
        watcher.delivery_channel.side_effect = ValueError()
        app = SimpleNamespace(state=SimpleNamespace(live_mail_hub=hub, idle_watcher=watcher))
        handle = live_mail.build_event_handle(app, None, lambda _: None)
        row = dict(account_id=1, internal_date=1, created_at=10**400)
        with (
            patch.object(live_mail, "_fetch_committed_row", return_value=row),
            patch.object(live_mail, "_is_readable", return_value=True),
            patch.object(live_mail, "_prepare_item", return_value={}),
            patch.object(live_mail, "_delivery_start", return_value=(1, object())),
        ):
            outcomes = await handle.handle_batch([(1, "insert", 2, 3)])
        self.assertEqual(outcomes, {1: None})
        hub.publish.assert_called_once_with(2, {"type": "new_mail", "message": {}})

    def _sync_watcher(self):
        watcher = MagicMock(spec=idle_watcher.MaddyIdleWatcher)
        watcher._ensure_sync_session = AsyncMock()
        watcher._session_generation = watcher.sync_calls = 0
        watcher._session_cookie = watcher._session_csrf = ""
        watcher.uapi_public_host = watcher.uapi_base_url = ""
        watcher._last_sync_status = {}
        watcher.delivery_channel.return_value = "unknown"
        watcher.http_client = SimpleNamespace(post=AsyncMock(return_value=SimpleNamespace(status_code=202)))
        return watcher

    async def test_accepted_response_is_only_request_time(self):
        watcher = self._sync_watcher()
        with patch.object(idle_watcher.time, "perf_counter", side_effect=[1, 1.25]):
            self.assertTrue(await idle_watcher.MaddyIdleWatcher._sync_account(watcher, 1))
        self.record.assert_called_once_with("server.sync_request_ms", 250, "unknown")

    async def test_timeout_and_cancellation_are_timed_and_reraised(self):
        for error in (httpx.ReadTimeout("timeout"), asyncio.CancelledError()):
            with self.subTest(error=type(error).__name__):
                watcher = self._sync_watcher()
                watcher.http_client.post.side_effect = error
                self.record.reset_mock()
                with (
                    patch.object(idle_watcher.time, "perf_counter", side_effect=[1, 76]),
                    self.assertRaises(type(error)) as raised,
                ):
                    await idle_watcher.MaddyIdleWatcher._sync_account(watcher, 1)
                self.assertIs(raised.exception, error)
                self.record.assert_called_once_with("server.sync_request_ms", 75000, "unknown")

    async def test_timing_failure_preserves_request_error_and_success(self):
        watcher = self._sync_watcher()
        error = httpx.ReadTimeout("timeout")
        watcher.http_client.post.side_effect = error
        with (
            patch.object(idle_watcher.time, "perf_counter", side_effect=[1, ArithmeticError()]),
            self.assertRaises(httpx.ReadTimeout) as raised,
        ):
            await idle_watcher.MaddyIdleWatcher._sync_account(watcher, 1)
        self.assertIs(raised.exception, error)
        watcher.http_client.post.side_effect = None
        watcher.delivery_channel.side_effect = ValueError()
        self.assertTrue(await idle_watcher.MaddyIdleWatcher._sync_account(watcher, 1))

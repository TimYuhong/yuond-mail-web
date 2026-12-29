import asyncio
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

from app import live_mail
from app.idle_watcher import EventHub


def _mail(ts, address="alpha"):
    return {
        "type": "new_mail",
        "addresses": [address],
        "synced_accounts": [1],
        "exact": True,
        "ts": ts,
    }


class NotificationQueueTests(unittest.IsolatedAsyncioTestCase):
    async def test_overflow_pins_one_hint_and_keeps_latest_per_slow_client(self):
        hub = EventHub(max_clients=4)
        slow, fast = hub.subscribe(), hub.subscribe()
        other = hub.subscribe("beta", 1)
        self.assertEqual(slow.maxsize, 128)
        for i in range(512):
            event = _mail(i)
            hub.publish(dict(event, message={"text": "private"}, otp="private"))
            self.assertEqual(fast.get_nowait(), event)
            if i == 127:
                self.assertEqual(slow.qsize(), 128)
                self.assertEqual(hub.dropped_events, 0)
        self.assertTrue(other.empty())
        self.assertEqual(hub.stats()["dropped_events"], 512 - 127)
        self.assertEqual(slow.qsize(), 128)
        self.assertEqual(await slow.get(), {"type": "resync_required"})
        self.assertEqual([slow.get_nowait() for _ in range(127)],
                         [_mail(i) for i in range(385, 512)])
        self.assertTrue(slow.empty())

    async def test_hint_rearms_after_consumption_and_never_reaches_legacy_alias(self):
        hub = EventHub()
        global_q = hub.subscribe()
        legacy = hub.subscribe("Alpha", 1)
        for i in range(129):
            hub.publish(_mail(i))
        self.assertEqual(global_q.get_nowait(), {"type": "resync_required"})
        hub.publish({"type": "vault_changed", "addresses": ["hidden"], "body": "private"})
        hub.publish(_mail(129))
        self.assertEqual(global_q.get_nowait(), {"type": "resync_required"})
        tail = [global_q.get_nowait() for _ in range(127)]
        self.assertEqual(tail[-2:], [{"type": "vault_changed"}, _mail(129)])
        self.assertEqual(legacy.qsize(), 32)
        self.assertEqual([legacy.get_nowait() for _ in range(32)],
                         [_mail(i) for i in range(98, 130)])

    async def test_idle_redaction_does_not_change_alias_routing_data(self):
        reads = SimpleNamespace(alist_vault_aliases=AsyncMock(
            return_value=[{"account_id": 1, "address": "hidden"}]
        ))
        event = dict(_mail(1), sync_ms=1, domains=["derived"])
        self.assertEqual(await live_mail.redact_idle_global_event(event, reads), event)
        for addresses, kind in [
            (["HIDDEN"], "vault_changed"),
            (["alpha", "hidden"], "resync_required"),
            ([], "resync_required"),
        ]:
            raw = dict(event, addresses=list(addresses))
            self.assertEqual(await live_mail.redact_idle_global_event(raw, reads),
                             {"type": kind})
            self.assertEqual(raw["addresses"], addresses)
        reads.alist_vault_aliases.side_effect = RuntimeError("lookup failed")
        with self.assertRaises(RuntimeError):
            await live_mail.redact_idle_global_event(event, reads)
        self.assertEqual(await live_mail.redact_idle_global_event(_mail(2), reads), _mail(2))

    async def test_precise_overflow_keeps_calibration_behind_auth(self):
        hub = live_mail.LiveMailHub()
        state = SimpleNamespace(live_mail_active=True, live_mail_hub=hub)
        request = SimpleNamespace(app=SimpleNamespace(state=state),
                                  is_disconnected=AsyncMock(return_value=False))
        auth = AsyncMock(side_effect=[True, False])
        response = live_mail.single_mailbox_stream(
            request, {"id": 1, "address": "alpha"}, auth,
            per_frame_auth=True, include_server_timing=False, auth_recheck_s=3600,
        )
        stream = response.body_iterator
        try:
            await stream.__anext__()
            for i in range(34):
                hub.publish(1, {"type": "new_mail", "message": {"id": i}})
            self.assertEqual(hub.dropped_events, 1)
            self.assertEqual(await stream.__anext__(),
                             'event: mailbox_changed\ndata: {"type":"mailbox_changed"}\n\n')
            self.assertEqual(await stream.__anext__(), "event: revoked\ndata: {}\n\n")
            self.assertEqual(auth.await_count, 2)
        finally:
            await stream.aclose()
        self.assertEqual(hub.subscriber_count, 0)


class BatchNotificationTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.live = live_mail.LiveMailHub()
        self.coarse = EventHub()
        self.global_q = self.coarse.subscribe()
        self.vault = AsyncMock(return_value=False)
        state = SimpleNamespace(live_mail_hub=self.live, event_hub=self.coarse,
                                reads=SimpleNamespace(ais_vaulted=self.vault))
        self.reads = state.reads
        self.changed = Mock()
        self.handle = live_mail.build_event_handle(SimpleNamespace(state=state),
                                                   None, self.changed)

        async def fetch(pool, pairs):
            return {(aid, mid): {"id": mid, "alias_id": aid, "account_id": 1,
                                 "address": f"box-{aid}"} for aid, mid in pairs}

        async def prepare(app, row, started):
            return {"id": row["id"], "otp": "private"}

        self.prepare = AsyncMock(side_effect=prepare)
        patches = [
            patch.object(live_mail, "_fetch_committed_rows", fetch),
            patch.object(live_mail, "_is_readable", return_value=True),
            patch.object(live_mail, "_prepare_item", self.prepare),
        ]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)

    async def test_ready_aliases_share_one_vault_check_per_wave(self):
        lookup = AsyncMock(side_effect=[{2}, {1}])
        self.reads.aget_vault_alias_ids = lookup
        outcomes = await self.handle.handle_batch([
            (1, "insert", 1, 1), (2, "insert", 2, 2),
            (3, "insert", 1, 3), (4, "insert", 2, 4),
        ])
        self.assertEqual(outcomes, {1: None, 2: None, 3: None, 4: None})
        self.assertEqual(lookup.await_count, 2)
        self.vault.assert_not_awaited()
        events = [self.global_q.get_nowait() for _ in range(4)]
        for wave, address in ((events[:2], "box-1"), (events[2:], "box-2")):
            self.assertIn({"type": "vault_changed"}, wave)
            self.assertEqual([e["addresses"] for e in wave if "addresses" in e], [[address]])

    async def test_slow_summary_cannot_reuse_earlier_batch_vault_result(self):
        self.live.subscribe(3)
        gate = asyncio.Event()

        async def prepare(app, row, started):
            await gate.wait()
            return {"id": row["id"]}

        self.prepare.side_effect = prepare
        self.reads.aget_vault_alias_ids = AsyncMock(return_value=set())
        batch = asyncio.create_task(self.handle.handle_batch([
            (i, "insert", i, i) for i in (1, 2, 3)
        ]))
        try:
            first = [await asyncio.wait_for(self.global_q.get(), 2) for _ in range(2)]
            self.assertEqual(sorted(e["addresses"][0] for e in first), ["box-1", "box-2"])
            self.vault.return_value = True
        finally:
            gate.set()
            outcomes = await batch
        self.assertEqual(outcomes, {1: None, 2: None, 3: None})
        self.vault.assert_awaited_once_with(3)
        self.assertEqual(self.global_q.get_nowait(), {"type": "vault_changed"})
        self.assertTrue(self.global_q.empty())

    async def test_failed_or_malformed_vault_batch_never_discloses_addresses(self):
        for lookup in (AsyncMock(side_effect=RuntimeError("lookup failed")),
                       AsyncMock(return_value={"1"})):
            self.reads.aget_vault_alias_ids = lookup
            outcomes = await self.handle.handle_batch([
                (1, "insert", 1, 1), (2, "insert", 2, 2), (3, "delete", 1, 1),
            ])
            self.assertIsInstance(outcomes[1], Exception)
            self.assertIsInstance(outcomes[2], Exception)
            self.assertIsNone(outcomes[3])
            self.assertTrue(self.global_q.empty())
            self.vault.assert_not_awaited()

    async def test_fast_alias_publishes_while_other_alias_preserves_change_order(self):
        slow, fast = self.live.subscribe(1), self.live.subscribe(2)
        gate = asyncio.Event()

        async def prepare(app, row, started):
            if row["id"] == 1:
                await gate.wait()
            return {"id": row["id"]}

        self.prepare.side_effect = prepare
        batch = asyncio.create_task(self.handle.handle_batch([
            (1, "insert", 1, 1), (2, "update", 1, 1),
            (3, "insert", 1, 3), (4, "insert", 2, 4),
        ]))
        try:
            self.assertEqual((await asyncio.wait_for(fast.get(), 2))["message"]["id"], 4)
            self.assertEqual(self.global_q.get_nowait()["addresses"], ["box-2"])
            self.assertTrue(slow.empty())
            self.assertFalse(batch.done())
        finally:
            gate.set()
            outcomes = await batch
        self.assertEqual(outcomes, {1: None, 2: None, 3: None, 4: None})
        self.assertEqual(slow.get_nowait()["message"]["id"], 1)
        self.assertEqual(slow.get_nowait(), {"type": "mailbox_changed"})
        self.assertEqual(slow.get_nowait()["message"]["id"], 3)

    async def test_coarse_only_skips_summaries_and_calibrates_late_subscriber(self):
        late = []

        async def check(aid):
            if aid == 1:
                late.append(self.live.subscribe(aid))
                return True
            return False

        self.vault.side_effect = check
        legacy = self.coarse.subscribe("box-1", 1)
        outcomes = await self.handle.handle_batch([(1, "insert", 1, 1), (2, "insert", 2, 2)])
        self.assertEqual(outcomes, {1: None, 2: None})
        self.prepare.assert_not_awaited()
        self.assertEqual(late[0].get_nowait(), {"type": "mailbox_changed"})
        self.assertTrue(legacy.empty())
        events = {ev["type"]: ev for ev in (self.global_q.get_nowait(), self.global_q.get_nowait())}
        self.assertEqual(events["vault_changed"], {"type": "vault_changed"})
        self.assertEqual(events["new_mail"]["addresses"], ["box-2"])
        self.assertEqual(self.changed.call_count, 2)

    async def test_background_fetch_late_subscription_calibrates_then_uses_small_batches(self):
        queues = []

        async def fetch(pool, pairs):
            queues.append(self.live.subscribe(1))
            return {(1, 1): {"id": 1, "alias_id": 1, "address": "box-1"}}

        with patch.object(live_mail, "_fetch_committed_rows", fetch):
            outcomes = await self.handle.handle_batch([
                (i, "insert", i, 1) for i in range(1, 65)
            ])
        self.assertTrue(all(error is None for error in outcomes.values()))
        self.prepare.assert_not_awaited()
        self.assertEqual(queues[0].get_nowait(), {"type": "mailbox_changed"})
        self.assertEqual(self.handle.event_batch_size(), 16)

    async def test_hot_alias_rechecks_after_otp_wait_and_shares_ready_decision(self):
        q = self.live.subscribe(1)
        gate = asyncio.Event()
        third_ready = asyncio.Event()
        hidden = set()

        async def prepare(app, row, started):
            if row["id"] == 2:
                await gate.wait()
            if row["id"] == 3:
                third_ready.set()
            return {"id": row["id"]}

        self.prepare.side_effect = prepare
        self.vault.side_effect = lambda aid: aid in hidden
        self.reads.aget_vault_alias_ids = AsyncMock(return_value=set())
        batch = asyncio.create_task(self.handle.handle_batch([
            (i, "insert", 1, i) for i in range(1, 4)
        ]))
        try:
            first = await asyncio.wait_for(self.global_q.get(), 2)
            self.assertEqual(first["addresses"], ["box-1"])
            await asyncio.wait_for(third_ready.wait(), 2)
            hidden.add(1)
        finally:
            gate.set()
            outcomes = await batch
        self.assertEqual(outcomes, {1: None, 2: None, 3: None})
        self.assertEqual(self.vault.await_count, 2)
        self.reads.aget_vault_alias_ids.assert_not_awaited()
        self.assertEqual([q.get_nowait()["message"]["id"] for _ in range(3)], [1, 2, 3])
        for _ in range(2):
            self.assertEqual(self.global_q.get_nowait(), {"type": "vault_changed"})
        self.assertTrue(self.global_q.empty())

    async def test_vault_rechecked_after_slow_preparation_and_error_isolated(self):
        q = self.live.subscribe(1)
        gate = asyncio.Event()

        async def prepare(app, row, started):
            if row["id"] == 2:
                await gate.wait()
            return {"id": row["id"], "otp": "private"}

        self.prepare.side_effect = prepare
        self.vault.side_effect = [False, True, RuntimeError("lookup failed")]
        batch = asyncio.create_task(self.handle.handle_batch([
            (1, "insert", 1, 1), (2, "insert", 1, 2),
            (3, "delete", 1, 1), (4, "insert", 1, 4),
        ]))
        try:
            first = await asyncio.wait_for(self.global_q.get(), 2)
            self.assertEqual(first["addresses"], ["box-1"])
            self.assertNotIn("message", first)
            self.assertNotIn("otp", first)
        finally:
            gate.set()
            outcomes = await batch
        self.assertIsInstance(outcomes[4], RuntimeError)
        self.assertEqual([outcomes[i] for i in (1, 2, 3)], [None, None, None])
        self.assertEqual(self.global_q.get_nowait(), {"type": "vault_changed"})
        self.assertTrue(self.global_q.empty())
        self.assertEqual([q.get_nowait()["type"] for _ in range(3)],
                         ["new_mail", "new_mail", "mailbox_changed"])
        self.assertTrue(q.empty())

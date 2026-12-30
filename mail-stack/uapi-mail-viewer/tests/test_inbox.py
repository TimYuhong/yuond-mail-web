import asyncio
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest import mock

import httpx
from fastapi import HTTPException

if __package__:
    from .test_recent_arrivals import Archive, NOW, WINDOW
else:
    from test_recent_arrivals import Archive, NOW, WINDOW

from app import inbox, mail_reader, main
from app.db import ReadStateStore


class InboxTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.pool = Archive()
        self.addCleanup(self.pool.db.close)
        self.reads = ReadStateStore(":memory:")
        self.addCleanup(self.reads.close)
        self.app = SimpleNamespace(pg_pool=self.pool, reads=self.reads)
        self.request = SimpleNamespace(app=SimpleNamespace(state=self.app))
        self.reads.add_vault_alias(2, "Personal", 11, "private")

    async def page(self, **kwargs):
        return await inbox.page(self.request, **kwargs)

    def deliver_twice(self, mid):
        self.pool.add(mid)
        self.pool.db.execute("INSERT INTO alias_messages VALUES(2, ?, '5678', ?)", (mid, NOW))

    async def test_deep_history_and_first_pin_with_submillisecond_and_same_message_ties(self):
        now = NOW - 9999 * WINDOW
        for mid in range(1, 122):
            self.pool.add(mid, archived=now, state="metadata_only")
        self.deliver_twice(122)
        self.pool.add(123, archived=NOW - 1)
        first = await self.page(limit=1)
        self.assertEqual([(r["id"], r["alias_id"]) for r in first["items"]], [(122, 2)])
        self.assertEqual(first["items"][0]["archived_ns"], str(NOW))
        self.pool.add(124)  # New delivery, same ns, higher ID.
        self.pool.add(125, archived=NOW + 1)
        self.assertEqual(await self.page(limit=1, cursor=first["first_cursor"]), first)
        second = await self.page(limit=1, cursor=first["next_cursor"])
        self.assertEqual([(r["id"], r["alias_id"]) for r in second["items"]], [(122, 1)])
        self.assertEqual(await self.page(limit=1, cursor=second["first_cursor"]), second)
        seen = []
        page = second
        while page["next_cursor"]:
            page = await self.page(limit=17, cursor=page["next_cursor"])
            seen.extend(r["id"] for r in page["items"])
        self.assertEqual(seen, [123, *range(121, 0, -1)])
        self.assertEqual(len(self.pool.calls), 12)
        self.assertNotIn("OFFSET", self.pool.calls[-1][0])
        self.assertEqual((await self.page(limit=1))["items"][0]["id"], 125)

    async def test_after_strict_lower_bound_and_older_cursor_can_be_combined(self):
        self.pool.add(1)
        pin = (await self.page())["first_cursor"]
        self.pool.db.execute("INSERT INTO alias_messages VALUES (2, 1, '', ?)", (NOW,))
        self.pool.add(2)
        self.pool.add(3, archived=NOW - 1)
        self.pool.add(4, archived=NOW + 1)
        first = await self.page(limit=2, after=pin)
        self.assertEqual([r["id"] for r in first["items"]], [4, 2])
        second = await self.page(limit=2, after=pin, cursor=first["next_cursor"])
        self.assertEqual([(r["id"], r["alias_id"]) for r in second["items"]], [(1, 2)])
        self.assertIsNone(second["next_cursor"])
        self.assertEqual(await self.page(limit=2, after=pin, cursor=first["first_cursor"]), first)
        self.assertEqual((await self.page(after=pin, cursor=pin))["items"], [])
        self.assertEqual((await self.page(after=pin, scope="vault"))["items"], second["items"])
        self.assertEqual([r["id"] for r in (await self.page(after=pin, q="Message 2"))["items"]], [2])

    async def test_small_read_and_vault_sets_intersect_only_exact_recipients(self):
        self.deliver_twice(1)
        self.deliver_twice(2)
        self.reads.mark_read(1, [1, 2])
        self.assertFalse((await self.page(scope="vault", state="read"))["items"])
        self.assertFalse(self.pool.calls)
        self.reads.mark_read(2, [2])
        result = await self.page(scope="vault", state="read")
        self.assertEqual([(row["alias_id"], row["id"]) for row in result["items"]], [(2, 2)])
        sql, args = self.pool.calls[-1]
        self.assertIn("IN (VALUES", sql)
        self.assertEqual(args[:-1], (2, 2))
        # SQLite can change between the set lookup and the final membership check.
        with mock.patch.object(self.reads, "ainbox_flags", return_value=(set(), {})):
            self.assertFalse((await self.page(scope="vault", state="read"))["items"])

    async def test_partial_sets_cannot_exclude_reads_or_vault_members_beyond_the_limit(self):
        for aid in range(4, 304):
            self.reads.add_vault_alias(aid, f"mail{aid}", 11)
        self.pool.db.execute("INSERT INTO aliases VALUES (303, 11, 'mail303', '', 1)")
        self.pool.add(500, aid=303)
        self.reads.mark_read(303, [500])
        for previous in (0, 255, 256):
            self.reads.mark_read(1, range(1, previous + 1))
            items = (await self.page(scope="vault", state="read"))["items"]
            self.assertEqual([(row["alias_id"], row["id"]) for row in items], [(303, 500)])

    async def test_after_sparse_probes_skip_the_entire_old_archive(self):
        for mid in range(1, 1002):
            self.pool.add(mid)
        pin = (await self.page(limit=1))["first_cursor"]
        self.pool.add(1002)
        self.reads.mark_read(1, range(1, 1003))
        self.pool.calls.clear()
        with mock.patch.object(self.reads, "ainbox_flags", wraps=self.reads.ainbox_flags) as flags:
            result = await self.page(after=pin, account_id=11, state="unread", limit=1)
            self.assertEqual(result, {"items": [], "first_cursor": None, "next_cursor": None})
            flags.assert_awaited_once_with([(1, 1002)])
        self.assertEqual(len(self.pool.calls), 1)
        self.assertIn("(m.created_at, m.id) >= ", self.pool.calls[0][0])

    async def test_after_rejects_ordinary_page_cursor_and_invalid_inputs(self):
        self.pool.add(1)
        self.pool.add(2)
        first = await self.page(limit=1)
        self.pool.calls.clear()
        for after in ("", "bad", "i!", first["next_cursor"]):
            with self.assertRaises(HTTPException) as error:
                await self.page(after=after, state="read")
            self.assertEqual(error.exception.status_code, 400)
        self.assertFalse(self.pool.calls)

    async def test_exact_filters_and_compact_projection_without_otp_or_mime(self):
        self.deliver_twice(1)
        self.pool.add(2, aid=3)
        self.pool.add(3, aid=3)  # Wrong account in archive: must never appear.
        self.pool.db.execute("UPDATE archived_messages SET account_id=12 WHERE id=2")
        self.reads.mark_read(2, [1])
        with mock.patch.object(main, "_clean_message_row_otp", side_effect=AssertionError):
            data = await self.page(account_id=11, scope="vault", state="read")
        self.assertEqual(len(data["items"]), 1)
        row = data["items"][0]
        self.assertEqual(set(row), {
            "id", "alias_id", "account_id", "address", "is_vaulted", "from", "subject",
            "received_at", "archived_ms", "archived_ns", "unread"
        })
        self.assertEqual(row["address"], "personal")
        self.assertEqual(row["account_id"], 11)
        self.assertTrue(row["is_vaulted"])
        self.assertFalse(row["unread"])
        self.assertEqual(row["archived_ms"], NOW // 1_000_000)
        self.assertEqual(int(datetime.fromisoformat(row["received_at"]).timestamp() * 1000),
                         row["archived_ms"])
        self.assertEqual([r["alias_id"] for r in (await self.page(scope="external"))["items"]], [3, 1])
        self.assertEqual([r["alias_id"] for r in (await self.page(state="unread"))["items"]], [3, 1])
        self.assertEqual((await self.page(account_id=12))["items"][0]["alias_id"], 3)
        self.pool.db.execute("UPDATE accounts SET enabled=0 WHERE id=12")
        self.pool.db.execute("UPDATE aliases SET enabled=0 WHERE id=1")
        self.assertEqual(await self.page(state="unread"),
                         {"items": [], "first_cursor": None, "next_cursor": None})
        self.pool.db.execute("DELETE FROM alias_messages WHERE alias_id=2")
        self.assertEqual((await self.page())["items"], [])

    async def test_sparse_read_and_unread_scan_until_next_matching_delivery(self):
        for mid in range(1, 1002):
            self.pool.add(mid)
        self.reads.mark_read(1, [2, 5])
        self.assertEqual([r["id"] for r in (await self.page(state="read"))["items"]], [5, 2])
        self.assertEqual(len(self.pool.calls), 1)
        self.reads.mark_read(1, range(4, 1002))
        first = await self.page(state="unread", limit=1)
        self.assertEqual([r["id"] for r in first["items"]], [3])
        second = await self.page(state="unread", limit=1, cursor=first["next_cursor"])
        self.assertEqual([r["id"] for r in second["items"]], [1])
        self.assertIsNone(second["next_cursor"])
        self.assertLess(len(self.pool.calls), 12)
        self.assertLessEqual(max(params[-1] for _, params in self.pool.calls), 400)
        self.assertEqual([r["id"] for r in (await self.page(state="read", limit=2))["items"]],
                         [1001, 1000])

    async def test_nearly_full_page_limits_followup_batch_without_skipping_deliveries(self):
        for mid in range(1, 201):
            self.pool.add(mid, aid=2 if mid % 5 == 0 else 1)
        first = await self.page(scope="external")
        self.assertEqual([args[-1] for _, args in self.pool.calls], [31, 31])
        second = await self.page(scope="external", cursor=first["next_cursor"])
        expected = [mid for mid in range(200, 0, -1) if mid % 5]
        self.assertEqual([row["id"] for row in first["items"] + second["items"]], expected[:60])

    async def test_vault_window_does_not_drop_sparse_lookahead_or_split_a_message(self):
        # The first 400 archived messages contain exactly two matches sharing
        # the same timestamp and id at the lower boundary. The lookahead and
        # remaining deliveries are older. A short window must not truncate them.
        self.pool.db.execute("INSERT INTO aliases VALUES (4, 11, 'second', '', 1)")
        self.reads.add_vault_alias(4, "second", 11)
        for mid in range(1, 408):
            self.pool.add(mid, aid=2 if mid <= 8 else 1)
        self.pool.db.execute("INSERT INTO alias_messages VALUES (4, 8, '', ?)", (NOW,))
        for limit in (1, 2, 8, 100):
            first = await self.page(scope="vault", limit=limit)
            self.assertIn("WITH head AS", self.pool.calls[-1][0])
            self.assertEqual(first, await self.page(scope="vault", limit=limit, account_id=11))
            self.assertEqual(first, await self.page(scope="vault", limit=limit, cursor=first["first_cursor"]))
            rows = list(first["items"])
            while first["next_cursor"]:
                first = await self.page(scope="vault", limit=limit, cursor=first["next_cursor"])
                rows.extend(first["items"])
            self.assertEqual([(row["alias_id"], row["id"]) for row in rows],
                             [(4, 8)] + [(2, mid) for mid in range(8, 0, -1)])
        self.pool.db.execute("UPDATE aliases SET enabled=0 WHERE id IN (2,4)")
        self.assertEqual((await self.page(scope="vault"))["items"], [])

    async def test_vault_window_with_dense_recent_arrivals_and_current_read_flags(self):
        for mid in range(1, 501):
            self.pool.add(mid, archived=NOW + mid // 3, aid=2 if mid % 2 else 1)
        self.reads.mark_read(2, [499])
        self.reads.mark_read(1, [500])
        first = await self.page(scope="vault")
        self.assertEqual(len(self.pool.calls), 1)
        self.assertEqual(first, await self.page(scope="vault", account_id=11))
        self.assertEqual([row["id"] for row in first["items"]], list(range(499, 439, -2)))
        self.assertFalse(first["items"][0]["unread"])
        self.assertTrue(first["items"][1]["unread"])
        self.assertEqual([m["id"] for m in (await self.page(scope="vault", state="read"))["items"]], [499])
        self.assertEqual((await self.page(scope="vault", q="Message 11"))["items"][0]["id"], 119)
        self.assertFalse((await self.page(scope="vault", after=first["first_cursor"]))["items"])
        self.reads.add_vault_alias(2, "renamed", 11)
        with self.assertRaises(HTTPException) as error:
            await self.page(scope="vault")
        self.assertEqual(error.exception.status_code, 409)

    async def test_vault_recheck_and_fail_closed(self):
        self.pool.add(9, aid=2)
        self.reads.add_vault_alias(2, "different", 11)
        with self.assertRaises(HTTPException) as error:
            await self.page()
        self.assertEqual(error.exception.status_code, 409)
        self.reads.remove_vault_alias(2)
        self.assertEqual((await self.page(scope="vault"))["items"], [])
        self.assertFalse((await self.page())["items"][0]["is_vaulted"])
        with mock.patch.object(self.reads, "ainbox_flags", side_effect=RuntimeError):
            with self.assertRaises(RuntimeError):
                await self.page()

    async def test_literal_search_and_broken_sender_metadata(self):
        self.pool.add(1)
        self.pool.add(2, aid=2)
        self.pool.db.execute(
            "UPDATE archived_messages SET subject=?, from_json=? WHERE id=2",
            ("Hi 50%_off", '[{"name":"小白","email":"Lin@test.example"}]'),
        )
        self.pool.db.execute("UPDATE archived_messages SET subject='', from_json='{' WHERE id=1")
        for q in (" 50%_OFF ", "小白 <LIN", "PERSONAL", "%", "_"):
            self.assertEqual([r["id"] for r in (await self.page(q=q))["items"]], [2])
        for q in ("email", "name", "' OR 1=1 --"):
            self.assertEqual((await self.page(q=q))["items"], [])
        broken = (await self.page(q="无主题"))["items"][0]
        self.assertEqual((broken["id"], broken["from"]), (1, "-"))

    async def test_multiword_and_unicode_search_push_down_without_losing_json_escapes(self):
        for mid in range(1, 1001):
            self.pool.add(mid)
        self.pool.db.execute(
            "UPDATE archived_messages SET from_json=? WHERE id=1", (r'["\u5c0f\u767d"]',)
        )
        self.assertEqual([r["id"] for r in (await self.page(q="Message 99"))["items"]],
                         [*range(999, 989, -1), 99])
        self.assertEqual([r["id"] for r in (await self.page(q="小白"))["items"]], [1])
        self.assertEqual(len(self.pool.calls), 2)

    async def test_invalid_cursors_rejected_before_query(self):
        for cursor in ("", "bad", "n", "i!", "n" + mail_reader._encode_cursor(1, 2),
                       "n" + mail_reader._encode_cursor(1, 2, 0),
                       "i" + mail_reader._encode_cursor(1, 2**63, 3)):
            with self.assertRaises(HTTPException) as error:
                await self.page(cursor=cursor)
            self.assertEqual(error.exception.status_code, 400)
        self.assertFalse(self.pool.calls)

    async def test_concurrent_calls_share_only_queued_reads_and_cancel_safely(self):
        self.pool.add(1)
        pages = await asyncio.gather(*(self.page() for _ in range(32)))
        self.assertTrue(all(p == pages[0] for p in pages))
        self.assertEqual(len(self.pool.calls), 1)
        self.reads.mark_read(1, [1])
        self.assertFalse((await self.page())["items"][0]["unread"])
        self.assertEqual(len(self.pool.calls), 2)
        release, started, stopped = asyncio.Event(), asyncio.Event(), asyncio.Event()

        async def blocked(*args):
            started.set()
            try:
                await release.wait()
            finally:
                stopped.set()
            return set(), {}

        with mock.patch.object(self.reads, "ainbox_flags", side_effect=blocked):
            first, second = (asyncio.create_task(self.page()) for _ in range(2))
            await asyncio.wait_for(started.wait(), 2)
            first.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await first
            self.assertFalse(stopped.is_set())
            second.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await second
            await asyncio.wait_for(stopped.wait(), 2)
        self.assertEqual(len(self.pool.calls), 3)

    async def test_distinct_filters_leave_capacity_for_other_mail_routes(self):
        slots_full, release = asyncio.Event(), asyncio.Event()
        active = peak = count = 0

        async def blocked(*args):
            nonlocal active, peak, count
            count += 1
            active += 1
            peak = max(peak, active)
            if active == 4:
                slots_full.set()
            try:
                await release.wait()
                return {}
            finally:
                active -= 1

        with mock.patch.object(inbox, "_page", side_effect=blocked):
            tasks = [asyncio.create_task(self.page(q=str(i))) for i in range(24)]
            try:
                await asyncio.wait_for(slots_full.wait(), 2)
                self.assertEqual((peak, count), (4, 4))
            finally:
                release.set()
                await asyncio.gather(*tasks)
        self.assertEqual((peak, count), (4, 24))

    async def test_large_vault_not_truncated_to_pushdown_limit(self):
        for aid in range(4, 305):
            self.reads.add_vault_alias(aid, f"mail{aid}", 11)
        self.pool.db.execute("INSERT INTO aliases VALUES (304, 11, 'mail304', '', 1)")
        self.pool.add(1, aid=304)
        self.pool.add(2, aid=1)
        self.assertEqual([r["id"] for r in (await self.page(scope="vault"))["items"]], [1])
        self.assertEqual([r["id"] for r in (await self.page(scope="external"))["items"]], [2])

    async def test_history_join_window_requires_backlog_and_excludes_live_probes(self):
        self.pool.add(7)
        pin = (await self.page())["first_cursor"]
        self.app.proxy_http_client = object()
        gate = main._InboxAuthGate(main._INBOX_AUTH_CONCURRENCY)
        key = (asyncio.get_running_loop(), id(self.app.proxy_http_client))
        main._inbox_auth_slots[key] = gate
        self.addCleanup(main._inbox_auth_slots.pop, key, None)
        sleep = mock.AsyncMock()
        with mock.patch.object(inbox, "asyncio", SimpleNamespace(sleep=sleep)):
            await main.get_inbox(self.request, main._InboxQuery())
            gate.pending = 2 * main._INBOX_AUTH_CONCURRENCY - 1
            await main.get_inbox(self.request, main._InboxQuery())
            gate.pending += 1
            await main.get_inbox(self.request, main._InboxQuery(after=pin))
            await main.get_inbox(self.request, main._InboxQuery(q="inbox"))
            await self.page(busy=True)
            sleep.assert_not_awaited()
            await main.get_inbox(self.request, main._InboxQuery())
            sleep.assert_awaited_once_with(0.032)

    async def test_burst_coalesces_once_before_read_and_keeps_post_write_results_fresh(self):
        self.pool.add(10)
        await self.page()
        started = asyncio.Event()
        release = asyncio.Event()

        async def wait_for_followers(_seconds):
            self.assertFalse(self.app.inbox_slots.locked())
            started.set()
            await release.wait()

        sleep = mock.AsyncMock(side_effect=wait_for_followers)
        self.pool.calls.clear()
        with mock.patch.object(inbox, "asyncio", SimpleNamespace(sleep=sleep)):
            lead = asyncio.create_task(self.page(as_json=True, busy=True))
            await asyncio.wait_for(started.wait(), 1)
            followers = [asyncio.create_task(self.page(as_json=True, busy=True)) for _ in range(8)]
            await asyncio.sleep(0)
            self.assertFalse(self.pool.calls)
            self.reads.mark_read(1, [10])
            release.set()
            replies = await asyncio.gather(lead, *followers)
            sleep.assert_awaited_once_with(0.032)
            self.assertEqual(len(self.pool.calls), 1)
            self.assertTrue(all(reply is replies[0] for reply in replies))
            self.assertIn(b'"unread":false', replies[0])
            self.reads.unmark_read(1, 10)
            self.assertIn(b'"unread":true', await self.page(as_json=True))
            self.assertEqual(len(self.pool.calls), 2)
            sleep.assert_awaited_once()

    async def test_queued_http_requests_share_bytes_only_after_individual_auth(self):
        self.deliver_twice(17)
        path = main.API_PREFIX + "/inbox"
        client = httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url="https://test")
        self.addAsyncCleanup(client.aclose)
        rendered = []
        original = main.JSONResponse.render

        def render(response, data):
            if "items" in data:
                rendered.append(data)
            return original(response, data)

        async def verify(_, cookie):
            return cookie in {"sid=a", "sid=b"}

        async def load(session, scope):
            return await client.get(path, params={"scope": scope}, headers={"cookie": session})

        with (mock.patch.object(main.app.state, "pg_pool", self.pool, create=True),
              mock.patch.object(main.app.state, "reads", self.reads, create=True),
              mock.patch.object(main, "_verify_admin_session", side_effect=verify) as auth,
              mock.patch.object(main.JSONResponse, "render", render)):
            replies = await asyncio.gather(
                *(load("sid=a" if i % 2 else "sid=b", "external") for i in range(32)),
                load("sid=a", "vault"), load("sid=invalid", "external"),
            )
            self.assertEqual(auth.await_count, 34)
            self.assertEqual(len(rendered), 2)
            self.assertEqual(replies[-1].status_code, 401)
            self.assertEqual(replies[-2].json()["items"][0]["alias_id"], 2)
            for reply in replies[:-2]:
                self.assertEqual(reply.status_code, 200)
                self.assertEqual(reply.headers["content-type"], "application/json")
                self.assertEqual(reply.headers["cache-control"], "no-store")
                self.assertEqual([i["alias_id"] for i in reply.json()["items"]], [1])
                self.assertTrue(reply.json()["items"][0]["unread"])
                self.assertEqual(reply.content, replies[0].content)
            self.reads.mark_read(1, [17])
            fresh = await load("sid=a", "external")
            self.assertFalse(fresh.json()["items"][0]["unread"])
            self.assertEqual(len(rendered), 3)

    async def test_shared_json_failure_does_not_poison_next_request_or_plain_page(self):
        self.pool.add(1)
        with mock.patch.object(inbox.JSONResponse, "render", side_effect=ValueError("encoding")) as render:
            results = await asyncio.gather(
                self.page(as_json=True), self.page(as_json=True), self.page(), return_exceptions=True,
            )
            self.assertEqual(render.call_count, 1)
            self.assertTrue(all(isinstance(err, ValueError) for err in results[:2]))
            self.assertEqual(results[2]["items"][0]["id"], 1)
        self.pool.add(2)
        body = await self.page(as_json=True)
        self.assertIsInstance(body, bytes)
        self.assertEqual(body, main._no_store_json(await self.page()).body)

    async def test_inbox_query_contract_and_duplicate_scalar_parameters(self):
        path = main.API_PREFIX + "/inbox"
        endpoint = main.app.openapi()["paths"][path]["get"]
        fields = {p["name"] for p in endpoint["parameters"] if p["in"] == "query"}
        self.assertEqual(fields, {"limit", "cursor", "after", "account_id", "scope", "state", "q"})
        self.assertIn("422", endpoint["responses"])
        client = httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url="https://test",
                                   cookies={"sid": "synthetic"})
        self.addAsyncCleanup(client.aclose)
        self.deliver_twice(1)
        self.reads.mark_read(2, [1])
        with (mock.patch.object(main.app.state, "pg_pool", self.pool, create=True),
              mock.patch.object(main.app.state, "reads", self.reads, create=True),
              mock.patch.object(main, "_verify_admin_session", return_value=True) as verify):
            response = await client.get(path + "?state=unread&state=read&scope=external&scope=vault&limit=0&limit=1")
            self.assertEqual(response.status_code, 200)
            self.assertEqual([m["alias_id"] for m in response.json()["items"]], [2])
            self.pool.calls.clear()
            for name, value in (("limit", 101), ("account_id", 2**63), ("state", "unknown"),
                                ("scope", "alll"), ("cursor", "a" * 129), ("after", "x" * 129), ("q", "字" * 201)):
                invalid = await client.get(path, params={name: value})
                self.assertEqual(invalid.status_code, 422)
                self.assertEqual(invalid.json()["detail"][0]["loc"], ["query", name])
            self.assertEqual(verify.await_count, 8)
            self.assertFalse(self.pool.calls)

    async def test_routes_auth_no_store_validation_and_mark_unread_exact_delivery(self):
        self.deliver_twice(9)
        self.reads.mark_read(1, [9])
        self.reads.mark_read(2, [9])
        path = main.API_PREFIX + "/inbox"
        unread = main.API_PREFIX + "/messages/9/unread"
        client = httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url="https://test")
        self.addAsyncCleanup(client.aclose)
        with mock.patch.object(main.app.state, "pg_pool", self.pool, create=True), \
                mock.patch.object(main.app.state, "reads", self.reads, create=True), \
                mock.patch.object(main, "_verify_admin_session", return_value=True) as verify, \
                mock.patch.object(main, "_mail_stats") as stats:
            self.assertEqual((await client.get(path)).status_code, 401)
            self.assertEqual((await client.post(unread, params={"address": "external"})).status_code, 401)
            client.cookies.set("sid", "testing")
            for method, url in (("GET", path), ("POST", unread + "?address=external")):
                self.assertEqual((await client.request(
                    method, url, headers={"sec-fetch-site": "cross-site"})).status_code, 403)
            for key, value in [("limit", 101), ("limit", 0), ("scope", "unknown"),
                               ("state", "unknown"), ("q", "a" * 201), ("account_id", 0)]:
                self.assertEqual((await client.get(path, params={key: value})).status_code, 422)
            result = await client.get(path)
            self.assertEqual(result.status_code, 200)
            self.assertEqual(result.headers["cache-control"], "no-store")
            self.assertEqual(len(result.json()["items"]), 2)
            pinned = result.json()["first_cursor"]
            probe = await client.get(path, params={"after": pinned, "limit": 1})
            self.assertEqual(probe.json()["items"], [])
            self.assertEqual((await client.get(path, params={"after": "bad"})).status_code, 400)
            self.assertEqual((await client.post(unread, params={"address": "other"})).status_code, 404)
            stats.invalidate.assert_not_called()
            result = await client.post(unread, params={"address": " External "})
            self.assertEqual(result.status_code, 204)
            stats.invalidate.assert_called_once_with(1)
            result = await client.get(path, params={"state": "unread"})
            self.assertEqual([r["alias_id"] for r in result.json()["items"]], [1])
            self.pool.db.execute("UPDATE aliases SET enabled=0 WHERE id=2")
            self.assertEqual((await client.post(unread, params={"address": "personal"})).status_code, 404)
            verify.return_value = False
            self.assertEqual((await client.get(path)).status_code, 401)

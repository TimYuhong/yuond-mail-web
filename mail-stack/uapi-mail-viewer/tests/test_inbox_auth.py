"""Verify fresh authorization and bounded waiting with an isolated transport."""
import asyncio
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import httpx
from fastapi import HTTPException

from app import main


class InboxAuthTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.release = asyncio.Event()
        self.started = asyncio.Event()
        self.calls = []
        self.revoked = set()

        async def handle(request):
            cookie = request.headers["cookie"]
            self.calls.append(cookie)
            if cookie == "synthetic=busy":
                self.started.set()
                await self.release.wait()
            return httpx.Response(401 if cookie in self.revoked else 200)

        self.client = await self.enterAsyncContext(httpx.AsyncClient(
            transport=httpx.MockTransport(handle), trust_env=False,
        ))
        self.enterContext(patch.object(main, "UAPI_SESSION_URL", "http://127.0.0.1/auth/session"))
        self.enterContext(patch.object(main, "_INBOX_AUTH_CONCURRENCY", 1))
        self.enterContext(patch.object(main, "_auth_cache", {}))

    async def check(self, value, method="GET"):
        request = SimpleNamespace(
            method=method, headers={"cookie": "synthetic=" + value},
            app=SimpleNamespace(state=SimpleNamespace(proxy_http_client=self.client)),
        )
        await main.require_admin_write(request)

    async def occupy(self):
        task = asyncio.create_task(self.check("busy"))
        await asyncio.wait_for(self.started.wait(), 1)
        self.addAsyncCleanup(self.finish, task)

    async def finish(self, task):
        self.release.set()
        await task

    async def test_queued_request_rechecks_same_cookie_after_revocation(self):
        await self.check("user")
        await self.occupy()
        waiting = asyncio.create_task(self.check("user"))
        await asyncio.sleep(0)
        self.assertEqual(self.calls, ["synthetic=user", "synthetic=busy"])
        self.revoked.add("synthetic=user")
        self.release.set()
        with self.assertRaises(HTTPException) as error:
            await waiting
        self.assertEqual(error.exception.status_code, 401)
        self.assertEqual(self.calls.count("synthetic=user"), 2)

    async def test_cancellation_does_not_submit_or_block_writes(self):
        await self.occupy()
        gate = main._inbox_auth_slots[(asyncio.get_running_loop(), id(self.client))]
        self.assertEqual(gate.pending, 1)
        waiting = asyncio.create_task(self.check("cancelled"))
        await asyncio.sleep(0)
        self.assertEqual(gate.pending, 2)
        waiting.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await waiting
        self.assertEqual(gate.pending, 1)
        await asyncio.wait_for(self.check("writer", "POST"), 1)
        self.release.set()
        await self.check("next")
        self.assertEqual(self.calls, ["synthetic=busy", "synthetic=writer", "synthetic=next"])
        self.assertEqual(gate.pending, 0)

    async def test_deadline_includes_queue_and_fails_closed(self):
        await self.occupy()
        with patch.object(main, "_INBOX_AUTH_TIMEOUT_S", .015):
            with self.assertRaises(HTTPException) as error:
                await self.check("expired")
        self.assertEqual(error.exception.status_code, 502)
        self.assertEqual(self.calls, ["synthetic=busy"])

    async def test_timeout_while_checking_releases_slot(self):
        with patch.object(main, "_INBOX_AUTH_TIMEOUT_S", .015):
            with self.assertRaises(HTTPException) as error:
                await self.check("busy")
        self.assertEqual(error.exception.status_code, 502)
        await self.check("next")
        self.assertEqual(self.calls, ["synthetic=busy", "synthetic=next"])

    async def test_gates_do_not_cross_client_or_event_loop_boundaries(self):
        client = object()
        hold = asyncio.Event()
        entered = asyncio.Event()

        async def verify(_client, cookie):
            if cookie == "hold":
                entered.set()
                await hold.wait()
            return True

        async def independent():
            self.assertTrue(await main._verify_inbox_session(client, "second loop"))

        with patch.object(main, "_verify_admin_session", verify):
            task = asyncio.create_task(main._verify_inbox_session(client, "hold"))
            try:
                await asyncio.wait_for(entered.wait(), 1)
                self.assertTrue(await asyncio.wait_for(
                    main._verify_inbox_session(object(), "second client"), 1,
                ))
                await asyncio.wait_for(asyncio.to_thread(asyncio.run, independent()), 1)
            finally:
                hold.set()
                await task

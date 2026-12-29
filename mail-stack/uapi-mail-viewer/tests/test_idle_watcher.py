import asyncio
import os
import sys
import time
import unittest
from pathlib import Path
from unittest import mock

import httpx

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app import crypto as crypto_mod  # noqa: E402
from app.idle_watcher import EventHub, EventHubFull, MaddyIdleWatcher  # noqa: E402


def _encrypt_password(key: bytes, password: str, aad: bytes | None = None) -> str:
    import base64

    nonce = bytes(range(12))
    ct = crypto_mod.AESGCM(key).encrypt(nonce, password.encode("utf-8"), aad or crypto_mod.AAD)
    return "v1." + base64.urlsafe_b64encode(nonce + ct).decode("ascii").rstrip("=")


class FakeCursor:
    def __init__(self, pool):
        self._pool = pool
        self._rows = []

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    async def execute(self, *args, **kwargs):
        self._rows = list(self._pool.rows)
        return None

    async def fetchall(self):
        return self._rows


class FakeConn:
    def __init__(self, pool):
        self._pool = pool

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    def cursor(self):
        return FakeCursor(self._pool)


class FakePool:
    def __init__(self, rows):
        self.rows = rows

    def set_rows(self, rows):
        self.rows = rows

    def connection(self):
        return FakeConn(self)


class FakeResponse:
    def __init__(self, status=200, data=None, cookies=None):
        self.status_code = status
        self._data = data or {}
        self.headers = httpx.Headers([("set-cookie", c) for c in (cookies or [])])

    def json(self):
        return self._data

    def raise_for_status(self):
        if self.status_code >= 400:
            raise RuntimeError(f"HTTP {self.status_code}")


class FakeHTTP:
    def __init__(self, sync_handler):
        self.sync_handler = sync_handler
        self.login_count = 0
        self.csrf_count = 0
        self.sync_requests = []
        self.sync_headers = []

    async def get(self, url, headers=None, **kwargs):
        self.csrf_count += 1
        return FakeResponse(200, {"data": {"csrf_token": "csrf"}}, ["csrf_cookie=1"])

    async def post(self, url, json=None, headers=None, **kwargs):
        if url.endswith("/auth/login"):
            self.login_count += 1
            return FakeResponse(200, {"data": {"csrf_token": "sess"}}, ["sid=new"])
        if "/accounts/" in url and url.endswith("/sync"):
            aid = int(url.split("/accounts/")[1].split("/")[0])
            cookie = (headers or {}).get("Cookie", "")
            self.sync_requests.append((aid, cookie))
            self.sync_headers.append(dict(headers or {}))
            return await self.sync_handler(aid, cookie)
        raise AssertionError(f"unexpected POST {url}")


class FakeReader:
    def __init__(self):
        self._queue = asyncio.Queue()

    def feed(self, data: bytes):
        self._queue.put_nowait(data)

    async def readline(self):
        return await self._queue.get()


class FakeWriter:
    def __init__(self, reader, on_command):
        self.reader = reader
        self._on_command = on_command
        self.closed = False

    def write(self, data: bytes):
        for line in data.decode("utf-8", errors="replace").splitlines():
            if line.strip():
                self._on_command(line)

    async def drain(self):
        return None

    def close(self):
        self.closed = True

    async def wait_closed(self):
        return None


class FakeIMAPServer:
    """Minimal in-memory IMAP server for one or more IDLE connections."""

    def __init__(self, drop_first_on_idle: bool = False):
        self.drop_first_on_idle = drop_first_on_idle
        self.connection_count = 0
        self.state_by_user = {}
        self.writers = []
        self.open_calls = []
        self.expected_passwords = {}
        self.pre_plus_batches: dict[str, list[list[bytes]]] = {}
        self.done_batches: dict[str, list[list[bytes]]] = {}
        self.commands: list[str] = []
        self.fetch_commands: list[str] = []
        self.status_commands: list[str] = []
        self.initial_exists = 0
        self.initial_uidvalidity = 42
        self.initial_uidnext: int | None = None

    async def open_connection(self, *, host, port, ssl=None, server_hostname=None):
        self.connection_count += 1
        self.open_calls.append((host, port, server_hostname))
        reader = FakeReader()
        reader.feed(b"* OK ready\r\n")
        state = {
            "user": None,
            "idle_tag": None,
            "next_exists": 0,
            "drop_on_idle": self.drop_first_on_idle and self.connection_count == 1,
            "reader": reader,
        }
        writer = FakeWriter(reader, lambda line: self._on_command(line, state))
        self.writers.append(writer)
        return reader, writer

    def _on_command(self, line, state):
        parts = line.split()
        self.commands.append(line)
        reader = state["reader"]
        if len(parts) == 1 and parts[0].upper() == "DONE":
            batches = self.done_batches.get((state.get("user") or "").lower())
            if batches:
                for raw_line in batches.pop(0):
                    reader.feed(raw_line)
            reader.feed(f"{state['idle_tag']} OK done\r\n".encode())
            return
        if len(parts) < 2:
            return
        tag, cmd = parts[0], parts[1].upper()
        if cmd == "LOGIN":
            quoted = line.split('"')
            user = quoted[1] if len(quoted) > 1 else parts[2]
            password = quoted[3] if len(quoted) > 3 else ""
            state["user"] = user.lower()
            self.state_by_user[state["user"]] = state
            expected = self.expected_passwords.get(state["user"])
            if expected is not None and expected != password:
                reader.feed(f"{tag} NO [AUTHENTICATIONFAILED] Invalid credentials\r\n".encode())
            else:
                reader.feed(f"{tag} OK logged in\r\n".encode())
        elif cmd == "SELECT":
            state["next_exists"] = self.initial_exists
            state["next_uid"] = (
                self.initial_uidnext
                if self.initial_uidnext is not None
                else self.initial_exists + 1
            )
            state["uidvalidity"] = self.initial_uidvalidity
            reader.feed(f"* {self.initial_exists} EXISTS\r\n".encode())
            reader.feed(
                f"* OK [UIDVALIDITY {state['uidvalidity']}] valid\r\n".encode()
            )
            reader.feed(f"* OK [UIDNEXT {state['next_uid']}] next\r\n".encode())
            reader.feed(f"{tag} OK done\r\n".encode())
        elif cmd == "IDLE":
            state["idle_tag"] = tag
            batches = self.pre_plus_batches.get((state.get("user") or "").lower())
            if batches:
                for raw_line in batches.pop(0):
                    reader.feed(raw_line)
            reader.feed(b"+ idling\r\n")
            if state["drop_on_idle"]:
                state["drop_on_idle"] = False
                reader.feed(b"")
        elif cmd == "STATUS":
            self.status_commands.append(line)
            reader.feed(
                (
                    f"* STATUS INBOX (UIDNEXT {state['next_uid']} "
                    f"UIDVALIDITY {state['uidvalidity']} "
                    f"MESSAGES {state['next_exists']})\r\n"
                ).encode()
            )
            reader.feed(f"{tag} OK done\r\n".encode())
        elif cmd == "FETCH":
            self.fetch_commands.append(line)
            addr = self.fetch_addr_for(state["user"])
            body = f"To: {addr}\r\n\r\n".encode()
            reader.feed(
                b"* 1 FETCH (BODY[HEADER.FIELDS (TO CC DELIVERED-TO)] "
                + str(len(body)).encode()
                + b"\r\n"
                + body
                + b")\r\n"
            )
            reader.feed(f"{tag} OK done\r\n".encode())

    def fetch_addr_for(self, user):
        return self.addr_by_user.get(user, f"alias@{user.split('@', 1)[1]}" if "@" in user else "")

    addr_by_user: dict = {}

    def push_exists(self, user: str):
        state = self.state_by_user[user.lower()]
        state["next_exists"] += 1
        if "next_uid" in state:
            state["next_uid"] += 1
        state["reader"].feed(f"* {state['next_exists']} EXISTS\r\n".encode())

    def deliver_silently(self, user: str, count: int = 1):
        state = self.state_by_user[user.lower()]
        state["next_exists"] += count
        if "next_uid" in state:
            state["next_uid"] += count
        else:
            state["next_uid"] = state["next_exists"] + 1


def make_watcher(rows, http, *, debounce_ms=150, concurrency=8, discover_interval_s=60.0,
                 master_key=None, imap_password="secret", publish_new_mail=True):
    hub = EventHub()
    watcher = MaddyIdleWatcher(
        imap_host="127.0.0.1",
        imap_port=993,
        imap_sni="mail.example.org",
        imap_user="inbox@yuond.test",
        imap_password=imap_password,
        master_key=master_key,
        uapi_base_url="http://uapi",
        uapi_public_host="console.example.org",
        uapi_admin_user="admin",
        uapi_admin_password="pw",
        pg_pool=FakePool(rows),
        http_client=http,
        event_hub=hub,
        debounce_ms=debounce_ms,
        sync_concurrency=concurrency,
        discover_interval_s=discover_interval_s,
        publish_new_mail=publish_new_mail,
    )
    return watcher, hub


async def wait_until(pred, timeout=3.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if pred():
            return
        await asyncio.sleep(0.01)
    raise AssertionError("condition not met before timeout")


async def wait_idle(watcher, timeout=3.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        task = watcher._worker_task
        if task is None:
            return
        await asyncio.wait_for(task, timeout=max(0.1, deadline - time.monotonic()))
        if watcher._worker_task is None:
            return
    raise AssertionError("watcher worker did not become idle")


class IdleWatcherTests(unittest.IsolatedAsyncioTestCase):
    async def test_dynamic_multi_mailbox_discovery_add_update_remove(self):
        async def handler(aid, cookie):
            return FakeResponse(200)

        http = FakeHTTP(handler)
        server = FakeIMAPServer()
        pool_rows = [{"id": 1, "email": "a@d1.com", "imap_username": "inbox@d1.com"}]
        hub = EventHub()
        watcher = MaddyIdleWatcher(
            imap_host="127.0.0.1",
            imap_port=993,
            imap_sni="mail.example.org",
            imap_user="inbox@yuond.test",
            imap_password="secret",
            uapi_base_url="http://uapi",
            uapi_public_host="console.example.org",
            uapi_admin_user="admin",
            uapi_admin_password="pw",
            pg_pool=FakePool(pool_rows),
            http_client=http,
            event_hub=hub,
            debounce_ms=10,
            discover_interval_s=0.05,
        )
        with mock.patch("app.idle_watcher.asyncio.open_connection", server.open_connection):
            watcher.start()
            try:
                await wait_until(lambda: watcher._mailboxes.get("inbox@d1.com", {}).get("connected"))
                task1 = watcher._mailboxes["inbox@d1.com"]["task"]
                self.assertIsNotNone(task1)

                # Add a second mailbox and a second account on the existing one.
                watcher.pg_pool.set_rows([
                    {"id": 2, "email": "b@d1.com", "imap_username": "inbox@d1.com"},
                    {"id": 3, "email": "c@d2.com", "imap_username": "inbox@d2.com"},
                ])
                await wait_until(
                    lambda: "inbox@d2.com" in watcher._mailboxes
                    and watcher._mailboxes["inbox@d2.com"]["connected"]
                )
                self.assertEqual(watcher._mailboxes["inbox@d1.com"]["account_ids"], [2])
                self.assertIs(watcher._mailboxes["inbox@d1.com"]["task"], task1)
                task2 = watcher._mailboxes["inbox@d2.com"]["task"]
                self.assertIsNotNone(task2)

                st = watcher.status_dict()
                self.assertEqual(st["total_mailboxes"], 2)
                self.assertEqual(st["connected_mailboxes"], 2)
                self.assertTrue(st["connected"])
                self.assertEqual(st["mailboxes"]["inbox@d1.com"]["account_ids"], [2])
                self.assertTrue(st["mailboxes"]["inbox@d2.com"]["connected"])

                # Disable/delete the first mailbox (excluded from discovery query).
                watcher.pg_pool.set_rows([
                    {"id": 3, "email": "c@d2.com", "imap_username": "inbox@d2.com"},
                ])
                await wait_until(lambda: "inbox@d1.com" not in watcher._mailboxes)
                self.assertTrue(task1.done())
                self.assertTrue(task1.cancelled())
                self.assertFalse(task2.done())
                self.assertEqual(watcher.status_dict()["total_mailboxes"], 1)
            finally:
                await watcher.stop()
        self.assertTrue(task2.done())
        self.assertTrue(task2.cancelled())
        self.assertEqual(watcher._mailboxes, {})
        self.assertIsNone(watcher._task)

    async def test_mailbox_push_only_triggers_its_own_accounts(self):
        async def handler(aid, cookie):
            return FakeResponse(200)

        http = FakeHTTP(handler)
        server = FakeIMAPServer()
        server.addr_by_user = {"inbox@d1.com": "alias@d1.com"}
        rows = [
            {"id": 1, "email": "a@d1.com", "imap_username": "inbox@d1.com"},
            {"id": 2, "email": "b@d2.com", "imap_username": "inbox@d2.com"},
        ]
        watcher, hub = make_watcher(rows, http, debounce_ms=10)
        q = hub.subscribe()
        with mock.patch("app.idle_watcher.asyncio.open_connection", server.open_connection):
            try:
                await watcher._discover_once()
                await wait_until(lambda: watcher.status_dict()["connected_mailboxes"] == 2)
                await wait_idle(watcher)  # drain initial catch-up syncs
                http.sync_requests.clear()
                while not q.empty():
                    q.get_nowait()

                server.push_exists("inbox@d1.com")
                await wait_until(lambda: len(http.sync_requests) >= 1)
                await wait_idle(watcher)

                self.assertEqual([aid for aid, _ in http.sync_requests], [1])
                ev = q.get_nowait()
                self.assertEqual(ev["type"], "new_mail")
                self.assertEqual(ev["synced_accounts"], [1])
                self.assertEqual(ev["addresses"], ["alias@d1.com"])
            finally:
                await watcher.stop()

    async def test_catchup_sync_on_initial_connect_and_reconnect(self):
        async def handler(aid, cookie):
            return FakeResponse(200)

        http = FakeHTTP(handler)
        server = FakeIMAPServer(drop_first_on_idle=True)
        rows = [{"id": 1, "email": "a@yuond.test", "imap_username": "inbox@yuond.test"}]
        watcher, _ = make_watcher(rows, http, debounce_ms=10)
        with mock.patch("app.idle_watcher.asyncio.open_connection", server.open_connection):
            try:
                await watcher._discover_once()
                # First connection: catch-up sync fires immediately after SELECT.
                await wait_until(lambda: len(http.sync_requests) >= 1, timeout=2.0)
                # Server drops the first IDLE; reconnect must catch up again.
                await wait_until(lambda: len(http.sync_requests) >= 2, timeout=4.0)
                self.assertEqual(server.connection_count, 2)
                self.assertEqual({aid for aid, _ in http.sync_requests}, {1})
            finally:
                await watcher.stop()

    async def test_burst_same_mailbox_coalesces_to_one_sync(self):
        async def handler(aid, cookie):
            return FakeResponse(200)

        http = FakeHTTP(handler)
        watcher, _ = make_watcher(
            [{"id": 1, "email": "u1@d1.com", "imap_username": "inbox@d1.com"}],
            http,
            concurrency=8,
        )

        for i in range(50):
            watcher._enqueue_accounts([1], [f"u{i}@d1.com"])

        await wait_idle(watcher)

        self.assertEqual(http.sync_requests, [(1, http.sync_requests[0][1])])
        st = watcher.status_dict()
        self.assertEqual(st["coalesced_events"], 50)
        self.assertEqual(st["sync_batches"], 1)
        self.assertEqual(st["sync_calls"], 1)
        self.assertEqual(st["push_count"], 1)
        self.assertFalse(st["connected"])

    async def test_multiple_mailboxes_sync_in_parallel(self):
        active = 0
        peak = 0

        async def handler(aid, cookie):
            nonlocal active, peak
            active += 1
            peak = max(peak, active)
            try:
                await asyncio.sleep(0.25)
                return FakeResponse(200)
            finally:
                active -= 1

        http = FakeHTTP(handler)
        accounts = [
            {"id": i, "email": f"u@d{i}.com", "imap_username": f"inbox@d{i}.com"}
            for i in range(1, 6)
        ]
        watcher, _ = make_watcher(accounts, http, debounce_ms=20)

        t0 = time.monotonic()
        for i in range(1, 6):
            watcher._enqueue_accounts([i], [f"u@d{i}.com"])
        await wait_idle(watcher)
        elapsed = time.monotonic() - t0

        self.assertEqual(sorted(aid for aid, _ in http.sync_requests), [1, 2, 3, 4, 5])
        self.assertGreaterEqual(peak, 2)
        self.assertLess(elapsed, 0.8)  # serial would take >= 1.25s

    async def test_new_mail_during_batch_triggers_followup_batch(self):
        started = asyncio.Event()
        release = asyncio.Event()
        first = True

        async def handler(aid, cookie):
            nonlocal first
            if first and aid == 1:
                first = False
                started.set()
                await release.wait()
            return FakeResponse(200)

        http = FakeHTTP(handler)
        watcher, _ = make_watcher(
            [
                {"id": 1, "email": "a@d1.com", "imap_username": "inbox@d1.com"},
                {"id": 2, "email": "b@d2.com", "imap_username": "inbox@d2.com"},
            ],
            http,
            debounce_ms=20,
        )

        watcher._enqueue_accounts([1], ["a@d1.com"])
        await asyncio.wait_for(started.wait(), timeout=1.0)
        watcher._enqueue_accounts([2], ["b@d2.com"])
        release.set()
        await wait_idle(watcher)

        st = watcher.status_dict()
        self.assertEqual(st["sync_batches"], 2)
        self.assertIn(2, [aid for aid, _ in http.sync_requests])
        self.assertGreaterEqual(st["push_count"], 2)

    async def test_single_flight_auth_refresh_on_concurrent_401(self):
        async def handler(aid, cookie):
            if "sid=new" not in cookie:
                return FakeResponse(401)
            return FakeResponse(200)

        http = FakeHTTP(handler)
        watcher, _ = make_watcher(
            [{"id": 1, "email": "a@d1.com", "imap_username": "inbox@d1.com"}],
            http,
        )
        watcher._session_cookie = "sid=old"
        watcher._session_csrf = "csrf-old"
        watcher._session_generation = 1

        results = await asyncio.gather(*(watcher._sync_account(aid) for aid in range(1, 7)))

        self.assertTrue(all(results))
        self.assertEqual(http.login_count, 1)
        self.assertEqual(http.csrf_count, 1)

    async def test_single_account_failure_does_not_break_others(self):
        async def handler(aid, cookie):
            if aid == 1:
                raise RuntimeError("boom")
            return FakeResponse(200)

        http = FakeHTTP(handler)
        watcher, hub = make_watcher(
            [
                {"id": 1, "email": "a@d1.com", "imap_username": "inbox@d1.com"},
                {"id": 2, "email": "b@d2.com", "imap_username": "inbox@d2.com"},
            ],
            http,
            debounce_ms=20,
        )
        q = hub.subscribe()

        watcher._enqueue_accounts([1, 2], ["a@d1.com", "b@d2.com"])
        await wait_idle(watcher)

        ev = q.get_nowait()
        self.assertEqual(ev["type"], "new_mail")
        self.assertEqual(ev["synced_accounts"], [2])
        self.assertIn("boom", watcher.last_error)

        # Watcher still works after a failed account.
        watcher._enqueue_accounts([2], ["c@d2.com"])
        await wait_idle(watcher)
        ev2 = q.get_nowait()
        self.assertEqual(ev2["synced_accounts"], [2])
        # Per-account independent syncs: account 1 and account 2 in the first
        # wave plus the follow-up account 2 sync.
        self.assertEqual(watcher.status_dict()["sync_batches"], 3)
        self.assertGreaterEqual(watcher.status_dict()["sync_failures"], 1)
        self.assertEqual(watcher.status_dict()["retrying_accounts"], 1)

    async def test_stop_cleans_up_all_mailbox_tasks_and_worker(self):
        started = asyncio.Event()
        release = asyncio.Event()
        slow = False

        async def handler(aid, cookie):
            if slow:
                started.set()
                await release.wait()
            return FakeResponse(200)

        http = FakeHTTP(handler)
        server = FakeIMAPServer()
        rows = [
            {"id": 1, "email": "a@d1.com", "imap_username": "inbox@d1.com"},
            {"id": 2, "email": "b@d2.com", "imap_username": "inbox@d2.com"},
        ]
        watcher, _ = make_watcher(rows, http, debounce_ms=10)
        with mock.patch("app.idle_watcher.asyncio.open_connection", server.open_connection):
            await watcher._discover_once()
            await wait_until(lambda: watcher.status_dict()["connected_mailboxes"] == 2)
            await wait_idle(watcher)
            mailbox_tasks = [st["task"] for st in watcher._mailboxes.values()]

            slow = True
            watcher._enqueue_accounts([1], ["a@d1.com"])
            await asyncio.wait_for(started.wait(), timeout=1.0)
            worker = watcher._worker_task
            self.assertIsNotNone(worker)

            await watcher.stop()

        self.assertTrue(worker.done())
        self.assertTrue(worker.cancelled())
        for task in mailbox_tasks:
            self.assertTrue(task.done())
            self.assertTrue(task.cancelled())
        self.assertIsNone(watcher._task)
        self.assertIsNone(watcher._worker_task)
        self.assertEqual(watcher._mailboxes, {})
        self.assertEqual(watcher._pending_account_ids, set())
        self.assertEqual(watcher._pending_addresses, set())

    async def test_stop_prevents_new_worker_task(self):
        async def handler(aid, cookie):
            return FakeResponse(200)

        http = FakeHTTP(handler)
        watcher, _ = make_watcher(
            [{"id": 1, "email": "a@d1.com", "imap_username": "inbox@d1.com"}],
            http,
            debounce_ms=20,
        )
        await watcher.stop()
        watcher._enqueue_accounts([1], ["a@d1.com"])

        self.assertIsNone(watcher._worker_task)
        self.assertEqual(watcher.coalesced_events, 0)
        self.assertEqual(watcher._pending_account_ids, set())


    @unittest.skipIf(crypto_mod.AESGCM is None, "cryptography not installed")
    async def test_discovers_local_and_external_and_routes_connections(self):
        async def handler(aid, cookie):
            return FakeResponse(200)

        key = bytes(range(32))
        ct = _encrypt_password(key, "app-pass")
        http = FakeHTTP(handler)
        server = FakeIMAPServer()
        server.expected_passwords = {
            "inbox@yuond.test": "secret",
            "me@icloud.com": "app-pass",
        }
        server.addr_by_user = {"me@icloud.com": "alias@icloud.com"}
        rows = [
            {
                "id": 1,
                "email": "a@yuond.test",
                "imap_host": "mail.example.org",
                "imap_port": 993,
                "imap_username": "inbox@yuond.test",
                "password_ciphertext": None,
            },
            {
                "id": 2,
                "email": "me@icloud.com",
                "imap_host": "imap.mail.me.com",
                "imap_port": 993,
                "imap_username": "me@icloud.com",
                "password_ciphertext": ct,
            },
        ]
        watcher, hub = make_watcher(rows, http, debounce_ms=10, master_key=key)
        q = hub.subscribe()
        with mock.patch("app.idle_watcher.asyncio.open_connection", server.open_connection):
            try:
                await watcher._discover_once()
                await wait_until(lambda: watcher.status_dict()["connected_mailboxes"] == 2)
                st = watcher.status_dict()
                self.assertTrue(st["connected"])
                self.assertEqual(st["total_mailboxes"], 2)
                self.assertIn("inbox@yuond.test", st["mailboxes"])
                ext_key = "me@icloud.com@imap.mail.me.com"
                self.assertIn(ext_key, st["mailboxes"])
                self.assertEqual(st["mailboxes"][ext_key]["host"], "imap.mail.me.com")
                self.assertEqual(st["mailboxes"][ext_key]["port"], 993)
                self.assertEqual(st["mailboxes"][ext_key]["account_ids"], [2])
                self.assertTrue(st["mailboxes"][ext_key]["connected"])

                self.assertIn(("127.0.0.1", 993, "mail.example.org"), server.open_calls)
                self.assertIn(("imap.mail.me.com", 993, "imap.mail.me.com"), server.open_calls)

                await wait_idle(watcher)
                http.sync_requests.clear()
                while not q.empty():
                    q.get_nowait()
                server.push_exists("me@icloud.com")
                await wait_until(lambda: len(http.sync_requests) >= 1)
                await wait_idle(watcher)
                self.assertEqual([aid for aid, _ in http.sync_requests], [2])
                ev = q.get_nowait()
                self.assertEqual(ev["synced_accounts"], [2])
                self.assertEqual(ev["addresses"], ["alias@icloud.com"])
            finally:
                await watcher.stop()

    @unittest.skipIf(crypto_mod.AESGCM is None, "cryptography not installed")
    async def test_external_password_change_restarts_mailbox_watcher(self):
        async def handler(aid, cookie):
            return FakeResponse(200)

        key = bytes(range(32))
        old_ct = _encrypt_password(key, "old-pass")
        new_ct = _encrypt_password(key, "new-pass")
        http = FakeHTTP(handler)
        server = FakeIMAPServer()
        server.expected_passwords = {"me@icloud.com": "new-pass"}
        row = {
            "id": 2,
            "email": "me@icloud.com",
            "imap_host": "imap.mail.me.com",
            "imap_port": 993,
            "imap_username": "me@icloud.com",
            "password_ciphertext": old_ct,
        }
        watcher, _ = make_watcher(
            [row], http, debounce_ms=10, discover_interval_s=0.05, master_key=key
        )
        ext_key = "me@icloud.com@imap.mail.me.com"
        with mock.patch("app.idle_watcher.asyncio.open_connection", server.open_connection):
            watcher.start()
            try:
                await wait_until(lambda: watcher._mailboxes.get(ext_key, {}).get("last_error"))
                task1 = watcher._mailboxes[ext_key]["task"]
                self.assertFalse(watcher._mailboxes[ext_key]["connected"])
                self.assertEqual(server.connection_count, 1)

                watcher.pg_pool.set_rows([{**row, "password_ciphertext": new_ct}])
                await wait_until(lambda: watcher._mailboxes.get(ext_key, {}).get("connected"))
                await wait_until(lambda: watcher._mailboxes[ext_key]["task"] is not task1)
                self.assertTrue(task1.done())
                self.assertTrue(task1.cancelled())
                self.assertEqual(watcher._mailboxes[ext_key]["last_error"], "")
                self.assertEqual(server.connection_count, 2)
            finally:
                await watcher.stop()

    @unittest.skipIf(crypto_mod.AESGCM is None, "cryptography not installed")
    async def test_external_auth_failure_keeps_local_healthy_and_pushing(self):
        async def handler(aid, cookie):
            return FakeResponse(200)

        key = bytes(range(32))
        ct = _encrypt_password(key, "expired-pass")
        http = FakeHTTP(handler)
        server = FakeIMAPServer()
        server.expected_passwords = {
            "inbox@yuond.test": "secret",
            "me@icloud.com": "current-pass",
        }
        server.addr_by_user = {"inbox@yuond.test": "alias@yuond.test"}
        rows = [
            {
                "id": 1,
                "email": "a@yuond.test",
                "imap_host": "mail.example.org",
                "imap_port": 993,
                "imap_username": "inbox@yuond.test",
                "password_ciphertext": None,
            },
            {
                "id": 2,
                "email": "me@icloud.com",
                "imap_host": "imap.mail.me.com",
                "imap_port": 993,
                "imap_username": "me@icloud.com",
                "password_ciphertext": ct,
            },
        ]
        watcher, hub = make_watcher(rows, http, debounce_ms=10, master_key=key)
        q = hub.subscribe()
        ext_key = "me@icloud.com@imap.mail.me.com"
        with mock.patch("app.idle_watcher.asyncio.open_connection", server.open_connection):
            try:
                await watcher._discover_once()
                await wait_until(lambda: watcher.status_dict()["mailboxes"]["inbox@yuond.test"]["connected"])
                await wait_until(lambda: watcher._mailboxes[ext_key]["last_error"] != "")

                # External auth failures back off for 60s instead of hammering Apple.
                await asyncio.sleep(0.2)
                external_connects = [
                    c for c in server.open_calls if c[0] == "imap.mail.me.com"
                ]
                self.assertEqual(len(external_connects), 1)

                st = watcher.status_dict()
                self.assertTrue(st["connected"])
                self.assertEqual(st["connected_mailboxes"], 1)
                self.assertEqual(st["total_mailboxes"], 2)
                self.assertFalse(st["mailboxes"][ext_key]["connected"])
                self.assertIn("NO", st["mailboxes"][ext_key]["last_error"])

                await wait_idle(watcher)
                http.sync_requests.clear()
                while not q.empty():
                    q.get_nowait()
                server.push_exists("inbox@yuond.test")
                await wait_until(lambda: len(http.sync_requests) >= 1)
                await wait_idle(watcher)
                self.assertEqual([aid for aid, _ in http.sync_requests], [1])
            finally:
                await watcher.stop()

    @unittest.skipIf(crypto_mod.AESGCM is None, "cryptography not installed")
    async def test_external_without_master_key_is_skipped_without_crash(self):
        async def handler(aid, cookie):
            return FakeResponse(200)

        key = bytes(range(32))
        ct = _encrypt_password(key, "app-pass")
        http = FakeHTTP(handler)
        server = FakeIMAPServer()
        rows = [
            {
                "id": 1,
                "email": "a@yuond.test",
                "imap_host": "mail.example.org",
                "imap_port": 993,
                "imap_username": "inbox@yuond.test",
                "password_ciphertext": None,
            },
            {
                "id": 2,
                "email": "me@icloud.com",
                "imap_host": "imap.mail.me.com",
                "imap_port": 993,
                "imap_username": "me@icloud.com",
                "password_ciphertext": ct,
            },
        ]
        watcher, _ = make_watcher(rows, http, debounce_ms=10)
        ext_key = "me@icloud.com@imap.mail.me.com"
        with mock.patch("app.idle_watcher.asyncio.open_connection", server.open_connection):
            try:
                await watcher._discover_once()
                await wait_until(lambda: watcher.status_dict()["mailboxes"]["inbox@yuond.test"]["connected"])
                await wait_until(lambda: watcher._mailboxes[ext_key]["last_error"] != "")
                self.assertTrue(watcher.status_dict()["connected"])
                self.assertFalse(watcher._mailboxes[ext_key]["connected"])
                self.assertEqual(
                    [c for c in server.open_calls if c[0] == "imap.mail.me.com"], []
                )
            finally:
                await watcher.stop()


class EventHubRemediationTests(unittest.IsolatedAsyncioTestCase):
    async def test_targeted_alias_delivery_no_cross_alias_storm(self):
        hub = EventHub(max_clients=10, max_per_alias=3)
        qa = hub.subscribe("a@example.com", 1)
        qb = hub.subscribe("b@example.com", 1)
        qadmin = hub.subscribe()

        hub.publish({
            "type": "new_mail", "addresses": ["a@example.com"],
            "synced_accounts": [1], "exact": True, "ts": 1,
        })
        self.assertFalse(qa.empty())
        self.assertTrue(qb.empty())
        self.assertFalse(qadmin.empty())
        qa.get_nowait(); qadmin.get_nowait()

        # exact=True with empty addresses must not fan out to the account's aliases.
        hub.publish({
            "type": "new_mail", "addresses": [],
            "synced_accounts": [1], "exact": True, "ts": 2,
        })
        self.assertTrue(qa.empty())
        self.assertTrue(qb.empty())
        self.assertFalse(qadmin.empty())
        qadmin.get_nowait()

        # Non-exact with explicit addresses still only targets those addresses.
        hub.publish({
            "type": "new_mail", "addresses": ["b@example.com"],
            "synced_accounts": [1], "exact": False, "ts": 3,
        })
        self.assertTrue(qa.empty())
        self.assertFalse(qb.empty())
        qb.get_nowait()

        # Legacy empty-address fallback uses account_id.
        hub.publish({
            "type": "new_mail", "addresses": [],
            "synced_accounts": [1], "exact": False, "ts": 4,
        })
        self.assertFalse(qa.empty())
        self.assertFalse(qb.empty())
        qa.get_nowait(); qb.get_nowait()

    async def test_subscriber_caps_stats_and_dropped_events(self):
        hub = EventHub(max_clients=10, max_per_alias=2)
        q1 = hub.subscribe("a@example.com", 1)
        hub.subscribe("a@example.com", 1)
        with self.assertRaises(EventHubFull):
            hub.subscribe("a@example.com", 1)
        stats = hub.stats()
        self.assertEqual(stats["sse_clients"], 2)
        self.assertEqual(stats["dropped_events"], 0)
        hub.unsubscribe(q1)
        self.assertEqual(hub.stats()["sse_clients"], 1)

        hub2 = EventHub(max_clients=2, max_per_alias=5)
        hub2.subscribe("a@example.com", 1)
        hub2.subscribe("b@example.com", 2)
        with self.assertRaises(EventHubFull):
            hub2.subscribe("c@example.com", 3)

        hub3 = EventHub(max_clients=5, max_per_alias=5)
        q = hub3.subscribe("a@example.com", 1)
        for i in range(40):
            hub3.publish({
                "type": "new_mail", "addresses": ["a@example.com"],
                "synced_accounts": [1], "exact": True, "ts": i,
            })
        self.assertEqual(q.qsize(), 32)
        self.assertGreaterEqual(hub3.stats()["dropped_events"], 1)


class IdleWatcherRemediationTests(unittest.IsolatedAsyncioTestCase):
    async def test_fast_account_event_not_blocked_by_slow_account(self):
        slow_started = asyncio.Event()
        slow_release = asyncio.Event()

        async def handler(aid, cookie):
            if aid == 2:
                slow_started.set()
                await slow_release.wait()
            return FakeResponse(200)

        http = FakeHTTP(handler)
        rows = [
            {"id": 1, "email": "a@d1.com", "imap_username": "inbox@d1.com"},
            {"id": 2, "email": "b@d2.com", "imap_username": "inbox@d2.com"},
        ]
        watcher, hub = make_watcher(rows, http, debounce_ms=5, concurrency=2)
        q = hub.subscribe()
        try:
            watcher._enqueue_accounts([1, 2], ["a@d1.com", "b@d2.com"])
            await asyncio.wait_for(slow_started.wait(), timeout=1.0)
            ev1 = await asyncio.wait_for(q.get(), timeout=0.5)
            self.assertEqual(ev1["synced_accounts"], [1])
            self.assertFalse(slow_release.is_set())
            slow_release.set()
            ev2 = await asyncio.wait_for(q.get(), timeout=1.0)
            self.assertEqual(ev2["synced_accounts"], [2])
            await wait_idle(watcher)
            self.assertEqual(watcher.status_dict()["push_count"], 2)
        finally:
            slow_release.set()
            await watcher.stop()

    async def test_same_account_overlapping_arrival_not_wiped(self):
        started = asyncio.Event()
        release = asyncio.Event()
        first = True

        async def handler(aid, cookie):
            nonlocal first
            if first:
                first = False
                started.set()
                await release.wait()
            return FakeResponse(200)

        http = FakeHTTP(handler)
        watcher, hub = make_watcher(
            [{"id": 1, "email": "a@d1.com", "imap_username": "inbox@d1.com"}],
            http,
            debounce_ms=5,
        )
        watcher.retry_backoff = [0.05]
        q = hub.subscribe()
        try:
            watcher._enqueue_accounts([1], ["a@d1.com"])
            await asyncio.wait_for(started.wait(), timeout=1.0)
            # Batch B arrives for the same account while batch A is in flight.
            watcher._enqueue_accounts([1], ["b@d1.com"])
            self.assertIn(
                "b@d1.com", watcher._sync_states[1]["pending_recipients"]
            )
            release.set()
            await wait_idle(watcher)

            self.assertEqual(watcher.status_dict()["sync_batches"], 2)
            ev1 = q.get_nowait()
            ev2 = q.get_nowait()
            self.assertEqual(ev1["addresses"], ["a@d1.com"])
            self.assertEqual(ev2["addresses"], ["b@d1.com"])
            self.assertEqual(watcher._sync_states[1]["pending_recipients"], set())
            self.assertEqual(watcher._pending_addresses, set())
        finally:
            release.set()
            await watcher.stop()

    async def test_failed_batch_restores_hint_addresses_for_retry(self):
        attempts = []

        async def handler(aid, cookie):
            attempts.append(aid)
            if len(attempts) == 1:
                return FakeResponse(500)
            return FakeResponse(200)

        http = FakeHTTP(handler)
        watcher, hub = make_watcher(
            [{"id": 1, "email": "a@d1.com", "imap_username": "inbox@d1.com"}],
            http,
            debounce_ms=5,
        )
        watcher.retry_backoff = [0.05]
        q = hub.subscribe()
        try:
            watcher._enqueue_accounts([1], ["a@d1.com"])
            await wait_until(lambda: watcher.status_dict()["sync_failures"] == 1)
            self.assertIn(
                "a@d1.com", watcher._sync_states[1]["pending_recipients"]
            )
            self.assertIn("a@d1.com", watcher._pending_addresses)

            await wait_until(lambda: watcher.push_count == 1, timeout=2.0)
            ev = q.get_nowait()
            self.assertEqual(ev["addresses"], ["a@d1.com"])
            self.assertEqual(watcher._sync_states[1]["pending_recipients"], set())
            self.assertEqual(watcher._pending_addresses, set())
        finally:
            await watcher.stop()

    async def test_202_recheck_uses_bounded_progressive_retries(self):
        calls = []
        slow = True

        async def handler(aid, cookie):
            calls.append(aid)
            return FakeResponse(202)

        http = FakeHTTP(handler)
        watcher, hub = make_watcher(
            [{"id": 1, "email": "a@d1.com", "imap_username": "inbox@d1.com"}],
            http,
            debounce_ms=5,
        )
        fetch_calls = 0

        async def fetch_since(account_id, since_id):
            nonlocal fetch_calls
            fetch_calls += 1
            return set()

        watcher._fetch_new_addresses_since = fetch_since
        try:
            watcher._enqueue_accounts([1], ["a@d1.com"])
            await wait_idle(watcher, timeout=4.0)
            # initial fetch + at most 5 progressive rechecks
            self.assertLessEqual(fetch_calls, 6)
            self.assertGreaterEqual(fetch_calls, 2)
            self.assertEqual(watcher.status_dict()["push_count"], 1)
        finally:
            await watcher.stop()

    async def test_202_empty_hints_rechecks_and_publishes_non_exact(self):
        async def handler(aid, cookie):
            return FakeResponse(202)

        http = FakeHTTP(handler)
        watcher, hub = make_watcher(
            [{"id": 1, "email": "a@d1.com", "imap_username": "inbox@d1.com"}],
            http,
            debounce_ms=5,
        )
        fetch_calls = 0

        async def fetch_since(account_id, since_id):
            nonlocal fetch_calls
            fetch_calls += 1
            return set()

        watcher._fetch_new_addresses_since = fetch_since
        q = hub.subscribe()
        try:
            watcher._enqueue_accounts([1], [])
            await wait_idle(watcher, timeout=4.0)
            # Initial fetch + 3 bounded rechecks, including the late fallback.
            self.assertEqual(fetch_calls, 4)
            self.assertEqual(watcher.status_dict()["push_count"], 1)
            ev = q.get_nowait()
            self.assertEqual(ev["type"], "new_mail")
            self.assertEqual(ev["addresses"], [])
            self.assertFalse(ev["exact"])
            self.assertEqual(ev["synced_accounts"], [1])
        finally:
            await watcher.stop()

    async def test_queued_arrivals_share_slot_and_busy_account_yields_to_peer(self):
        started = asyncio.Event()
        release = asyncio.Event()
        order = []

        async def handler(aid, cookie):
            order.append(aid)
            if len(order) == 1:
                started.set()
                await release.wait()
            return FakeResponse(200)

        watcher, hub = make_watcher([], FakeHTTP(handler), debounce_ms=0, concurrency=1)
        q = hub.subscribe()
        try:
            watcher._enqueue_accounts([1], ["first@example.test"])
            await asyncio.wait_for(started.wait(), 1)
            watcher._enqueue_accounts([2], ["a@example.test"])
            await wait_until(lambda: watcher.sync_batches == 2)
            watcher._enqueue_accounts([2, 2], ["b@example.test"])
            for _ in range(20):
                watcher._enqueue_accounts([1], ["tail@example.test"])
            release.set()
            await wait_idle(watcher)
            self.assertEqual(order, [1, 2, 1])
            self.assertEqual(q.get_nowait()["addresses"], ["first@example.test"])
            self.assertEqual(q.get_nowait()["addresses"], ["a@example.test", "b@example.test"])
            self.assertEqual(q.get_nowait()["addresses"], ["tail@example.test"])
        finally:
            release.set()
            await watcher.stop()

    async def test_202_archive_wait_allows_followup_and_preserves_new_failure(self):
        checking = asyncio.Event()
        release = asyncio.Event()
        statuses = iter([202, 503])

        async def handler(aid, cookie):
            return FakeResponse(next(statuses))

        async def fetch(aid, since):
            checking.set()
            await release.wait()
            return {"late@example.test"}

        watcher, hub = make_watcher([], FakeHTTP(handler), debounce_ms=0, concurrency=1)
        watcher._fetch_new_addresses_since = fetch
        watcher.retry_backoff = [30]
        q = hub.subscribe()
        try:
            watcher._enqueue_accounts([1], [])
            await asyncio.wait_for(checking.wait(), 1)
            watcher._enqueue_accounts([1], ["next@example.test"])
            await wait_until(lambda: watcher.sync_failures == 1, timeout=1)
            self.assertTrue(q.empty())
            release.set()
            await wait_idle(watcher)
            self.assertEqual(q.get_nowait()["addresses"], ["late@example.test"])
            self.assertEqual(watcher.status_dict()["retrying_accounts"], 1)
            self.assertEqual(watcher._sync_states[1]["pending_recipients"], {"next@example.test"})
            self.assertEqual(watcher.sync_calls, 2)
        finally:
            release.set()
            await watcher.stop()

    async def test_202_transient_read_error_retries_only_archive(self):
        async def handler(aid, cookie):
            return FakeResponse(202)

        watcher, hub = make_watcher([], FakeHTTP(handler), debounce_ms=0)
        fetch = mock.AsyncMock(side_effect=[TimeoutError("archive"), {"late@example.test"}])
        watcher._fetch_new_addresses_since = fetch
        q = hub.subscribe()
        try:
            watcher._enqueue_accounts([1], [])
            await wait_idle(watcher)
            self.assertEqual(fetch.await_count, 2)
            self.assertEqual(watcher.sync_calls, 1)
            self.assertEqual(watcher.sync_failures, 0)
            event = q.get_nowait()
            self.assertTrue(event["exact"])
            self.assertEqual(event["addresses"], ["late@example.test"])
            self.assertTrue(q.empty())
        finally:
            await watcher.stop()

    async def test_202_last_recheck_still_finds_late_commit(self):
        async def handler(aid, cookie):
            return FakeResponse(202)

        for hints, horizon, count in [([], 2.45, 4), (["hint@example.test"], 3.05, 6)]:
            with self.subTest(hints=hints):
                watcher, hub = make_watcher([], FakeHTTP(handler), debounce_ms=0)
                q = hub.subscribe()
                elapsed = []
                now = 100.0

                async def sleep(delay):
                    nonlocal now
                    now += delay

                async def fetch(aid, since):
                    elapsed.append(round(now - 100, 3))
                    return {"late@example.test"} if elapsed[-1] >= horizon else set()

                watcher._fetch_new_addresses_since = fetch
                clock = mock.Mock(wraps=time)
                clock.monotonic.side_effect = lambda: now
                try:
                    with mock.patch("app.idle_watcher.time", clock), mock.patch(
                        "app.idle_watcher.asyncio.sleep", sleep
                    ):
                        watcher._enqueue_accounts([1], hints)
                        await wait_idle(watcher)
                    self.assertEqual(len(elapsed), count)
                    self.assertEqual(elapsed[-1], horizon)
                    event = q.get_nowait()
                    self.assertTrue(event["exact"])
                    self.assertEqual(set(event["addresses"]), {"late@example.test", *hints})
                    self.assertEqual(watcher.sync_calls, 1)
                finally:
                    await watcher.stop()

    async def test_202_reliable_event_mode_skips_snapshot_polling_and_early_publish(self):
        async def handler(aid, cookie):
            return FakeResponse(202)

        http = FakeHTTP(handler)
        watcher, hub = make_watcher(
            [{"id": 1, "email": "a@d1.com", "imap_username": "inbox@d1.com"}],
            http,
            debounce_ms=5,
        )
        watcher.publish_new_mail = False
        snapshot_calls = 0
        fetch_calls = 0

        async def snapshot(account_id):
            nonlocal snapshot_calls
            snapshot_calls += 1
            return 0

        async def fetch_since(account_id, since_id):
            nonlocal fetch_calls
            fetch_calls += 1
            return set()

        watcher._snapshot_max_msg_id = snapshot
        watcher._fetch_new_addresses_since = fetch_since
        q = hub.subscribe()
        try:
            watcher._enqueue_accounts([1], ["a@d1.com"])
            await wait_idle(watcher, timeout=4.0)
            # One sync triggered; the committed event feed owns publication.
            self.assertEqual(len(http.sync_requests), 1)
            self.assertEqual(watcher.sync_batches, 1)
            self.assertEqual(snapshot_calls, 0)
            self.assertEqual(fetch_calls, 0)
            self.assertTrue(q.empty())
        finally:
            await watcher.stop()

    async def test_transient_failure_retries_backoff_without_event(self):
        attempts = {}

        async def handler(aid, cookie):
            attempts[aid] = attempts.get(aid, 0) + 1
            if attempts[aid] == 1:
                return FakeResponse(500)
            return FakeResponse(200)

        http = FakeHTTP(handler)
        watcher, hub = make_watcher(
            [{"id": 1, "email": "a@d1.com", "imap_username": "inbox@d1.com"}],
            http,
            debounce_ms=5,
        )
        watcher.retry_backoff = [0.05, 0.1, 0.2, 0.3, 0.5]
        q = hub.subscribe()
        try:
            watcher._enqueue_accounts([1], ["a@d1.com"])
            await wait_until(lambda: watcher.status_dict()["sync_failures"] == 1)
            self.assertEqual(watcher.push_count, 0)
            self.assertTrue(q.empty())
            st = watcher.status_dict()
            self.assertEqual(st["retrying_accounts"], 1)
            self.assertEqual(st["sync_calls"], 1)
            self.assertIn("sync failed", watcher.last_error)

            await wait_until(lambda: watcher.push_count == 1, timeout=2.0)
            ev = q.get_nowait()
            self.assertEqual(ev["type"], "new_mail")
            self.assertEqual(ev["synced_accounts"], [1])
            await wait_until(lambda: watcher.status_dict()["retrying_accounts"] == 0)
            st2 = watcher.status_dict()
            self.assertEqual(st2["sync_failures"], 1)
            self.assertGreaterEqual(st2["sync_calls"], 2)
            self.assertEqual(attempts[1], 2)
        finally:
            await watcher.stop()

    async def test_retry_exhaustion_falls_back_without_publishing(self):
        async def handler(aid, cookie):
            return FakeResponse(503)

        http = FakeHTTP(handler)
        watcher, hub = make_watcher(
            [{"id": 1, "email": "a@d1.com", "imap_username": "inbox@d1.com"}],
            http,
            debounce_ms=5,
        )
        watcher.retry_backoff = [0.01, 0.01, 0.01, 0.01, 0.01]
        watcher.max_sync_retries = 2
        q = hub.subscribe()
        try:
            watcher._enqueue_accounts([1], ["a@d1.com"])
            await wait_until(
                lambda: watcher.status_dict()["retrying_accounts"] == 0
                and "retries exhausted" in watcher.last_error,
                timeout=2.0,
            )
            self.assertEqual(watcher.push_count, 0)
            self.assertTrue(q.empty())
            self.assertEqual(watcher.status_dict()["sync_failures"], 3)
        finally:
            await watcher.stop()

    async def test_unread_invalidate_callback_only_on_success(self):
        calls = []

        async def handler(aid, cookie):
            return FakeResponse(200 if aid == 1 else 500)

        http = FakeHTTP(handler)
        rows = [
            {"id": 1, "email": "a@d1.com", "imap_username": "inbox@d1.com"},
            {"id": 2, "email": "b@d2.com", "imap_username": "inbox@d2.com"},
        ]
        hub = EventHub()
        watcher = MaddyIdleWatcher(
            imap_host="127.0.0.1", imap_port=993, imap_sni="mail.example.org",
            imap_user="inbox@yuond.test", imap_password="secret",
            uapi_base_url="http://uapi", uapi_public_host="console.example.org",
            uapi_admin_user="admin", uapi_admin_password="pw",
            pg_pool=FakePool(rows), http_client=http, event_hub=hub,
            debounce_ms=5, on_unread_invalidate=lambda: calls.append(1),
        )
        watcher.retry_backoff = [30.0]
        try:
            watcher._enqueue_accounts([1, 2], ["a@d1.com", "b@d2.com"])
            await wait_idle(watcher)
            await wait_until(lambda: watcher.status_dict()["sync_failures"] == 1)
            self.assertEqual(len(calls), 1)
        finally:
            await watcher.stop()

    async def test_mailbox_key_includes_port_and_default_preserved(self):
        http = FakeHTTP(lambda aid, cookie: asyncio.sleep(0, result=FakeResponse(200)))
        watcher, _ = make_watcher([], http)
        self.assertEqual(watcher._mailbox_key("mail.example.org", 993, "inbox@yuond.test"), "inbox@yuond.test")
        self.assertEqual(
            watcher._mailbox_key("imap.mail.me.com", 993, "me@icloud.com"),
            "me@icloud.com@imap.mail.me.com",
        )
        self.assertNotEqual(
            watcher._mailbox_key("imap.mail.me.com", 993, "me@icloud.com"),
            watcher._mailbox_key("imap.mail.me.com", 143, "me@icloud.com"),
        )
        self.assertIn("143", watcher._mailbox_key("imap.mail.me.com", 143, "me@icloud.com"))

    async def test_read_until_tag_enforces_size_and_total_timeout(self):
        http = FakeHTTP(lambda aid, cookie: asyncio.sleep(0, result=FakeResponse(200)))
        watcher, _ = make_watcher([], http)
        reader = FakeReader()
        reader.feed(b"X" * 200 + b"\r\n")
        with self.assertRaises(RuntimeError):
            await watcher._read_until_tag(reader, "a0001", total_timeout=1.0, max_bytes=50)

        empty_reader = FakeReader()
        with self.assertRaises(asyncio.TimeoutError):
            await watcher._read_until_tag(empty_reader, "a0001", total_timeout=0.05)

    async def test_ssl_context_reused_across_reconnects(self):
        async def handler(aid, cookie):
            return FakeResponse(200)

        http = FakeHTTP(handler)
        server = FakeIMAPServer(drop_first_on_idle=True)
        server.addr_by_user = {"inbox@d1.com": "alias@d1.com"}
        rows = [{"id": 1, "email": "a@d1.com", "imap_username": "inbox@d1.com"}]
        watcher, _ = make_watcher(rows, http, debounce_ms=5)
        contexts = []

        async def recording_open_connection(**kwargs):
            contexts.append(kwargs.get("ssl"))
            return await server.open_connection(**kwargs)

        with mock.patch("app.idle_watcher.asyncio.open_connection", recording_open_connection):
            try:
                await watcher._discover_once()
                await wait_until(lambda: server.connection_count >= 2, timeout=4.0)
                self.assertGreaterEqual(len(contexts), 2)
                self.assertTrue(all(c is watcher._ssl_context for c in contexts))
            finally:
                await watcher.stop()

    async def test_discover_trigger_is_serialized_and_idempotent(self):
        http = FakeHTTP(lambda aid, cookie: asyncio.sleep(0, result=FakeResponse(200)))
        server = FakeIMAPServer()
        rows = [{"id": 1, "email": "a@d1.com", "imap_username": "inbox@d1.com"}]
        watcher, _ = make_watcher(rows, http, debounce_ms=5)
        with mock.patch("app.idle_watcher.asyncio.open_connection", server.open_connection):
            try:
                await asyncio.gather(watcher.trigger_discover(), watcher.trigger_discover())
                await wait_until(lambda: watcher.status_dict()["total_mailboxes"] == 1)
                self.assertEqual(len(watcher._mailboxes), 1)
                self.assertEqual(server.connection_count, 1)
            finally:
                await watcher.stop()


class IdleAdaptiveSyncTests(unittest.IsolatedAsyncioTestCase):
    async def test_ready_first_batch_and_slow_post_do_not_gain_extra_wait(self):
        watcher, _ = make_watcher([], FakeHTTP(None), publish_new_mail=False)
        try:
            st = watcher._state_for(1)
            watcher._record_adaptive_event(st, 10.0)
            watcher._record_adaptive_event(st, 10.001)
            self.assertEqual(st["adaptive_due_at"], 10.0)

            st["adaptive_pending_since"] = 0.0
            st["dispatch_at"] = 10.002
            watcher._record_adaptive_event(st, 10.12)
            self.assertLessEqual(st["adaptive_due_at"], 10.12)
            watcher._record_adaptive_event(st, 10.13)
            self.assertLessEqual(st["adaptive_due_at"], 10.12)
        finally:
            await watcher.stop()

    async def test_adaptive_disabled_by_default_and_in_old_mode(self):
        async def handler(aid, cookie):
            return FakeResponse(200)

        http = FakeHTTP(handler)
        with mock.patch.dict(os.environ, {"IDLE_ADAPTIVE_SYNC": "0"}):
            watcher, _ = make_watcher(
                [{"id": 1, "email": "a@example.test", "imap_username": "inbox@example.test"}],
                http,
                debounce_ms=100,
            )
        try:
            t0 = time.monotonic()
            watcher._enqueue_accounts([1], ["alias@example.test"])
            await asyncio.sleep(0.03)
            self.assertEqual(http.sync_requests, [])
            await wait_idle(watcher)
            self.assertGreaterEqual(time.monotonic() - t0, 0.09)
            self.assertEqual(len(http.sync_requests), 1)
            self.assertNotIn("X-Mail-IDLE", http.sync_headers[0])
        finally:
            await watcher.stop()

        http2 = FakeHTTP(handler)
        with mock.patch.dict(os.environ, {"IDLE_ADAPTIVE_SYNC": "1"}):
            unreliable, _ = make_watcher(
                [{"id": 1, "email": "a@example.test", "imap_username": "inbox@example.test"}],
                http2,
                debounce_ms=100,
                publish_new_mail=True,
            )
        try:
            self.assertFalse(unreliable._adaptive_sync_enabled())
            unreliable._enqueue_accounts([1], ["alias@example.test"])
            await asyncio.sleep(0.03)
            self.assertEqual(http2.sync_requests, [])
            await wait_idle(unreliable)
            self.assertNotIn("X-Mail-IDLE", http2.sync_headers[0])
        finally:
            await unreliable.stop()

    async def test_adaptive_first_event_syncs_immediately_with_header(self):
        async def handler(aid, cookie):
            return FakeResponse(200)

        http = FakeHTTP(handler)
        with mock.patch.dict(os.environ, {"IDLE_ADAPTIVE_SYNC": "1"}):
            watcher, _ = make_watcher(
                [{"id": 1, "email": "a@example.test", "imap_username": "inbox@example.test"}],
                http,
                debounce_ms=500,
                publish_new_mail=False,
            )
        try:
            t0 = time.monotonic()
            watcher._enqueue_accounts([1], ["first@example.test"])
            await wait_until(lambda: len(http.sync_requests) >= 1, timeout=0.25)
            elapsed = time.monotonic() - t0
            self.assertLess(elapsed, 0.15)
            await wait_idle(watcher)
            self.assertEqual(len(http.sync_requests), 1)
            self.assertEqual(http.sync_headers[0].get("X-Mail-IDLE"), "1")
        finally:
            await watcher.stop()

    async def test_adaptive_dense_burst_coalesces_with_bounded_window_and_quiet_reset(self):
        request_times = []

        async def handler(aid, cookie):
            request_times.append(time.monotonic())
            return FakeResponse(200)

        http = FakeHTTP(handler)
        with mock.patch.dict(os.environ, {"IDLE_ADAPTIVE_SYNC": "1"}):
            watcher, _ = make_watcher(
                [{"id": 1, "email": "a@example.test", "imap_username": "inbox@example.test"}],
                http,
                debounce_ms=500,
                publish_new_mail=False,
            )
        try:
            watcher._enqueue_accounts([1], ["first@example.test"])
            await wait_until(lambda: len(request_times) >= 1, timeout=0.25)
            await wait_idle(watcher)

            dense_start = time.monotonic()

            async def send_burst():
                for i in range(30):
                    watcher._enqueue_accounts([1], [f"burst{i}@example.test"])
                    await asyncio.sleep(0.01)

            sender = asyncio.create_task(send_burst())
            await wait_until(lambda: len(request_times) >= 2, timeout=0.3)
            t_second = request_times[1]
            self.assertGreaterEqual(t_second - dense_start, 0.03)
            self.assertLessEqual(t_second - dense_start, 0.24)
            await sender
            await wait_idle(watcher, timeout=3.0)
            self.assertGreaterEqual(len(request_times), 2)
            self.assertLess(len(request_times), 10)

            await asyncio.sleep(0.2)
            before = len(request_times)
            quiet_start = time.monotonic()
            watcher._enqueue_accounts([1], ["afterquiet@example.test"])
            await wait_until(lambda: len(request_times) >= before + 1, timeout=0.2)
            self.assertLess(request_times[before] - quiet_start, 0.1)
        finally:
            await watcher.stop()

    async def test_adaptive_inflight_post_coalesces_and_catches_up(self):
        started = asyncio.Event()
        release = asyncio.Event()
        calls = 0

        async def handler(aid, cookie):
            nonlocal calls
            calls += 1
            if calls == 1:
                started.set()
                await release.wait()
            return FakeResponse(200)

        http = FakeHTTP(handler)
        with mock.patch.dict(os.environ, {"IDLE_ADAPTIVE_SYNC": "1"}):
            watcher, _ = make_watcher(
                [{"id": 1, "email": "a@example.test", "imap_username": "inbox@example.test"}],
                http,
                debounce_ms=500,
                publish_new_mail=False,
            )
        try:
            watcher._enqueue_accounts([1], ["first@example.test"])
            await asyncio.wait_for(started.wait(), timeout=0.25)
            for i in range(5):
                watcher._enqueue_accounts([1], [f"inflight{i}@example.test"])
                await asyncio.sleep(0.01)
            self.assertEqual(len(http.sync_requests), 1)
            release.set()
            await wait_until(lambda: len(http.sync_requests) >= 2, timeout=0.4)
            await wait_idle(watcher, timeout=1.0)
            self.assertEqual(len(http.sync_requests), 2)
            self.assertTrue(
                all(h.get("X-Mail-IDLE") == "1" for h in http.sync_headers)
            )
        finally:
            release.set()
            await watcher.stop()

    async def test_adaptive_failure_preserves_hint_addresses_for_retry(self):
        attempts = 0

        async def handler(aid, cookie):
            nonlocal attempts
            attempts += 1
            if attempts == 1:
                return FakeResponse(500)
            return FakeResponse(200)

        http = FakeHTTP(handler)
        with mock.patch.dict(os.environ, {"IDLE_ADAPTIVE_SYNC": "1"}):
            watcher, _ = make_watcher(
                [{"id": 1, "email": "a@example.test", "imap_username": "inbox@example.test"}],
                http,
                debounce_ms=500,
                publish_new_mail=False,
            )
        watcher.retry_backoff = [0.05]
        try:
            watcher._enqueue_accounts([1], ["hint@example.test"])
            await wait_until(
                lambda: watcher.status_dict()["sync_failures"] == 1,
                timeout=0.5,
            )
            self.assertIn(
                "hint@example.test", watcher._sync_states[1]["pending_recipients"]
            )
            self.assertIn("hint@example.test", watcher._pending_addresses)
            await wait_until(lambda: watcher.push_count == 1, timeout=2.0)
            self.assertEqual(watcher._sync_states[1]["pending_recipients"], set())
            self.assertEqual(watcher._pending_addresses, set())
            self.assertEqual(len(http.sync_requests), 2)
            self.assertTrue(
                all(h.get("X-Mail-IDLE") == "1" for h in http.sync_headers)
            )
        finally:
            await watcher.stop()

    async def test_adaptive_idle_pre_continuation_exists_and_done_tail_skip_fetch(self):
        async def handler(aid, cookie):
            return FakeResponse(200)

        http = FakeHTTP(handler)
        server = FakeIMAPServer()
        user = "inbox@example.test"
        server.pre_plus_batches[user] = [[b"* 1 EXISTS\r\n"]]
        server.done_batches[user] = [[b"* 2 EXISTS\r\n"]]
        rows = [{"id": 1, "email": "a@example.test", "imap_username": user}]
        with mock.patch.dict(os.environ, {"IDLE_ADAPTIVE_SYNC": "1"}):
            watcher, _ = make_watcher(
                rows,
                http,
                debounce_ms=500,
                publish_new_mail=False,
            )
        with mock.patch("app.idle_watcher.asyncio.open_connection", server.open_connection):
            try:
                await watcher._discover_once()
                await wait_until(
                    lambda: watcher.status_dict()["connected_mailboxes"] == 1,
                    timeout=1.0,
                )
                await wait_until(lambda: watcher.coalesced_events >= 2, timeout=1.0)
                await wait_idle(watcher, timeout=2.0)
                self.assertIn("DONE", server.commands)
                self.assertEqual(server.fetch_commands, [])
                self.assertTrue(watcher._mailboxes[user]["connected"])
            finally:
                await watcher.stop()

    async def test_adaptive_idle_push_exists_skips_fetch(self):
        async def handler(aid, cookie):
            return FakeResponse(200)

        http = FakeHTTP(handler)
        server = FakeIMAPServer()
        user = "inbox@example.test"
        rows = [{"id": 1, "email": "a@example.test", "imap_username": user}]
        with mock.patch.dict(os.environ, {"IDLE_ADAPTIVE_SYNC": "1"}):
            watcher, _ = make_watcher(
                rows,
                http,
                debounce_ms=500,
                publish_new_mail=False,
            )
        with mock.patch("app.idle_watcher.asyncio.open_connection", server.open_connection):
            try:
                await watcher._discover_once()
                await wait_until(
                    lambda: watcher.status_dict()["connected_mailboxes"] == 1,
                    timeout=1.0,
                )
                await wait_idle(watcher)
                http.sync_requests.clear()
                http.sync_headers.clear()
                server.push_exists(user)
                await wait_until(lambda: len(http.sync_requests) >= 1, timeout=1.0)
                await wait_idle(watcher)
                self.assertEqual(server.fetch_commands, [])
                self.assertEqual(len(http.sync_requests), 1)
                self.assertEqual(http.sync_headers[0].get("X-Mail-IDLE"), "1")
            finally:
                await watcher.stop()

    async def test_adaptive_idle_continuous_trailing_exists_are_not_dropped(self):
        async def handler(aid, cookie):
            return FakeResponse(200)

        http = FakeHTTP(handler)
        server = FakeIMAPServer()
        user = "inbox@example.test"
        server.pre_plus_batches[user] = [
            [b"* 1 EXISTS\r\n"],
            [b"* 3 EXISTS\r\n"],
            [b"* 5 EXISTS\r\n"],
        ]
        server.done_batches[user] = [
            [b"* 2 EXISTS\r\n"],
            [b"* 4 EXISTS\r\n"],
        ]
        rows = [{"id": 1, "email": "a@example.test", "imap_username": user}]
        with mock.patch.dict(os.environ, {"IDLE_ADAPTIVE_SYNC": "1"}):
            watcher, _ = make_watcher(
                rows,
                http,
                debounce_ms=500,
                publish_new_mail=False,
            )
        with mock.patch("app.idle_watcher.asyncio.open_connection", server.open_connection):
            try:
                await watcher._discover_once()
                await wait_until(lambda: watcher.coalesced_events >= 4, timeout=1.0)
                await wait_idle(watcher, timeout=2.0)
                self.assertEqual(server.fetch_commands, [])
                self.assertGreaterEqual(
                    sum(1 for command in server.commands if command == "DONE"),
                    3,
                )
                self.assertTrue(watcher._mailboxes[user]["connected"])
            finally:
                await watcher.stop()

    async def test_adaptive_idle_repeated_exists_before_continuation_does_not_spin(self):
        async def handler(aid, cookie):
            return FakeResponse(200)

        http = FakeHTTP(handler)
        server = FakeIMAPServer()
        server.initial_exists = 1
        user = "inbox@example.test"
        server.pre_plus_batches[user] = [
            [b"* 1 EXISTS\r\n"],
            [b"* 2 EXISTS\r\n"],
            [b"* 2 EXISTS\r\n"],
            [b"* 2 EXISTS\r\n"],
            [b"* 2 EXISTS\r\n"],
            [b"* 2 EXISTS\r\n"],
        ]
        rows = [{"id": 1, "email": "a@example.test", "imap_username": user}]
        with mock.patch.dict(os.environ, {"IDLE_ADAPTIVE_SYNC": "1"}):
            watcher, _ = make_watcher(
                rows,
                http,
                debounce_ms=500,
                publish_new_mail=False,
            )
        with mock.patch("app.idle_watcher.asyncio.open_connection", server.open_connection):
            try:
                await watcher._discover_once()
                await wait_until(
                    lambda: watcher.status_dict()["connected_mailboxes"] == 1,
                    timeout=1.0,
                )
                await wait_idle(watcher)
                idle_commands = lambda: sum(
                    1 for command in server.commands if command.endswith(" IDLE")
                )
                self.assertEqual(idle_commands(), 1)
                self.assertEqual(server.commands.count("DONE"), 0)

                server.push_exists(user)
                await wait_until(lambda: watcher.coalesced_events >= 2, timeout=1.0)
                await wait_until(lambda: idle_commands() >= 2, timeout=1.0)
                await wait_idle(watcher)
                self.assertEqual(server.commands.count("DONE"), 1)
                self.assertEqual(idle_commands(), 2)
                self.assertEqual(len(server.pre_plus_batches[user]), 4)
                self.assertEqual(server.fetch_commands, [])
            finally:
                await watcher.stop()

    async def test_adaptive_idle_silent_status_detects_missed_mail(self):
        async def handler(aid, cookie):
            return FakeResponse(200)

        http = FakeHTTP(handler)
        server = FakeIMAPServer()
        server.initial_exists = 2
        server.initial_uidnext = 5
        user = "inbox@example.test"
        rows = [{"id": 1, "email": "a@example.test", "imap_username": user}]
        with mock.patch.dict(os.environ, {"IDLE_ADAPTIVE_SYNC": "1"}), \
                mock.patch("app.idle_watcher.IDLE_SILENCE_PROBE_S", 0.04), \
                mock.patch("app.idle_watcher.IDLE_RECENT_MAIL_PROBE_S", 0.03):
            watcher, _ = make_watcher(
                rows,
                http,
                debounce_ms=500,
                publish_new_mail=False,
            )
            with mock.patch("app.idle_watcher.asyncio.open_connection", server.open_connection):
                try:
                    await watcher._discover_once()
                    await wait_until(
                        lambda: watcher.status_dict()["connected_mailboxes"] == 1,
                        timeout=1.0,
                    )
                    await wait_idle(watcher)
                    http.sync_requests.clear()
                    base_status = len(server.status_commands)
                    server.deliver_silently(user, 1)
                    await wait_until(lambda: len(http.sync_requests) >= 1, timeout=1.0)
                    await wait_idle(watcher)
                    self.assertGreater(len(server.status_commands), base_status)
                    self.assertEqual([aid for aid, _ in http.sync_requests], [1])
                    self.assertEqual(server.fetch_commands, [])
                    after_sync_status = len(server.status_commands)
                    await wait_until(
                        lambda: len(server.status_commands) > after_sync_status,
                        timeout=1.0,
                    )
                    await wait_idle(watcher)
                    self.assertEqual(len(http.sync_requests), 1)
                    self.assertTrue(watcher._mailboxes[user]["connected"])
                finally:
                    await watcher.stop()

    async def test_adaptive_idle_normal_push_status_probe_no_duplicate_post(self):
        async def handler(aid, cookie):
            return FakeResponse(200)

        http = FakeHTTP(handler)
        server = FakeIMAPServer()
        server.initial_exists = 4
        server.initial_uidnext = 20
        user = "inbox@example.test"
        rows = [{"id": 1, "email": "a@example.test", "imap_username": user}]
        with mock.patch.dict(os.environ, {"IDLE_ADAPTIVE_SYNC": "1"}), \
                mock.patch("app.idle_watcher.IDLE_SILENCE_PROBE_S", 0.04), \
                mock.patch("app.idle_watcher.IDLE_RECENT_MAIL_PROBE_S", 0.03):
            watcher, _ = make_watcher(
                rows,
                http,
                debounce_ms=500,
                publish_new_mail=False,
            )
            with mock.patch("app.idle_watcher.asyncio.open_connection", server.open_connection):
                try:
                    await watcher._discover_once()
                    await wait_until(
                        lambda: watcher.status_dict()["connected_mailboxes"] == 1,
                        timeout=1.0,
                    )
                    await wait_idle(watcher)
                    http.sync_requests.clear()
                    base_status = len(server.status_commands)
                    server.push_exists(user)
                    await wait_until(lambda: len(http.sync_requests) >= 1, timeout=1.0)
                    await wait_idle(watcher)
                    await wait_until(
                        lambda: len(server.status_commands) > base_status,
                        timeout=1.0,
                    )
                    await asyncio.sleep(0.1)
                    await wait_idle(watcher)
                    self.assertEqual(len(http.sync_requests), 1)
                    self.assertEqual(server.fetch_commands, [])
                finally:
                    await watcher.stop()

    async def test_adaptive_idle_unchanged_silence_probes_without_sync(self):
        async def handler(aid, cookie):
            return FakeResponse(200)

        http = FakeHTTP(handler)
        server = FakeIMAPServer()
        server.initial_exists = 7
        server.initial_uidnext = 15
        user = "inbox@example.test"
        rows = [{"id": 1, "email": "a@example.test", "imap_username": user}]
        with mock.patch.dict(os.environ, {"IDLE_ADAPTIVE_SYNC": "1"}), \
                mock.patch("app.idle_watcher.IDLE_SILENCE_PROBE_S", 0.04), \
                mock.patch("app.idle_watcher.IDLE_RECENT_MAIL_PROBE_S", 0.03):
            watcher, _ = make_watcher(
                rows,
                http,
                debounce_ms=500,
                publish_new_mail=False,
            )
            with mock.patch("app.idle_watcher.asyncio.open_connection", server.open_connection):
                try:
                    await watcher._discover_once()
                    await wait_until(
                        lambda: watcher.status_dict()["connected_mailboxes"] == 1,
                        timeout=1.0,
                    )
                    await wait_idle(watcher)
                    http.sync_requests.clear()
                    base_status = len(server.status_commands)
                    await wait_until(
                        lambda: len(server.status_commands) >= base_status + 2,
                        timeout=1.0,
                    )
                    await wait_idle(watcher)
                    self.assertEqual(http.sync_requests, [])
                    self.assertIn("DONE", server.commands)
                    self.assertTrue(watcher._mailboxes[user]["connected"])
                finally:
                    await watcher.stop()

    async def test_adaptive_different_accounts_run_in_parallel_and_stop_is_clean(self):
        first_started = asyncio.Event()
        release_first = asyncio.Event()
        second_done = asyncio.Event()

        async def handler(aid, cookie):
            if aid == 1:
                first_started.set()
                await release_first.wait()
            else:
                second_done.set()
            return FakeResponse(200)

        http = FakeHTTP(handler)
        rows = [
            {"id": 1, "email": "one@example.test", "imap_username": "inbox@example.test"},
            {"id": 2, "email": "two@example.test", "imap_username": "inbox@example.test"},
        ]
        with mock.patch.dict(os.environ, {"IDLE_ADAPTIVE_SYNC": "1"}):
            watcher, _ = make_watcher(
                rows,
                http,
                debounce_ms=500,
                concurrency=2,
                publish_new_mail=False,
            )
        try:
            watcher._enqueue_accounts([1], ["one@example.test"])
            await asyncio.wait_for(first_started.wait(), timeout=0.25)
            watcher._enqueue_accounts([2], ["two@example.test"])
            await asyncio.wait_for(second_done.wait(), timeout=0.25)
            release_first.set()
            await wait_idle(watcher)
            self.assertEqual(sorted(aid for aid, _ in http.sync_requests), [1, 2])

            requests_before_stop = len(http.sync_requests)
            watcher._enqueue_accounts([1], ["again@example.test"])
            watcher._enqueue_accounts([1], ["again2@example.test"])
            await watcher.stop()
            await asyncio.sleep(0.2)
            self.assertEqual(len(http.sync_requests), requests_before_stop)
            self.assertEqual(watcher._sync_states, {})
            self.assertEqual(watcher._pending_account_ids, set())
            self.assertEqual(watcher._pending_addresses, set())
        finally:
            release_first.set()
            await watcher.stop()


if __name__ == "__main__":
    unittest.main()


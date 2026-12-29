import asyncio
import hashlib
import json
import os
import shutil
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app import main as main_mod  # noqa: E402
from app.db import ReadStateStore  # noqa: E402


def _norm(sql: str) -> str:
    return " ".join(sql.lower().split())


def _key_hash(alias_id: int) -> bytes:
    return hashlib.sha256(f"alias-{alias_id}".encode()).digest()


# ---------------------------------------------------------------------------
# SQLite store tests
# ---------------------------------------------------------------------------


class VaultStoreTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="vault-store-")
        self.store = ReadStateStore(os.path.join(self.tmp, "reads.db"))

    def tearDown(self):
        try:
            self.store.close()
        finally:
            shutil.rmtree(self.tmp, ignore_errors=True)

    def test_crud_note_normalization_and_order(self):
        a = self.store.add_vault_alias(2, "  Foo@Example.COM ", 10, "  GitHub  ")
        self.assertEqual(a["alias_id"], 2)
        self.assertEqual(a["address"], "foo@example.com")
        self.assertEqual(a["account_id"], 10)
        self.assertEqual(a["note"], "GitHub")
        self.assertTrue(self.store.is_vaulted(2))
        self.assertEqual(self.store.get_vault_alias(2), a)

        b = self.store.add_vault_alias(1, "bar@example.com", 10, "Claude")
        c = self.store.add_vault_alias(3, "baz@example.com", 20, "")

        # Empty note on re-add preserves the existing note.
        again = self.store.add_vault_alias(2, "foo2@example.com", 11, "")
        self.assertEqual(again["note"], "GitHub")
        self.assertEqual(again["address"], "foo2@example.com")
        self.assertEqual(again["account_id"], 11)

        updated = self.store.update_vault_note(1, "x" * 260)
        self.assertIsNotNone(updated)
        self.assertEqual(len(updated["note"]), 200)
        self.assertIsNone(self.store.update_vault_note(999, "nope"))

        ids = self.store.get_vault_alias_ids()
        self.assertEqual(ids, {1, 2, 3})
        self.assertEqual(self.store.get_vault_alias_ids(10), {1})
        self.assertEqual(self.store.get_vault_alias_ids(20), {3})

        listed = self.store.list_vault_aliases()
        self.assertEqual({r["alias_id"] for r in listed}, {1, 2, 3})
        self.assertEqual(len(self.store.list_vault_aliases(11)), 1)
        # Ordering: created_at DESC, alias_id DESC (ties on created_at broken by id DESC).
        ordered_ids = [r["alias_id"] for r in listed]
        self.assertEqual(ordered_ids[0], max(ordered_ids))

        self.assertTrue(self.store.remove_vault_alias(3))
        self.assertFalse(self.store.remove_vault_alias(3))
        self.assertFalse(self.store.is_vaulted(3))
        self.assertIsNone(self.store.get_vault_alias(3))

    def test_cursor_pagination_and_exact_orphan_deletion(self):
        for aid in range(1, 8):
            self.store.add_vault_alias(aid, f"a{aid}@example.com", 1)

        seen = []
        after = 0
        while True:
            page = self.store.list_vault_alias_ids_after(after, 2)
            if not page:
                break
            seen.extend(page)
            after = page[-1]
            if len(page) < 2:
                break
        self.assertEqual(seen, [1, 2, 3, 4, 5, 6, 7])

        deleted = self.store.delete_orphan_vault_aliases_exact([2, 5, 999])
        self.assertEqual(deleted, 2)
        self.assertEqual(self.store.get_vault_alias_ids(), {1, 3, 4, 6, 7})
        self.assertEqual(self.store.delete_orphan_vault_aliases_exact([]), 0)

    def test_concurrent_writes_are_consistent(self):
        errors = []

        def worker(i):
            try:
                self.store.add_vault_alias(i, f"u{i}@example.com", i % 3, f"n{i}")
                self.store.update_vault_note(i, f"u{i}")
            except Exception as exc:  # pragma: no cover - reported below
                errors.append(exc)

        threads = [threading.Thread(target=worker, args=(i,)) for i in range(1, 25)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=20)
            self.assertFalse(t.is_alive())
        self.assertEqual(errors, [])
        self.assertEqual(len(self.store.get_vault_alias_ids()), 24)

    def test_read_pairs_for_aliases_batches_and_dedupes(self):
        self.store.seed_old_reads((i, i * 10) for i in range(1, 502))
        self.assertEqual(self.store.get_read_pairs_for_aliases([]), set())
        self.assertEqual(
            self.store.get_read_pairs_for_aliases([3, 3, 1, 500]),
            {(1, 10), (3, 30), (500, 5000)},
        )
        pairs = self.store.get_read_pairs_for_aliases(range(1, 502))
        self.assertEqual(len(pairs), 501)
        self.assertIn((501, 5010), pairs)

    def test_short_codes_batch_dedupe_and_idempotence(self):
        pre = self.store.get_or_create_short_code(2, b"b" * 32)
        result = self.store.get_or_create_short_codes_batch([
            (1, b"a" * 32),
            (1, b"a" * 32),
            (2, b"b" * 32),
            (3, b"c" * 32),
        ])
        self.assertEqual(set(result), {1, 2, 3})
        self.assertEqual(result[2], pre)
        for code in result.values():
            self.assertRegex(code, r"^[A-Za-z0-9]{10}$")
        again = self.store.get_or_create_short_codes_batch([
            (1, b"a" * 32),
            (3, b"c" * 32),
        ])
        self.assertEqual(again[1], result[1])
        self.assertEqual(again[3], result[3])
        self.assertEqual(self.store.get_short_link(result[1])["alias_id"], 1)
        self.assertEqual(self.store.get_or_create_short_codes_batch([]), {})

    def test_delete_alias_all_state_atomic(self):
        self.store.add_vault_alias(1, "one@example.com", 1, "n1")
        self.store.add_vault_alias(2, "two@example.com", 1, "n2")
        code1 = self.store.get_or_create_short_code(1, b"a" * 32)
        code2 = self.store.get_or_create_short_code(2, b"b" * 32)
        self.store.mark_read(1, [10, 11])
        self.store.mark_read(2, [20])
        self.store.delete_alias_all_state(1)
        self.assertFalse(self.store.is_vaulted(1))
        self.assertTrue(self.store.is_vaulted(2))
        self.assertIsNone(self.store.get_short_link(code1))
        self.assertIsNotNone(self.store.get_short_link(code2))
        self.assertEqual(self.store.count(1), 0)
        self.assertEqual(self.store.count(2), 1)


class VaultStoreAsyncTests(unittest.IsolatedAsyncioTestCase):
    async def test_async_wrappers(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = ReadStateStore(os.path.join(tmp, "reads.db"))
            try:
                item = await store.aadd_vault_alias(5, "A@B.com", 3, "note")
                self.assertTrue(await store.ais_vaulted(5))
                self.assertEqual((await store.aget_vault_alias(5))["note"], "note")
                upd = await store.aupdate_vault_note(5, "better")
                self.assertEqual(upd["note"], "better")
                self.assertEqual(await store.aget_vault_alias_ids(), {5})
                self.assertEqual(len(await store.alist_vault_aliases()), 1)
                self.assertEqual(await store.alist_vault_alias_ids_after(0, 10), [5])
                self.assertEqual(await store.adelete_orphan_vault_aliases_exact([5]), 1)
                self.assertFalse(await store.ais_vaulted(5))
                self.assertTrue(await store.aremove_vault_alias(999) is False)
            finally:
                await asyncio.to_thread(store.close)

    async def test_async_batch_wrappers(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = ReadStateStore(os.path.join(tmp, "reads.db"))
            try:
                await store.amark_read(7, [70, 71])
                await store.amark_read(8, [80])
                pairs = await store.aget_read_pairs_for_aliases([7, 7])
                self.assertEqual(pairs, {(7, 70), (7, 71)})
                codes = await store.aget_or_create_short_codes_batch([
                    (7, b"a" * 32), (8, b"b" * 32)
                ])
                self.assertEqual(set(codes), {7, 8})
                await store.aadd_vault_alias(7, "a@example.com", 1)
                await store.adelete_alias_all_state(7)
                self.assertFalse(await store.ais_vaulted(7))
                self.assertEqual(await store.acount(7), 0)
                self.assertIsNone(await store.aget_short_link(codes[7]))
            finally:
                await asyncio.to_thread(store.close)


class NoOpCookieJarTests(unittest.IsolatedAsyncioTestCase):
    async def test_noop_cookie_jar_does_not_persist_set_cookie(self):
        import httpx

        seen_cookies = []

        def handler(request):
            seen_cookies.append(request.headers.get("cookie"))
            return httpx.Response(
                200,
                json={"ok": True},
                headers={"set-cookie": "sid=secret; Path=/"},
            )

        jar = main_mod._NoOpCookieJar()
        async with httpx.AsyncClient(
            cookies=jar, transport=httpx.MockTransport(handler)
        ) as client:
            r1 = await client.get("https://example.test/one")
            r2 = await client.get("https://example.test/two")
        self.assertEqual(r1.status_code, 200)
        self.assertEqual(r2.status_code, 200)
        self.assertEqual(seen_cookies, [None, None])
        self.assertEqual(len(list(jar)), 0)


# ---------------------------------------------------------------------------
# Fake PG pool / upstream HTTP client
# ---------------------------------------------------------------------------


class FakePoolCursor:
    def __init__(self, pool):
        self.pool = pool
        self._rows = []

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    async def execute(self, sql, params=None):
        s = _norm(sql)
        self.pool.executed.append((s, params))
        self._rows = []
        p = params or ()
        if self.pool.fail_queries and any(f in s for f in self.pool.fail_queries):
            raise RuntimeError("pg failure")

        # VAULT_ALIAS_SQL
        if s.startswith("select a.id, a.account_id, a.address::text as address, a.label"):
            ids = {int(x) for x in p[0]}
            rows = []
            for aid in ids:
                a = self.pool.aliases.get(aid)
                if not a:
                    continue
                acc = self.pool.accounts.get(int(a["account_id"]), {})
                rows.append({
                    "id": aid,
                    "account_id": int(a["account_id"]),
                    "address": a["address"],
                    "label": a.get("label", ""),
                    "enabled": a.get("enabled", True),
                    "last_sync_status": a.get("last_sync_status", "ok"),
                    "last_synced_at": a.get("last_synced_at"),
                    "last_accessed_at": a.get("last_accessed_at"),
                    "account_name": acc.get("name", ""),
                    "account_email": acc.get("email", ""),
                    "imap_username": acc.get("imap_username", ""),
                    "api_key_hash": a.get("api_key_hash", _key_hash(aid)),
                    "latest_received_at": self.pool.latest.get(aid),
                })
            self._rows = sorted(rows, key=lambda r: r["id"])
            return None

        if s.startswith("select am.alias_id, count(*) as total"):
            ids = {int(x) for x in p[0]}
            counts = {}
            for a, _m in self.pool.alias_messages:
                if int(a) in ids:
                    counts[int(a)] = counts.get(int(a), 0) + 1
            self._rows = [
                {
                    "alias_id": aid,
                    "total": cnt,
                    "latest_received_at": self.pool.latest.get(aid),
                }
                for aid, cnt in counts.items()
            ]
            return None

        if s.startswith("select am.alias_id, am.message_id from alias_messages am"):
            ids = {int(x) for x in p[0]}
            self._rows = [
                {"alias_id": int(a), "message_id": int(m)}
                for a, m in self.pool.alias_messages
                if int(a) in ids
            ]
            return None

        if s.startswith("select a.id as alias_id, lower(a.address::text) as address, am.message_id"):
            allowed_addrs = None
            if "where lower(a.address::text) = any(%s)" in s:
                allowed_addrs = {str(x).lower() for x in p[0]}
            rows = []
            for aid, mid in self.pool.alias_messages:
                alias = self.pool.aliases.get(int(aid))
                if not alias:
                    continue
                addr = str(alias["address"]).lower()
                if allowed_addrs is not None and addr not in allowed_addrs:
                    continue
                rows.append({
                    "alias_id": int(aid),
                    "address": addr,
                    "message_id": int(mid),
                })
            self._rows = rows
            return None

        if s.startswith("select id, address::text as address, api_key_hash, enabled from aliases where lower(address::text) = any(%s)"):
            wanted = {str(x).lower() for x in p[0]}
            self._rows = [
                {
                    "id": int(a["id"]),
                    "address": a["address"],
                    "api_key_hash": a.get("api_key_hash", _key_hash(int(a["id"]))),
                    "enabled": a.get("enabled", True),
                }
                for a in self.pool.aliases.values()
                if str(a["address"]).lower() in wanted
            ]
            return None

        if "from aliases where id = %s limit 1" in s:
            a = self.pool.aliases.get(int(p[0]))
            self._rows = [a] if a else []
            return None

        if "from aliases where lower(address::text) = %s limit 1" in s:
            addr = str(p[0]).lower()
            self._rows = [
                a for a in self.pool.aliases.values()
                if str(a["address"]).lower() == addr
            ]
            return None

        if s.startswith("select count(*) as c from aliases where account_id = %s and id = any(%s)"):
            aid, vids = int(p[0]), {int(x) for x in p[1]}
            c = sum(
                1 for a in self.pool.aliases.values()
                if int(a["account_id"]) == aid and int(a["id"]) in vids
            )
            self._rows = [{"c": c}]
            return None

        if s.startswith("select count(*) as c from aliases where id = any(%s)"):
            vids = {int(x) for x in p[0]}
            rows = [
                a for a in self.pool.aliases.values() if int(a["id"]) in vids
            ]
            if "and account_id = %s" in s and "ilike" not in s:
                acc = int(p[1])
                rows = [a for a in rows if int(a["account_id"]) == acc]
            elif "ilike" in s:
                if "and account_id = %s and" in s:
                    acc = int(p[1])
                    pat = str(p[2]).strip("%").lower()
                    rows = [a for a in rows if int(a["account_id"]) == acc]
                else:
                    pat = str(p[1]).strip("%").lower()
                rows = [
                    a for a in rows
                    if pat in str(a["address"]).lower() or pat in str(a.get("label", "")).lower()
                ]
            self._rows = [{"c": len(rows)}]
            return None

        return None

    async def fetchall(self):
        return list(self._rows)

    async def fetchone(self):
        return self._rows[0] if self._rows else None


class FakePoolConn:
    def __init__(self, pool):
        self.pool = pool

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    def cursor(self):
        return FakePoolCursor(self.pool)


class FakePgPool:
    def __init__(self, aliases=None, accounts=None, alias_messages=None, fail_queries=None):
        self.aliases = {}
        for a in (aliases or []):
            self.aliases[int(a["id"])] = dict(a)
        self.accounts = {}
        for acc in (accounts or []):
            self.accounts[int(acc["id"])] = dict(acc)
        self.alias_messages = list(alias_messages or [])
        self.latest = {}
        self.executed = []
        self.fail_queries = set(fail_queries or set())

    def connection(self):
        return FakePoolConn(self)


class FakeHeaders:
    def __init__(self, data=None):
        self._data = {str(k).lower(): v for k, v in (data or {}).items()}
        self._lists = {}

    def get(self, key, default=None):
        return self._data.get(str(key).lower(), default)

    def add_list(self, key, values):
        self._lists[str(key).lower()] = list(values)

    def get_list(self, key):
        k = str(key).lower()
        if k in self._lists:
            return list(self._lists[k])
        return [self._data[k]] if k in self._data else []


class FakeResponse:
    def __init__(self, status_code=200, json_data=None, content=None, headers=None):
        self.status_code = status_code
        self._json = json_data
        if content is None:
            content = json.dumps(json_data if json_data is not None else {}).encode()
        self.content = content
        self.headers = headers if headers is not None else FakeHeaders({"content-type": "application/json"})

    def json(self):
        if self._json is None:
            raise ValueError("no json")
        return self._json


class FakeUpstreamClient:
    def __init__(self, handler):
        self.handler = handler
        self.calls = []

    async def request(self, method, url, headers=None, params=None, content=None, timeout=None):
        call = {
            "method": method,
            "url": url,
            "headers": dict(headers or {}),
            "params": list(params) if params is not None else None,
            "content": content,
        }
        self.calls.append(call)
        result = self.handler(method, url, headers or {}, params, content)
        if isinstance(result, Exception):
            raise result
        return result


def _alias_items(n, account_id=1, prefix="alias"):
    return [
        {
            "id": i,
            "account_id": account_id,
            "address": f"{prefix}{i}@example.com",
            "label": f"{prefix} label {i}",
            "enabled": True,
        }
        for i in range(1, n + 1)
    ]


# ---------------------------------------------------------------------------
# Orphan prune tests
# ---------------------------------------------------------------------------


class _PruneCursor:
    def __init__(self, pool):
        self.pool = pool
        self._rows = []
        self._one = None

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    async def execute(self, sql, params=None):
        s = _norm(sql)
        p = params or ()
        self.pool.executed.append((s, params))
        self._rows = []
        self._one = None
        if "from aliases where id = any(%s)" in s:
            ids = {int(x) for x in p[0]}
            self._rows = [
                {"id": aid, "api_key_hash": h}
                for aid, h in self.pool.aliases_map.items()
                if aid in ids
            ]
            return None
        if "exists(select 1 from aliases)" in s:
            self._one = {"has_any": bool(self.pool.aliases_map)}
            return None
        return None

    async def fetchall(self):
        return list(self._rows)

    async def fetchone(self):
        return self._one if self._one is not None else (self._rows[0] if self._rows else None)


class _PrunePool:
    def __init__(self, aliases_map):
        self.aliases_map = dict(aliases_map)
        self.executed = []

    def connection(self):
        return self

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    def cursor(self):
        return _PruneCursor(self)


class VaultPruneTests(unittest.IsolatedAsyncioTestCase):
    async def test_prune_removes_orphan_vault_and_keeps_live(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = ReadStateStore(os.path.join(tmp, "reads.db"))
            try:
                store.add_vault_alias(1, "live@example.com", 1, "keep")
                store.add_vault_alias(9, "gone@example.com", 1, "drop")
                pool = _PrunePool({1: _key_hash(1)})
                res = await main_mod.prune_sqlite_orphans_once(pool, store)
                self.assertEqual(res["deleted_vault_rows"], 1)
                self.assertEqual(store.get_vault_alias_ids(), {1})
                self.assertIsNotNone(store.get_vault_alias(1))
            finally:
                store.close()

    async def test_prune_aborts_when_pg_aliases_table_empty(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = ReadStateStore(os.path.join(tmp, "reads.db"))
            try:
                store.add_vault_alias(3, "v@example.com", 1, "")
                pool = _PrunePool({})
                res = await main_mod.prune_sqlite_orphans_once(pool, store)
                self.assertEqual(res, {
                    "deleted_short_links": 0,
                    "deleted_read_rows": 0,
                    "deleted_vault_rows": 0,
                })
                self.assertTrue(store.is_vaulted(3))
                sqls = [s for s, _ in pool.executed]
                self.assertTrue(any("exists(select 1 from aliases)" in s for s in sqls))
            finally:
                store.close()

    async def test_prune_no_candidates_skips_pg(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = ReadStateStore(os.path.join(tmp, "reads.db"))
            try:
                class _BoomPool:
                    def connection(self):
                        raise AssertionError("PG should not be queried")

                res = await main_mod.prune_sqlite_orphans_once(_BoomPool(), store)
                self.assertEqual(res["deleted_vault_rows"], 0)
            finally:
                store.close()


# ---------------------------------------------------------------------------
# HTTP route test base
# ---------------------------------------------------------------------------


class VaultRoutesTestBase(unittest.TestCase):
    def setUp(self):
        from fastapi.testclient import TestClient

        self.tmp = tempfile.mkdtemp(prefix="vault-http-")
        self.store = ReadStateStore(os.path.join(self.tmp, "reads.db"))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.addCleanup(self.store.close)

        main_mod.invalidate_unread_cache()
        main_mod._auth_cache.clear()
        main_mod._auth_locks.clear()
        main_mod._account_locks.clear()
        main_mod._alias_locks.clear()
        self.client = TestClient(main_mod.app)
        self.addCleanup(main_mod.app.dependency_overrides.clear)
        self.addCleanup(main_mod.invalidate_unread_cache)

        self.accounts = [
            {"id": 1, "name": "Yuond", "email": "custom@yuond.test", "imap_username": "inbox@yuond.test"},
            {"id": 2, "name": "iCloud", "email": "me@icloud.com", "imap_username": "me@icloud.com"},
        ]

    def set_state(self, pool, client=None, admin=True):
        main_mod.app.state.pg_pool = pool
        main_mod.app.state.reads = self.store
        main_mod.app.state.master_key = bytes(range(1, 33))
        main_mod.app.state.http_client = client
        main_mod.app.state.proxy_http_client = None
        main_mod.app.state.public_http_client = None
        main_mod.app.state.idle_watcher = None
        if admin:
            main_mod.app.dependency_overrides[main_mod.require_admin] = lambda: None
            main_mod.app.dependency_overrides[main_mod.require_admin_write] = lambda: None

    def make_pool(self):
        aliases = [
            {"id": 1, "account_id": 1, "address": "one@yuond.test", "label": "One", "api_key_hash": _key_hash(1)},
            {"id": 2, "account_id": 1, "address": "two@yuond.test", "label": "Two", "api_key_hash": _key_hash(2)},
            {"id": 3, "account_id": 2, "address": "three@icloud.com", "label": "Three", "api_key_hash": _key_hash(3)},
            {"id": 4, "account_id": 2, "address": "four@icloud.com", "label": "Four", "api_key_hash": _key_hash(4)},
        ]
        pool = FakePgPool(
            aliases=aliases,
            accounts=self.accounts,
            alias_messages=[(1, 10), (1, 11), (3, 20)],
        )
        pool.latest = {1: 1_700_000_000_000_000_000}
        self.store.mark_read(1, [10])
        return pool


# ---------------------------------------------------------------------------
# Vault CRUD HTTP API tests
# ---------------------------------------------------------------------------


class VaultCrudApiTests(VaultRoutesTestBase):
    def test_list_vault_items_filters_counts_and_short_links(self):
        pool = self.make_pool()
        self.store.add_vault_alias(1, "one@yuond.test", 1, "Claude")
        self.store.add_vault_alias(3, "three@icloud.com", 2, "GitHub")
        self.set_state(pool)

        resp = self.client.get(f"{main_mod.API_PREFIX}/vault")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.headers.get("cache-control"), "no-store")
        data = resp.json()
        self.assertEqual(data["total_vault_count"], 2)
        self.assertEqual(data["account_vault_count"], 2)
        self.assertEqual(data["account_counts"], {"1": 1, "2": 1})
        self.assertEqual(len(data["items"]), 2)
        by_id = {it["id"]: it for it in data["items"]}
        one = by_id[1]
        self.assertEqual(one["address"], "one@yuond.test")
        self.assertEqual(one["note"], "Claude")
        self.assertEqual(one["total"], 2)
        self.assertEqual(one["unread"], 1)
        self.assertEqual(one["account_name"], "@yuond.test")
        self.assertTrue(one["short_code"])
        self.assertIn(f"/html/{one['short_code']}", one["short_view_url"])
        self.assertIn(f"/json/{one['short_code']}", one["short_otp_url"])
        self.assertEqual(one["latest_received_at"], main_mod.format_ts(1_700_000_000_000_000_000))

        # account_id filter
        resp2 = self.client.get(f"{main_mod.API_PREFIX}/vault", params={"account_id": 1})
        d2 = resp2.json()
        self.assertEqual([it["id"] for it in d2["items"]], [1])
        self.assertEqual(d2["total_vault_count"], 2)
        self.assertEqual(d2["account_vault_count"], 1)

        # case-insensitive query over note / address / account
        for q, expected in (("claude", [1]), ("THREE@ICLOUD", [3]), ("@yuond", [1]), ("github", [3])):
            r = self.client.get(f"{main_mod.API_PREFIX}/vault", params={"query": q})
            self.assertEqual([it["id"] for it in r.json()["items"]], expected, msg=q)

    def test_list_vault_empty(self):
        self.set_state(self.make_pool())
        resp = self.client.get(f"{main_mod.API_PREFIX}/vault")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.json(), {
            "items": [],
            "total_vault_count": 0,
            "account_vault_count": 0,
            "account_counts": {},
        })

    def test_create_by_address_and_alias_id_and_404(self):
        pool = self.make_pool()
        self.set_state(pool)

        resp = self.client.post(
            f"{main_mod.API_PREFIX}/vault",
            json={"address": " ONE@yuond.test ", "note": "  my note  "},
        )
        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        self.assertTrue(data["ok"])
        self.assertEqual(data["item"]["alias_id"], 1)
        self.assertEqual(data["item"]["address"], "one@yuond.test")
        self.assertEqual(data["item"]["note"], "my note")
        self.assertEqual(data["total_vault_count"], 1)

        resp2 = self.client.post(
            f"{main_mod.API_PREFIX}/vault",
            json={"alias_id": 4, "note": "by id"},
        )
        self.assertEqual(resp2.status_code, 200)
        self.assertEqual(resp2.json()["item"]["alias_id"], 4)
        self.assertEqual(resp2.json()["total_vault_count"], 2)

        resp3 = self.client.post(
            f"{main_mod.API_PREFIX}/vault",
            json={"address": "missing@example.com"},
        )
        self.assertEqual(resp3.status_code, 404)

        resp4 = self.client.post(
            f"{main_mod.API_PREFIX}/vault",
            json={"alias_id": 999},
        )
        self.assertEqual(resp4.status_code, 404)

    def test_patch_note_and_404(self):
        self.set_state(self.make_pool())
        self.store.add_vault_alias(2, "two@yuond.test", 1, "old")

        resp = self.client.patch(
            f"{main_mod.API_PREFIX}/vault/2",
            json={"note": "y" * 250},
        )
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(len(resp.json()["item"]["note"]), 200)

        missing = self.client.patch(
            f"{main_mod.API_PREFIX}/vault/3",
            json={"note": "x"},
        )
        self.assertEqual(missing.status_code, 404)

    def test_delete_unvaults_without_deleting_pg_alias(self):
        pool = self.make_pool()
        self.set_state(pool)
        self.store.add_vault_alias(2, "two@yuond.test", 1, "keep")

        resp = self.client.delete(f"{main_mod.API_PREFIX}/vault/2")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.json(), {"ok": True, "removed": True, "alias_id": 2})
        self.assertFalse(self.store.is_vaulted(2))
        self.assertIn(2, pool.aliases)  # PG alias untouched

        resp2 = self.client.delete(f"{main_mod.API_PREFIX}/vault/2")
        self.assertEqual(resp2.status_code, 200)
        self.assertFalse(resp2.json()["removed"])

    def test_vault_crud_requires_auth(self):
        self.set_state(self.make_pool(), admin=False)
        self.store.add_vault_alias(1, "one@yuond.test", 1, "")
        self.assertEqual(self.client.get(f"{main_mod.API_PREFIX}/vault").status_code, 401)
        self.assertEqual(
            self.client.post(f"{main_mod.API_PREFIX}/vault", json={"alias_id": 1}).status_code,
            401,
        )
        self.assertEqual(
            self.client.patch(f"{main_mod.API_PREFIX}/vault/1", json={"note": "x"}).status_code,
            401,
        )
        self.assertEqual(self.client.delete(f"{main_mod.API_PREFIX}/vault/1").status_code, 401)


# ---------------------------------------------------------------------------
# Proxy list/account tests
# ---------------------------------------------------------------------------


def _aliases_upstream_handler(items):
    def handler(method, url, headers, params, content):
        d = dict(params or [])
        limit = int(d.get("limit", 20))
        offset = int(d.get("offset", 0))
        filtered = list(items)
        if d.get("account_id") not in (None, ""):
            acc = int(d["account_id"])
            filtered = [i for i in filtered if int(i["account_id"]) == acc]
        if d.get("query"):
            q = str(d["query"]).lower()
            filtered = [
                i for i in filtered
                if q in str(i["address"]).lower() or q in str(i.get("label", "")).lower()
            ]
        total = len(filtered)
        page = filtered[offset : offset + limit]
        return FakeResponse(200, {
            "data": {
                "items": page,
                "pagination": {
                    "limit": limit,
                    "offset": offset,
                    "total": total,
                    "has_more": offset + len(page) < total,
                },
            }
        })
    return handler


class VaultProxyListTests(VaultRoutesTestBase):
    def test_aliases_direct_passthrough_when_vault_empty(self):
        items = _alias_items(5)
        client = FakeUpstreamClient(_aliases_upstream_handler(items))
        self.set_state(self.make_pool(), client)
        resp = self.client.get(
            f"{main_mod.ADMIN_PREFIX}/api/v1/aliases",
            params={"limit": 2, "offset": 1, "account_id": 1},
            headers={"cookie": "sid=abc", "x-csrf-token": "csrf", "accept": "application/json"},
        )
        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        self.assertEqual([i["id"] for i in data["data"]["items"]], [2, 3])
        self.assertEqual(data["data"]["pagination"]["total"], 5)
        self.assertEqual(len(client.calls), 1)
        call = client.calls[0]
        self.assertEqual(call["method"], "GET")
        self.assertTrue(call["url"].endswith("/aliases"))
        self.assertEqual(dict(call["params"]), {"limit": "2", "offset": "1", "account_id": "1"})
        self.assertEqual(call["headers"].get("cookie"), "sid=abc")
        self.assertEqual(call["headers"].get("x-csrf-token"), "csrf")
        self.assertEqual(call["headers"].get("accept"), "application/json")

    def test_passthrough_preserves_set_cookie_and_strips_hop_headers(self):
        headers = FakeHeaders({
            "content-type": "application/json",
            "cache-control": "private",
            "transfer-encoding": "chunked",
            "content-encoding": "gzip",
            "connection": "keep-alive",
        })
        headers.add_list("set-cookie", ["a=1; Path=/", "b=2; Path=/"])

        def handler(method, url, hdrs, params, content):
            return FakeResponse(200, {"ok": True}, headers=headers)

        client = FakeUpstreamClient(handler)
        self.set_state(self.make_pool(), client)
        resp = self.client.get(f"{main_mod.ADMIN_PREFIX}/api/v1/aliases")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.headers.get("content-type"), "application/json")
        self.assertEqual(resp.headers.get("cache-control"), "private")
        self.assertIsNone(resp.headers.get("transfer-encoding"))
        self.assertIsNone(resp.headers.get("content-encoding"))
        cookies = resp.headers.get_list("set-cookie")
        self.assertEqual(cookies, ["a=1; Path=/", "b=2; Path=/"])

    def test_aliases_filters_vault_across_pages_exact_slices(self):
        items = _alias_items(10)
        vault_ids = {2, 5, 9}
        for aid in vault_ids:
            self.store.add_vault_alias(aid, f"alias{aid}@example.com", 1)
        client = FakeUpstreamClient(_aliases_upstream_handler(items))
        self.set_state(self.make_pool(), client)

        collected = []
        expected_ids = [i["id"] for i in items if i["id"] not in vault_ids]
        offset = 0
        limit = 3
        pages = 0
        while True:
            pages += 1
            resp = self.client.get(
                f"{main_mod.ADMIN_PREFIX}/api/v1/aliases",
                params={"limit": limit, "offset": offset},
            )
            self.assertEqual(resp.status_code, 200)
            self.assertEqual(resp.headers.get("cache-control"), "no-store")
            data = resp.json()["data"]
            self.assertEqual(data["pagination"]["limit"], limit)
            self.assertEqual(data["pagination"]["offset"], offset)
            self.assertEqual(data["pagination"]["total"], len(expected_ids))
            page_ids = [i["id"] for i in data["items"]]
            self.assertFalse(vault_ids & set(page_ids))
            collected.extend(page_ids)
            if not data["pagination"]["has_more"]:
                break
            offset += limit
            self.assertLess(pages, 20)
        self.assertEqual(collected, expected_ids)
        self.assertEqual(len(collected), len(set(collected)))

    def test_export_all_loop_never_receives_vaulted_alias(self):
        items = _alias_items(17)
        vault_ids = {1, 6, 7, 16}
        for aid in vault_ids:
            self.store.add_vault_alias(aid, f"alias{aid}@example.com", 1)
        client = FakeUpstreamClient(_aliases_upstream_handler(items))
        self.set_state(self.make_pool(), client)

        collected = []
        offset = 0
        for _ in range(15):
            resp = self.client.get(
                f"{main_mod.ADMIN_PREFIX}/api/v1/aliases",
                params={"limit": 4, "offset": offset},
            )
            data = resp.json()["data"]
            collected.extend(i["id"] for i in data["items"])
            if not data["pagination"]["has_more"]:
                break
            offset += 4
        expected = [i["id"] for i in items if i["id"] not in vault_ids]
        self.assertEqual(collected, expected)
        self.assertFalse(vault_ids & set(collected))

    def test_query_total_adjustment_uses_vault_match_count(self):
        # 260 matching items so upstream returns has_more=True with u_limit=200.
        items = [
            {
                "id": i,
                "account_id": 1,
                "address": f"needle{i}@example.com",
                "label": f"needle label {i}",
                "enabled": True,
            }
            for i in range(1, 261)
        ]
        vault_ids = {3, 150, 259}
        for aid in vault_ids:
            self.store.add_vault_alias(aid, f"needle{aid}@example.com", 1, "needle")
        pool = self.make_pool()
        for aid in (150, 259):
            pool.aliases[aid] = {
                "id": aid,
                "account_id": 1,
                "address": f"needle{aid}@example.com",
                "label": f"needle label {aid}",
            }
        client = FakeUpstreamClient(_aliases_upstream_handler(items))
        self.set_state(pool, client)

        resp = self.client.get(
            f"{main_mod.ADMIN_PREFIX}/api/v1/aliases",
            params={"limit": 10, "offset": 0, "query": "needle"},
        )
        self.assertEqual(resp.status_code, 200)
        data = resp.json()["data"]
        self.assertEqual(len(data["items"]), 10)
        # Vault ids 150 and 259 match "needle"; vault id 3 (three@icloud.com) does not.
        self.assertEqual(data["pagination"]["total"], 258)
        self.assertTrue(data["pagination"]["has_more"])
        self.assertFalse(vault_ids & {i["id"] for i in data["items"]})

    def test_account_filter_with_no_vaulted_alias_in_scope_is_passthrough(self):
        items = _alias_items(4, account_id=2)
        self.store.add_vault_alias(1, "alias1@example.com", 1)
        client = FakeUpstreamClient(_aliases_upstream_handler(items))
        self.set_state(self.make_pool(), client)

        resp = self.client.get(
            f"{main_mod.ADMIN_PREFIX}/api/v1/aliases",
            params={"limit": 2, "offset": 0, "account_id": 2},
        )
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(len(resp.json()["data"]["items"]), 2)
        self.assertEqual(len(client.calls), 1)
        self.assertEqual(
            dict(client.calls[0]["params"]),
            {"limit": "2", "offset": "0", "account_id": "2"},
        )

    def test_upstream_error_returns_502_go_error(self):
        def handler(method, url, headers, params, content):
            return RuntimeError("connect failed")

        client = FakeUpstreamClient(handler)
        self.set_state(self.make_pool(), client)
        resp = self.client.get(f"{main_mod.ADMIN_PREFIX}/api/v1/aliases")
        self.assertEqual(resp.status_code, 502)
        body = resp.json()
        self.assertEqual(body["error"]["code"], "UPSTREAM_ERROR")
        self.assertTrue(body["error"]["message"])

    def test_account_detail_strips_vaulted_alias_and_decrements_count(self):
        payload = {
            "data": {
                "account": {"id": 1, "alias_count": 3, "email": "custom@yuond.test"},
                "aliases": [
                    {"id": 1, "address": "one@yuond.test"},
                    {"id": 2, "address": "two@yuond.test"},
                    {"id": 3, "address": "three@yuond.test"},
                ],
            }
        }

        def handler(method, url, headers, params, content):
            return FakeResponse(200, payload)

        client = FakeUpstreamClient(handler)
        self.store.add_vault_alias(2, "two@yuond.test", 1)
        self.set_state(self.make_pool(), client)

        resp = self.client.get(f"{main_mod.ADMIN_PREFIX}/api/v1/accounts/1")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.headers.get("cache-control"), "no-store")
        data = resp.json()["data"]
        self.assertEqual([a["id"] for a in data["aliases"]], [1, 3])
        self.assertEqual(data["account"]["alias_count"], 2)
        self.assertEqual(data["account_vault_count"], 1)
        self.assertTrue(client.calls[0]["url"].endswith("/accounts/1"))

    def test_account_detail_counts_current_ownership_even_with_partial_aliases(self):
        self.store.add_vault_alias(2, "two@yuond.test", 2)
        self.store.add_vault_alias(3, "three@icloud.com", 1)
        self.store.add_vault_alias(99, "gone@yuond.test", 1)
        payload = {"data": {
            "account": {"id": 1, "alias_count": 2},
            "aliases": [{"id": 1}],
            "account_vault_count": 99,
        }}
        client = FakeUpstreamClient(lambda *args: FakeResponse(200, payload))
        self.set_state(self.make_pool(), client)
        resp = self.client.get(f"{main_mod.ADMIN_PREFIX}/api/v1/accounts/1")
        self.assertEqual(resp.status_code, 200)
        data = resp.json()["data"]
        self.assertEqual(data["account_vault_count"], 1)
        self.assertEqual(data["aliases"], [{"id": 1}])

    def test_account_detail_empty_vault_skips_pg(self):
        pool = self.make_pool()
        payload = {"data": {"account": {"id": 1}, "aliases": []}}
        self.set_state(pool, FakeUpstreamClient(lambda *args: FakeResponse(200, payload)))
        resp = self.client.get(f"{main_mod.ADMIN_PREFIX}/api/v1/accounts/1")
        self.assertEqual(resp.json()["data"]["account_vault_count"], 0)
        self.assertEqual(pool.executed, [])

    def test_account_detail_count_failure_still_filters_and_omits_upstream_count(self):
        self.store.add_vault_alias(2, "two@yuond.test", 1)
        pool = self.make_pool()
        pool.fail_queries.add("select count(*) as c from aliases")
        payload = {"data": {
            "account": {"id": 1, "alias_count": 2},
            "aliases": [{"id": 1}, {"id": 2, "address": "two@yuond.test"}],
            "account_vault_count": 99,
        }}
        self.set_state(pool, FakeUpstreamClient(lambda *args: FakeResponse(200, payload)))
        resp = self.client.get(f"{main_mod.ADMIN_PREFIX}/api/v1/accounts/1")
        self.assertEqual(resp.status_code, 200)
        data = resp.json()["data"]
        self.assertNotIn("account_vault_count", data)
        self.assertEqual(data["aliases"], [{"id": 1}])
        self.assertEqual(data["account"]["alias_count"], 1)


# ---------------------------------------------------------------------------
# Export protection & proxy hardening tests
# ---------------------------------------------------------------------------


class VaultExportProtectionTests(VaultRoutesTestBase):
    def test_short_links_batch_excludes_vaulted_aliases_and_uses_batch_call(self):
        pool = self.make_pool()
        self.store.add_vault_alias(1, "one@yuond.test", 1, "")
        self.set_state(pool)
        original = self.store.aget_or_create_short_codes_batch
        with mock.patch.object(
            self.store, "aget_or_create_short_codes_batch", wraps=original
        ) as batch_mock:
            resp = self.client.post(
                f"{main_mod.API_PREFIX}/short-links/batch",
                json={"addresses": ["ONE@yuond.test", "two@yuond.test"]},
            )
        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        self.assertNotIn("one@yuond.test", data["items"])
        self.assertIn("two@yuond.test", data["items"])
        self.assertEqual(data["skipped_vault_addresses"], ["one@yuond.test"])
        self.assertEqual(batch_mock.await_count, 1)
        passed_items = batch_mock.await_args.args[0]
        self.assertEqual([int(aid) for aid, _key in passed_items], [2])
        self.assertRegex(data["items"]["two@yuond.test"]["short_code"], r"^[A-Za-z0-9]{10}$")

    def test_view_link_rejects_vaulted_alias_with_409(self):
        self.store.add_vault_alias(1, "one@yuond.test", 1, "")
        self.set_state(self.make_pool())
        resp = self.client.get(
            f"{main_mod.API_PREFIX}/view-link",
            params={"address": "one@yuond.test"},
        )
        self.assertEqual(resp.status_code, 409)
        body = resp.json()
        self.assertEqual(body["error"]["code"], "VAULT_PROTECTED")
        self.assertIn("自用收藏", body["error"]["message"])

    def test_unread_summary_excludes_vaulted_aliases(self):
        self.store.add_vault_alias(1, "one@yuond.test", 1, "")
        self.set_state(self.make_pool())
        resp = self.client.get(f"{main_mod.API_PREFIX}/unread")
        self.assertEqual(resp.status_code, 200)
        summary = resp.json()["summary"]
        self.assertNotIn("one@yuond.test", summary)
        self.assertEqual(summary["three@icloud.com"], {"total": 1, "unread": 1})
        filtered = self.client.get(
            f"{main_mod.API_PREFIX}/unread",
            params={"addresses": "one@yuond.test"},
        )
        self.assertEqual(filtered.json()["summary"], {})


class ProxyHardeningTests(VaultRoutesTestBase):
    def test_duplicate_query_params_rejected_before_upstream(self):
        client = FakeUpstreamClient(lambda *a: FakeResponse(200, {"ok": True}))
        self.set_state(self.make_pool(), client)
        for key in ("account_id", "query", "limit", "offset"):
            with self.subTest(key=key):
                resp = self.client.get(
                    f"{main_mod.ADMIN_PREFIX}/api/v1/aliases?{key}=1&{key}=2"
                )
                self.assertEqual(resp.status_code, 400)
                body = resp.json()
                self.assertEqual(body["error"]["code"], "INVALID_ARGUMENT")
                self.assertIn(key, body["error"]["message"])
        self.assertEqual(client.calls, [])

    def test_malformed_upstream_aliases_fails_closed_when_vault_nonempty(self):
        self.store.add_vault_alias(2, "two@yuond.test", 1, "")
        bad_responses = [
            FakeResponse(200, json_data=None, content=b"not-json"),
            FakeResponse(200, {"data": {}}),
            FakeResponse(200, {"data": {"items": "not-a-list"}}),
            FakeResponse(200, []),
        ]
        for bad in bad_responses:
            with self.subTest(bad=bad.content):
                client = FakeUpstreamClient(lambda m, u, h, p, c, bad=bad: bad)
                self.set_state(self.make_pool(), client)
                resp = self.client.get(f"{main_mod.ADMIN_PREFIX}/api/v1/aliases")
                self.assertEqual(resp.status_code, 502)
                body = resp.json()
                self.assertEqual(body["error"]["code"], "UPSTREAM_INVALID_RESPONSE")
                self.assertIn("自用收藏", body["error"]["message"])

    def test_malformed_upstream_account_fails_closed_when_vault_nonempty(self):
        self.store.add_vault_alias(2, "two@yuond.test", 1, "")
        bad_responses = [
            FakeResponse(200, json_data=None, content=b"not-json"),
            FakeResponse(200, []),
            FakeResponse(200, {"data": []}),
            FakeResponse(200, {"data": {"aliases": "not-a-list"}}),
        ]
        for bad in bad_responses:
            with self.subTest(bad=bad.content):
                client = FakeUpstreamClient(lambda m, u, h, p, c, bad=bad: bad)
                self.set_state(self.make_pool(), client)
                resp = self.client.get(f"{main_mod.ADMIN_PREFIX}/api/v1/accounts/1")
                self.assertEqual(resp.status_code, 502)
                body = resp.json()
                self.assertEqual(body["error"]["code"], "UPSTREAM_INVALID_RESPONSE")
                self.assertIn("自用收藏", body["error"]["message"])

    def test_account_detail_drops_invalid_aliases_and_recomputes_count(self):
        self.store.add_vault_alias(2, "two@yuond.test", 1, "")
        payload = {
            "data": {
                "account": {"id": 1, "alias_count": 5},
                "aliases": [
                    {"id": 1, "address": "one@yuond.test"},
                    {"id": 2, "address": "two@yuond.test"},
                    {"id": -1},
                    {"id": None},
                    {"id": "bad"},
                    "not-a-dict",
                ],
            }
        }
        client = FakeUpstreamClient(
            lambda m, u, h, p, c: FakeResponse(200, payload)
        )
        self.set_state(self.make_pool(), client)
        resp = self.client.get(f"{main_mod.ADMIN_PREFIX}/api/v1/accounts/1")
        self.assertEqual(resp.status_code, 200)
        data = resp.json()["data"]
        self.assertEqual([a["id"] for a in data["aliases"]], [1])
        self.assertEqual(data["account"]["alias_count"], 1)
        self.assertEqual(data["account_vault_count"], 1)

    def test_invalid_alias_action_returns_404_without_upstream(self):
        client = FakeUpstreamClient(
            lambda m, u, h, p, c: FakeResponse(200, {"ok": True})
        )
        self.set_state(self.make_pool(), client)
        resp = self.client.post(
            f"{main_mod.ADMIN_PREFIX}/api/v1/aliases/1/delete-account"
        )
        self.assertEqual(resp.status_code, 404)
        body = resp.json()
        self.assertEqual(body["error"]["code"], "NOT_FOUND")
        self.assertEqual(body["error"]["message"], "不支持的操作")
        self.assertEqual(client.calls, [])

    def test_pagination_max_pages_exceeded_returns_503(self):
        self.store.add_vault_alias(1, "one@yuond.test", 1, "")

        def handler(method, url, headers, params, content):
            return FakeResponse(200, {
                "data": {
                    "items": [{"id": 1, "account_id": 1, "address": "one@yuond.test"}],
                    "pagination": {"total": 9999, "has_more": True},
                }
            })

        client = FakeUpstreamClient(handler)
        self.set_state(self.make_pool(), client)
        resp = self.client.get(
            f"{main_mod.ADMIN_PREFIX}/api/v1/aliases",
            params={"limit": 20, "offset": 0},
        )
        self.assertEqual(resp.status_code, 503)
        self.assertEqual(resp.json()["error"]["code"], "PAGINATION_BUDGET_EXCEEDED")
        self.assertEqual(len(client.calls), 80)

    def test_pagination_deadline_exceeded_returns_503(self):
        self.store.add_vault_alias(1, "one@yuond.test", 1, "")
        client = FakeUpstreamClient(
            lambda m, u, h, p, c: FakeResponse(200, {"data": {"items": []}})
        )
        self.set_state(self.make_pool(), client)

        class FakeTime:
            def __init__(self):
                self.calls = 0

            def monotonic(self):
                self.calls += 1
                return 1000.0 if self.calls == 1 else 1100.0

        with mock.patch.object(main_mod, "time", FakeTime()):
            resp = self.client.get(f"{main_mod.ADMIN_PREFIX}/api/v1/aliases")
        self.assertEqual(resp.status_code, 503)
        self.assertEqual(resp.json()["error"]["code"], "PAGINATION_BUDGET_EXCEEDED")
        self.assertEqual(client.calls, [])


# ---------------------------------------------------------------------------
# Hard write guard tests
# ---------------------------------------------------------------------------


class VaultWriteGuardTests(VaultRoutesTestBase):
    def setUp(self):
        super().setUp()
        self.http_client = FakeUpstreamClient(
            lambda method, url, headers, params, content: FakeResponse(
                200, {"ok": True, "method": method}
            )
        )
        self.pool = self.make_pool()
        self.store.add_vault_alias(2, "two@yuond.test", 1, "protected")
        self.set_state(self.pool, self.http_client)

    def _assert_vault_protected(self, resp, msg_part=""):
        self.assertEqual(resp.status_code, 409)
        body = resp.json()
        self.assertEqual(body["error"]["code"], "VAULT_PROTECTED")
        self.assertTrue(body["error"]["message"])
        if msg_part:
            self.assertIn(msg_part, body["error"]["message"])
        self.assertEqual(self.http_client.calls, [])

    def test_delete_patch_rotate_blocked_for_vaulted_alias(self):
        self._assert_vault_protected(
            self.client.delete(f"{main_mod.ADMIN_PREFIX}/api/v1/aliases/2")
        )
        self._assert_vault_protected(
            self.client.patch(
                f"{main_mod.ADMIN_PREFIX}/api/v1/aliases/2",
                json={"enabled": False},
            )
        )
        self._assert_vault_protected(
            self.client.post(f"{main_mod.ADMIN_PREFIX}/api/v1/aliases/2/rotate-credentials", json={})
        )
        self._assert_vault_protected(
            self.client.post(f"{main_mod.ADMIN_PREFIX}/api/v1/aliases/2/rotate-key", json={})
        )

    def test_unvaulted_alias_writes_are_proxied_with_body(self):
        resp = self.client.delete(f"{main_mod.ADMIN_PREFIX}/api/v1/aliases/1")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(self.http_client.calls[-1]["method"], "DELETE")
        self.assertTrue(self.http_client.calls[-1]["url"].endswith("/aliases/1"))

        resp2 = self.client.patch(
            f"{main_mod.ADMIN_PREFIX}/api/v1/aliases/1",
            content=b'{"enabled":false}',
            headers={"content-type": "application/json"},
        )
        self.assertEqual(resp2.status_code, 200)
        call = self.http_client.calls[-1]
        self.assertEqual(call["method"], "PATCH")
        self.assertEqual(call["content"], b'{"enabled":false}')

        for action in ("rotate-credentials", "rotate-key"):
            r = self.client.post(
                f"{main_mod.ADMIN_PREFIX}/api/v1/aliases/1/{action}",
                content=b"{}",
                headers={"content-type": "application/json"},
            )
            self.assertEqual(r.status_code, 200)
            c = self.http_client.calls[-1]
            self.assertEqual(c["method"], "POST")
            self.assertTrue(c["url"].endswith(f"/aliases/1/{action}"))
            self.assertEqual(c["content"], b"{}")

    def test_delete_account_blocked_with_protected_count(self):
        resp = self.client.delete(f"{main_mod.ADMIN_PREFIX}/api/v1/accounts/1")
        self._assert_vault_protected(resp, "1")
        self.assertIn("自用收藏", resp.json()["error"]["message"])

    def test_delete_account_proxied_when_no_vaulted_alias_under_account(self):
        resp = self.client.delete(f"{main_mod.ADMIN_PREFIX}/api/v1/accounts/2")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(self.http_client.calls[-1]["method"], "DELETE")
        self.assertTrue(self.http_client.calls[-1]["url"].endswith("/accounts/2"))

    def test_delete_account_fails_closed_when_pg_check_fails(self):
        failing = FakePgPool(fail_queries=["where account_id = %s and id = any(%s)"])
        main_mod.app.state.pg_pool = failing
        resp = self.client.delete(f"{main_mod.ADMIN_PREFIX}/api/v1/accounts/1")
        self.assertEqual(resp.status_code, 503)
        self.assertEqual(resp.json()["error"]["code"], "VAULT_CHECK_FAILED")
        self.assertEqual(self.http_client.calls, [])

    def test_put_account_proxies_raw_body(self):
        resp = self.client.put(
            f"{main_mod.ADMIN_PREFIX}/api/v1/accounts/1",
            content=b'{"name":"renamed"}',
            headers={"content-type": "application/json"},
        )
        self.assertEqual(resp.status_code, 200)
        call = self.http_client.calls[-1]
        self.assertEqual(call["method"], "PUT")
        self.assertTrue(call["url"].endswith("/accounts/1"))
        self.assertEqual(call["content"], b'{"name":"renamed"}')

    def test_unauthenticated_delete_returns_401_before_vault_guard(self):
        main_mod.app.dependency_overrides.clear()
        resp1 = self.client.delete(f"{main_mod.ADMIN_PREFIX}/api/v1/aliases/2")
        self.assertEqual(resp1.status_code, 401)
        resp2 = self.client.delete(f"{main_mod.ADMIN_PREFIX}/api/v1/accounts/1")
        self.assertEqual(resp2.status_code, 401)
        resp3 = self.client.patch(f"{main_mod.ADMIN_PREFIX}/api/v1/aliases/2", json={})
        self.assertEqual(resp3.status_code, 401)
        resp4 = self.client.post(f"{main_mod.ADMIN_PREFIX}/api/v1/aliases/2/rotate-key")
        self.assertEqual(resp4.status_code, 401)
        self.assertEqual(self.http_client.calls, [])

    def test_proxy_forwards_host_and_forwarded_proto_for_csrf(self):
        resp = self.client.delete(
            f"{main_mod.ADMIN_PREFIX}/api/v1/aliases/1",
            headers={
                "host": "console.example.org",
                "origin": "https://console.example.org",
                "x-forwarded-proto": "https",
                "x-csrf-token": "tok123",
                "cookie": "sid=abc",
            },
        )
        self.assertEqual(resp.status_code, 200)
        hdrs = self.http_client.calls[-1]["headers"]
        self.assertEqual(hdrs.get("host"), "console.example.org")
        self.assertEqual(hdrs.get("x-forwarded-proto"), "https")
        self.assertEqual(hdrs.get("x-csrf-token"), "tok123")
        self.assertEqual(hdrs.get("origin"), "https://console.example.org")

    def test_purge_vaulted_alias_deletes_upstream_and_cleans_sqlite(self):
        self.store.get_or_create_short_code(2, b"h" * 32)
        self.store.mark_read(2, [101])

        def handler(method, url, headers, params, content):
            if method == "GET" and url.endswith("/auth/session"):
                return FakeResponse(200, {"data": {"csrf_token": "fresh_csrf"}})
            if method == "DELETE" and url.endswith("/aliases/2"):
                self.assertEqual(headers.get("x-csrf-token"), "fresh_csrf")
                self.assertEqual(headers.get("host"), "console.example.org")
                self.assertEqual(headers.get("x-forwarded-proto"), "https")
                return FakeResponse(200, {"ok": True})
            return FakeResponse(500, {"error": "unexpected"})

        client = FakeUpstreamClient(handler)
        main_mod.app.state.http_client = client
        resp = self.client.delete(
            f"{main_mod.API_PREFIX}/vault/2/alias",
            headers={
                "host": "console.example.org",
                "origin": "https://console.example.org",
                "x-forwarded-proto": "https",
                "cookie": "sid=abc",
            },
        )
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.json(), {"ok": True, "deleted": True, "alias_id": 2})
        self.assertFalse(self.store.is_vaulted(2))
        self.assertEqual(self.store.count(2), 0)

    def test_purge_vaulted_alias_upstream_failure_keeps_vault_entry(self):
        def handler(method, url, headers, params, content):
            if method == "GET" and url.endswith("/auth/session"):
                return FakeResponse(200, {"data": {"csrf_token": "tok"}})
            return FakeResponse(403, {"error": {"code": "FORBIDDEN", "message": "denied"}})

        main_mod.app.state.http_client = FakeUpstreamClient(handler)
        resp = self.client.delete(f"{main_mod.API_PREFIX}/vault/2/alias")
        self.assertEqual(resp.status_code, 403)
        self.assertTrue(self.store.is_vaulted(2))

    def test_purge_non_vaulted_alias_returns_404(self):
        resp = self.client.delete(f"{main_mod.API_PREFIX}/vault/1/alias")
        self.assertEqual(resp.status_code, 404)
        self.assertEqual(self.http_client.calls, [])

    def test_purge_fails_closed_when_csrf_token_missing(self):
        code = self.store.get_or_create_short_code(2, b"h" * 32)
        self.store.mark_read(2, [101])

        def handler(method, url, headers, params, content):
            if method == "GET" and url.endswith("/auth/session"):
                return FakeResponse(200, {"data": {}})
            raise AssertionError("DELETE must not be called without CSRF")

        client = FakeUpstreamClient(handler)
        main_mod.app.state.http_client = client
        resp = self.client.delete(f"{main_mod.API_PREFIX}/vault/2/alias")
        self.assertEqual(resp.status_code, 502)
        body = resp.json()
        self.assertEqual(body["error"]["code"], "CSRF_FETCH_FAILED")
        self.assertIn("刷新", body["error"]["message"])
        self.assertTrue(self.store.is_vaulted(2))
        self.assertEqual(self.store.count(2), 1)
        self.assertIsNotNone(self.store.get_short_link(code))
        self.assertFalse(any(c["method"] == "DELETE" for c in client.calls))

    def test_purge_does_not_clean_sqlite_on_202(self):
        code = self.store.get_or_create_short_code(2, b"h" * 32)
        self.store.mark_read(2, [101])

        def handler(method, url, headers, params, content):
            if method == "GET" and url.endswith("/auth/session"):
                return FakeResponse(200, {"data": {"csrf_token": "tok"}})
            if method == "DELETE" and url.endswith("/aliases/2"):
                return FakeResponse(202, {"ok": True, "pending": True})
            return FakeResponse(500, {"error": "unexpected"})

        main_mod.app.state.http_client = FakeUpstreamClient(handler)
        resp = self.client.delete(f"{main_mod.API_PREFIX}/vault/2/alias")
        self.assertEqual(resp.status_code, 202)
        self.assertTrue(self.store.is_vaulted(2))
        self.assertEqual(self.store.count(2), 1)
        self.assertIsNotNone(self.store.get_short_link(code))

    def test_purge_204_cleans_all_sqlite_state_and_allowlists_cookies(self):
        code = self.store.get_or_create_short_code(2, b"h" * 32)
        self.store.mark_read(2, [101])
        delete_headers = {}

        def handler(method, url, headers, params, content):
            nonlocal delete_headers
            if method == "GET" and url.endswith("/auth/session"):
                hdrs = FakeHeaders({"content-type": "application/json"})
                hdrs.add_list("set-cookie", [
                    "icloud_admin_session=newval; Path=/",
                    "evil_cookie=injected; Path=/",
                ])
                return FakeResponse(
                    200, {"data": {"csrf_token": "fresh_csrf"}}, headers=hdrs
                )
            if method == "DELETE" and url.endswith("/aliases/2"):
                delete_headers.update(headers)
                return FakeResponse(204, json_data=None, content=b"")
            return FakeResponse(500, {"error": "unexpected"})

        main_mod.app.state.http_client = FakeUpstreamClient(handler)
        resp = self.client.delete(
            f"{main_mod.API_PREFIX}/vault/2/alias",
            headers={"cookie": "sid=abc"},
        )
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.json(), {"ok": True, "deleted": True, "alias_id": 2})
        self.assertFalse(self.store.is_vaulted(2))
        self.assertEqual(self.store.count(2), 0)
        self.assertIsNone(self.store.get_short_link(code))
        cookie_hdr = delete_headers.get("cookie", "")
        self.assertIn("icloud_admin_session=newval", cookie_hdr)
        self.assertIn("sid=abc", cookie_hdr)
        self.assertNotIn("evil_cookie", cookie_hdr)
        self.assertEqual(delete_headers.get("x-csrf-token"), "fresh_csrf")


class VaultBatchDeleteTests(VaultRoutesTestBase):
    def setUp(self):
        super().setUp()
        self.pool = self.make_pool()
        self.store.add_vault_alias(1, "one@yuond.test", 1, "")
        self.store.add_vault_alias(2, "two@yuond.test", 1, "")
        self.set_state(self.pool, None)

    def test_batch_delete_deletes_vaulted_and_skips_non_vaulted(self):
        code1 = self.store.get_or_create_short_code(1, _key_hash(1))
        code2 = self.store.get_or_create_short_code(2, _key_hash(2))
        self.store.mark_read(1, [10])
        self.store.mark_read(2, [11])
        delete_urls = []
        session_calls = []

        def handler(method, url, headers, params, content):
            if method == "GET" and url.endswith("/auth/session"):
                session_calls.append(url)
                return FakeResponse(200, {"data": {"csrf_token": "tok"}})
            if method == "DELETE":
                delete_urls.append(url)
                return FakeResponse(200, {"ok": True})
            return FakeResponse(500, {"error": "unexpected"})

        self.set_state(self.pool, FakeUpstreamClient(handler))
        resp = self.client.post(
            f"{main_mod.API_PREFIX}/vault/batch-delete",
            json={"alias_ids": [1, 2, 3, 1]},
        )
        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        self.assertEqual(data, {
            "ok": True,
            "deleted_ids": [1, 2],
            "deleted_count": 2,
            "failed": [],
            "skipped": [3],
        })
        self.assertEqual(len(session_calls), 1)
        self.assertFalse(any(u.endswith("/aliases/3") for u in delete_urls))
        self.assertFalse(self.store.is_vaulted(1))
        self.assertFalse(self.store.is_vaulted(2))
        self.assertEqual(self.store.count(1), 0)
        self.assertEqual(self.store.count(2), 0)
        self.assertIsNone(self.store.get_short_link(code1))
        self.assertIsNone(self.store.get_short_link(code2))

    def test_batch_delete_preserves_failed_items_and_cleans_succeeded(self):
        code2 = self.store.get_or_create_short_code(2, _key_hash(2))
        self.store.mark_read(1, [10])
        self.store.mark_read(2, [11])

        def handler(method, url, headers, params, content):
            if method == "GET" and url.endswith("/auth/session"):
                return FakeResponse(200, {"data": {"csrf_token": "tok"}})
            if method == "DELETE" and url.endswith("/aliases/1"):
                return FakeResponse(200, {"ok": True})
            if method == "DELETE" and url.endswith("/aliases/2"):
                return FakeResponse(500, {"error": {"code": "BOOM", "message": "boom"}})
            return FakeResponse(500, {"error": "unexpected"})

        self.set_state(self.pool, FakeUpstreamClient(handler))
        resp = self.client.post(
            f"{main_mod.API_PREFIX}/vault/batch-delete",
            json={"alias_ids": [1, 2]},
        )
        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        self.assertFalse(data["ok"])
        self.assertEqual(data["deleted_ids"], [1])
        self.assertEqual(data["deleted_count"], 1)
        self.assertEqual(data["failed"], [
            {"alias_id": 2, "status": 500, "message": "boom"}
        ])
        self.assertEqual(data["skipped"], [])
        self.assertFalse(self.store.is_vaulted(1))
        self.assertEqual(self.store.count(1), 0)
        self.assertTrue(self.store.is_vaulted(2))
        self.assertEqual(self.store.count(2), 1)
        self.assertIsNotNone(self.store.get_short_link(code2))

    def test_batch_delete_requires_auth(self):
        client = FakeUpstreamClient(
            lambda m, u, h, p, c: FakeResponse(200, {"ok": True})
        )
        main_mod.app.dependency_overrides.clear()
        self.set_state(self.pool, client, admin=False)
        resp = self.client.post(
            f"{main_mod.API_PREFIX}/vault/batch-delete",
            json={"alias_ids": [1]},
        )
        self.assertEqual(resp.status_code, 401)
        self.assertEqual(client.calls, [])
        self.assertTrue(self.store.is_vaulted(1))


if __name__ == "__main__":
    unittest.main()

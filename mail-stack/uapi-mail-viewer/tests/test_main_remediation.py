import asyncio
import hashlib
import json
import os
import shutil
import sys
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app import crypto  # noqa: E402
from app import main as main_mod  # noqa: E402
from app.db import ReadStateStore  # noqa: E402
from app.idle_watcher import EventHub  # noqa: E402

KEY = bytes(range(1, 33))
API_HASH = hashlib.sha256(b"alias-key").digest()


def _norm(sql: str) -> str:
    return " ".join(sql.lower().split())


def _msg(msg_id: int, content_path: str = "", alias_id: int = 1, uid: int | None = None):
    return {
        "id": msg_id,
        "alias_id": alias_id,
        "address": "a@example.com",
        "subject": f"Subject {msg_id}",
        "from_json": json.dumps([{"name": "Sender", "address": "s@example.com"}]),
        "to_json": json.dumps([{"name": "", "address": "a@example.com"}]),
        "internal_date": 1_700_000_000_000_000_000 + msg_id,
        "content_path": content_path or f"box/{msg_id}.eml",
        "content_state": "parsed",
        "otp": "123456",
        "uid_validity": 10,
        "upstream_uid": uid if uid is not None else msg_id,
    }


class FakeAsyncReads:
    def __init__(self, read_pairs=None):
        self.read_pairs = set(read_pairs or set())
        self.calls = []
        self.read_set_requests = []
        self.all_pair_requests = 0

    async def aget_read_set(self, alias_id=None):
        self.read_set_requests.append(alias_id)
        if alias_id is None:
            return set(self.read_pairs)
        return {m for a, m in self.read_pairs if a == alias_id}

    async def aget_all_read_pairs(self):
        self.all_pair_requests += 1
        return set(self.read_pairs)

    async def aget_read_pairs_for_aliases(self, alias_ids):
        ids = {int(a) for a in alias_ids}
        return {(a, m) for a, m in self.read_pairs if a in ids}

    async def aget_vault_alias_ids(self, account_id=None):
        return set()

    async def ais_vaulted(self, alias_id):
        return False

    async def aget_or_create_short_codes_batch(self, items):
        return {}

    async def amark_read(self, alias_id, message_ids):
        if isinstance(message_ids, int):
            message_ids = [message_ids]
        self.calls.append(("mark", alias_id, list(message_ids)))

    async def amark_many_read(self, alias_id, message_ids):
        self.calls.append(("mark_many", alias_id, list(message_ids)))

    async def adelete_message(self, alias_id, message_id):
        self.calls.append(("delete_message", alias_id, message_id))

    async def adelete_messages(self, alias_id, message_ids):
        self.calls.append(("delete_messages", alias_id, list(message_ids)))

    async def adelete_alias(self, alias_id):
        self.calls.append(("delete_alias", alias_id))


class AdminStatePool:
    """Small in-memory PG stand-in for admin message routes."""

    def __init__(self, messages, aliases=None, unread_rows=None):
        self.aliases = aliases or {
            1: {"id": 1, "address": "a@example.com"},
        }
        self.messages = {m["id"]: dict(m) for m in messages}
        self.alias_messages = {m["id"]: int(m.get("alias_id", 1)) for m in messages}
        self.latest = {}
        self.executed = []
        self.unread_rows = unread_rows or []
        self.query_count = 0

    def connection(self):
        return _AdminConn(self)


class _AdminCursor:
    def __init__(self, pool: AdminStatePool):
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

        if s.startswith("select id, address::text as address from aliases where lower(address::text)"):
            addr = str(p[0]).lower()
            self._rows = [
                {"id": a["id"], "address": a["address"]}
                for a in self.pool.aliases.values()
                if a["address"].lower() == addr
            ]
            return None
        if s.startswith("select id from aliases where lower(address::text)"):
            addr = str(p[0]).lower()
            self._rows = [
                {"id": a["id"]}
                for a in self.pool.aliases.values()
                if a["address"].lower() == addr
            ]
            return None
        if s.startswith("select message_id from alias_messages where alias_id = %s"):
            aid = int(p[0])
            self._rows = [
                {"message_id": mid}
                for mid, a in sorted(self.pool.alias_messages.items())
                if a == aid
            ]
            return None
        if s.startswith(
            "select count(*) as total_count, coalesce(max(message_id), 0) as max_message_id "
            "from alias_messages where alias_id = %s"
        ):
            aid = int(p[0])
            ids = [mid for mid, a in self.pool.alias_messages.items() if a == aid]
            self._rows = [{
                "total_count": len(ids),
                "max_message_id": max(ids) if ids else 0,
            }]
            return None
        if s.startswith("select count(*) as c from alias_messages where alias_id = %s"):
            aid = int(p[0])
            count = sum(1 for mid, a in self.pool.alias_messages.items() if a == aid)
            self._rows = [{"c": count}]
            return None
        if s.startswith("select m.id, m.subject"):
            aid = int(p[0])
            ids = sorted(
                (mid for mid, a in self.pool.alias_messages.items() if a == aid),
                reverse=True,
            )
            visible = [mid for mid in ids if mid in self.pool.messages]
            rows = []
            for mid in visible[:200]:
                row = dict(self.pool.messages[mid])
                if "count(*) over ()" in s:
                    row["total_count"] = len(visible)
                    row["max_message_id"] = max(visible) if visible else 0
                rows.append(row)
            self._rows = rows
            return None
        if s.startswith("delete from alias_messages where alias_id = %s and message_id <= %s returning message_id"):
            aid, max_id = int(p[0]), int(p[1])
            deleted = sorted(
                mid for mid, a in list(self.pool.alias_messages.items())
                if a == aid and mid <= max_id
            )
            for mid in deleted:
                self.pool.alias_messages.pop(mid, None)
            self._rows = [{"message_id": mid} for mid in deleted]
            return None
        if s.startswith("delete from alias_messages where alias_id = %s returning message_id"):
            aid = int(p[0])
            deleted = sorted(
                mid for mid, a in list(self.pool.alias_messages.items()) if a == aid
            )
            for mid in deleted:
                self.pool.alias_messages.pop(mid, None)
            self._rows = [{"message_id": mid} for mid in deleted]
            return None
        if s.startswith("select id, content_path from archived_messages where id = any"):
            ids = set(int(x) for x in p[0])
            self._rows = [
                {"id": mid, "content_path": self.pool.messages[mid]["content_path"]}
                for mid in sorted(ids)
                if mid in self.pool.messages
            ]
            return None
        if s.startswith("delete from archived_messages m where m.id = any"):
            for mid in [int(x) for x in p[0]]:
                if mid not in self.pool.alias_messages:
                    self.pool.messages.pop(mid, None)
            return None
        if s.startswith("select distinct content_path from archived_messages where content_path = any"):
            wanted = set(p[0])
            paths = {
                m.get("content_path")
                for m in self.pool.messages.values()
                if m.get("content_path") in wanted
            }
            self._rows = [{"content_path": path} for path in sorted(paths) if path]
            return None
        if s.startswith("delete from latest_messages"):
            if "not exists (select 1 from alias_messages where alias_id = %s)" in s:
                aid = int(p[0])
                if not any(a == aid for a in self.pool.alias_messages.values()):
                    self.pool.latest.pop(aid, None)
            elif s.startswith("delete from latest_messages where alias_id = %s"):
                aid = int(p[0])
                self.pool.latest.pop(aid, None)
            return None
        if s.startswith("select a.id as alias_id, a.address::text as address, m.id"):
            # _fetch_message_row for admin detail/html
            addr, msg_id = str(p[0]).lower(), int(p[1])
            for aid, alias in self.pool.aliases.items():
                if alias["address"].lower() == addr and msg_id in self.pool.alias_messages:
                    row = self.pool.messages.get(msg_id)
                    if row:
                        self._rows = [{
                            **row,
                            "alias_id": aid,
                            "address": alias["address"],
                        }]
            return None
        if s.startswith("select a.id as alias_id, lower(a.address::text) as address, am.message_id"):
            self.pool.query_count += 1
            rows = list(self.pool.unread_rows)
            if "where lower(a.address::text) = any(%s)" in s:
                wanted = {str(a).lower() for a in p[0]}
                rows = [r for r in rows if str(r["address"]).lower() in wanted]
            self._rows = rows
            return None
        return None

    async def fetchall(self):
        return list(self._rows)

    async def fetchone(self):
        return self._rows[0] if self._rows else None


class _AdminConn:
    def __init__(self, pool):
        self.pool = pool

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    def cursor(self):
        return _AdminCursor(self.pool)

    async def commit(self):
        return None


class AdminRoutesTestBase(unittest.TestCase):
    def setUp(self):
        from fastapi.testclient import TestClient

        main_mod.invalidate_unread_cache()
        main_mod._auth_cache.clear()
        main_mod._auth_locks.clear()
        self.client = TestClient(main_mod.app)
        self.addCleanup(main_mod.app.dependency_overrides.clear)
        self.addCleanup(main_mod.invalidate_unread_cache)

    def set_state(self, pool, reads):
        main_mod.app.state.pg_pool = pool
        main_mod.app.state.reads = reads
        main_mod.app.state.master_key = KEY
        main_mod.app.state.event_hub = EventHub()
        main_mod.app.state.idle_watcher = None
        main_mod.app.state.http_client = None


class AdminMessagesRemediationTests(AdminRoutesTestBase):
    def test_list_messages_returns_total_count_and_uses_async_reads(self):
        msgs = [_msg(i) for i in (1, 2, 3)]
        pool = AdminStatePool(msgs)
        reads = FakeAsyncReads()
        self.set_state(pool, reads)
        main_mod.app.dependency_overrides[main_mod.require_admin] = lambda: None
        resp = self.client.get(
            f"{main_mod.API_PREFIX}/messages", params={"address": "a@example.com"}
        )
        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        self.assertEqual(data["total_count"], 3)
        self.assertEqual(len(data["messages"]), 3)
        self.assertEqual(reads.read_set_requests, [1])

    def test_list_messages_returns_full_table_max_message_id_beyond_200(self):
        msgs = [_msg(i) for i in range(1, 251)]
        pool = AdminStatePool(msgs)
        reads = FakeAsyncReads()
        self.set_state(pool, reads)
        main_mod.app.dependency_overrides[main_mod.require_admin] = lambda: None
        resp = self.client.get(
            f"{main_mod.API_PREFIX}/messages", params={"address": "a@example.com"}
        )
        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        self.assertEqual(data["total_count"], 250)
        self.assertEqual(data["max_message_id"], 250)
        self.assertEqual(len(data["messages"]), 200)
        self.assertEqual(data["messages"][0]["id"], 250)

    def test_list_messages_uses_single_window_query_snapshot(self):
        msgs = [_msg(i) for i in (1, 2, 3)]
        pool = AdminStatePool(msgs)
        reads = FakeAsyncReads()
        self.set_state(pool, reads)
        main_mod.app.dependency_overrides[main_mod.require_admin] = lambda: None
        resp = self.client.get(
            f"{main_mod.API_PREFIX}/messages", params={"address": "a@example.com"}
        )
        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        self.assertEqual(data["total_count"], 3)
        self.assertEqual(data["max_message_id"], 3)
        sqls = [s for s, _ in pool.executed]
        message_queries = [s for s in sqls if s.startswith("select m.id, m.subject")]
        self.assertEqual(len(message_queries), 1)
        self.assertIn("count(*) over () as total_count", message_queries[0])
        self.assertIn("max(am.message_id) over () as max_message_id", message_queries[0])
        self.assertFalse(any(s.startswith("select count(*) as total_count") for s in sqls))

    def test_delete_range_preserves_latest_messages_until_alias_is_empty(self):
        pool = AdminStatePool([_msg(1), _msg(2), _msg(3)])
        pool.latest[1] = {"uid_validity": 10, "uid": 3}
        reads = FakeAsyncReads()
        self.set_state(pool, reads)
        main_mod.app.dependency_overrides[main_mod.require_admin_write] = lambda: None

        resp = self.client.delete(
            f"{main_mod.API_PREFIX}/messages",
            params={"address": "a@example.com", "max_message_id": 2},
        )
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(sorted(pool.alias_messages), [3])
        self.assertIn(1, pool.latest)
        sqls = [s for s, _ in pool.executed]
        self.assertTrue(any(
            "delete from latest_messages lm" in s
            and "not exists (select 1 from alias_messages where alias_id = %s)" in s
            for s in sqls
        ))

        resp2 = self.client.delete(
            f"{main_mod.API_PREFIX}/messages",
            params={"address": "a@example.com", "max_message_id": 3},
        )
        self.assertEqual(resp2.status_code, 200)
        self.assertEqual(pool.alias_messages, {})
        self.assertNotIn(1, pool.latest)

    def test_delete_range_is_accurate_and_uses_batched_path_query(self):
        tmp = tempfile.mkdtemp(prefix="viewer-archive-")
        self.addCleanup(shutil.rmtree, tmp, True)
        os.makedirs(os.path.join(tmp, "box"), exist_ok=True)
        for name in ("old.eml", "shared.eml"):
            with open(os.path.join(tmp, "box", name), "wb") as fh:
                fh.write(b"x")
        msgs = [
            _msg(1, "box/old.eml"),
            _msg(2, "box/shared.eml"),
            _msg(3, "box/old.eml"),
            _msg(4, "box/shared.eml"),
            _msg(5, "box/thumb.eml"),
        ]
        pool = AdminStatePool(msgs)
        reads = FakeAsyncReads()
        self.set_state(pool, reads)
        main_mod.app.dependency_overrides[main_mod.require_admin_write] = lambda: None
        with mock.patch.object(main_mod, "MAIL_ARCHIVE_DIR", tmp):
            resp = self.client.delete(
                f"{main_mod.API_PREFIX}/messages",
                params={"address": "a@example.com", "max_message_id": 3},
            )
        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        self.assertEqual(data["deleted"], 3)
        self.assertEqual(data["count"], 3)
        self.assertEqual(data["deleted_files"], 1)
        self.assertEqual(sorted(pool.alias_messages), [4, 5])
        self.assertFalse(os.path.exists(os.path.join(tmp, "box", "old.eml")))
        self.assertTrue(os.path.exists(os.path.join(tmp, "box", "shared.eml")))
        sqls = [s for s, _ in pool.executed]
        self.assertTrue(any(
            "delete from alias_messages where alias_id = %s and message_id <= %s returning message_id" in s
            for s in sqls
        ))
        self.assertTrue(any(
            "select distinct content_path from archived_messages where content_path = any(%s)" in s
            for s in sqls
        ))
        self.assertFalse(any(
            "select count(*) as c from archived_messages where content_path = %s" in s
            for s in sqls
        ))
        self.assertTrue(any("delete from latest_messages lm" in s and "not exists" in s for s in sqls))
        self.assertIn(("delete_messages", 1, [1, 2, 3]), reads.calls)
        self.assertFalse(any(call[0] == "delete_alias" for call in reads.calls))

    def test_delete_all_without_max_clears_alias_read_state(self):
        pool = AdminStatePool([_msg(1), _msg(2)])
        reads = FakeAsyncReads()
        self.set_state(pool, reads)
        main_mod.app.dependency_overrides[main_mod.require_admin_write] = lambda: None
        with mock.patch.object(main_mod, "_safe_remove_archive_file", return_value=True):
            resp = self.client.delete(
                f"{main_mod.API_PREFIX}/messages",
                params={"address": "a@example.com"},
            )
        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        self.assertEqual(data["deleted"], 2)
        self.assertEqual(pool.alias_messages, {})
        sqls = [s for s, _ in pool.executed]
        self.assertTrue(any(
            "delete from alias_messages where alias_id = %s returning message_id" in s
            for s in sqls
        ))
        self.assertTrue(any(
            "delete from latest_messages where alias_id = %s" in s for s in sqls
        ))
        self.assertIn(("delete_alias", 1), reads.calls)

    def test_delete_max_message_id_validation(self):
        pool = AdminStatePool([_msg(1)])
        reads = FakeAsyncReads()
        self.set_state(pool, reads)
        main_mod.app.dependency_overrides[main_mod.require_admin_write] = lambda: None
        resp = self.client.delete(
            f"{main_mod.API_PREFIX}/messages",
            params={"address": "a@example.com", "max_message_id": 0},
        )
        self.assertEqual(resp.status_code, 422)

    def test_admin_html_route_uses_strict_headers_and_sanitizes(self):
        malicious = (
            '<html><head><script>alert(1)</script></head><body>'
            '<a href="javascript:alert(2)" onclick="x()">link</a>'
            '<p style="color:blue">Safe</p></body></html>'
        )
        pool = AdminStatePool([_msg(1)])
        reads = FakeAsyncReads()
        self.set_state(pool, reads)
        main_mod.app.dependency_overrides[main_mod.require_admin] = lambda: None
        with mock.patch.object(main_mod, "parse_eml_file", return_value=(malicious, "Safe", [])):
            resp = self.client.get(
                f"{main_mod.API_PREFIX}/messages/1/html",
                params={"address": "a@example.com"},
            )
        self.assertEqual(resp.status_code, 200)
        csp = resp.headers.get("content-security-policy", "")
        self.assertEqual(csp, main_mod.MAIL_BODY_HTML_HEADERS["Content-Security-Policy"])
        self.assertIn("sandbox; default-src 'none'; script-src 'none'", csp)
        self.assertEqual(resp.headers.get("cache-control"), "no-store")
        self.assertEqual(resp.headers.get("x-frame-options"), "SAMEORIGIN")
        self.assertEqual(resp.headers.get("x-content-type-options"), "nosniff")
        self.assertEqual(resp.headers.get("referrer-policy"), "no-referrer")
        body = resp.text.lower()
        self.assertNotIn("<script", body)
        self.assertNotIn("javascript:", body)
        self.assertNotIn("onclick", body)
        self.assertIn('<base target="_blank">', resp.text)
        self.assertIn('<p style="color:blue">Safe</p>', resp.text)
        self.assertIn(("mark", 1, [1]), reads.calls)

    def test_unread_address_filter_and_cache_invalidation(self):
        rows = [
            {"alias_id": 1, "address": "a@example.com", "message_id": 1},
            {"alias_id": 1, "address": "a@example.com", "message_id": 2},
            {"alias_id": 2, "address": "b@example.com", "message_id": 3},
        ]
        pool = AdminStatePool([], unread_rows=rows)
        reads = FakeAsyncReads(read_pairs={(1, 1)})
        self.set_state(pool, reads)
        main_mod.app.dependency_overrides[main_mod.require_admin] = lambda: None
        resp1 = self.client.get(f"{main_mod.API_PREFIX}/unread")
        resp2 = self.client.get(f"{main_mod.API_PREFIX}/unread")
        self.assertEqual(resp1.status_code, 200)
        self.assertEqual(resp1.json()["summary"]["a@example.com"], {"total": 2, "unread": 1})
        self.assertEqual(resp2.json(), resp1.json())
        self.assertEqual(pool.query_count, 1)
        self.assertEqual(reads.all_pair_requests, 1)

        filtered = self.client.get(
            f"{main_mod.API_PREFIX}/unread", params={"addresses": "B@example.com"}
        )
        self.assertEqual(filtered.status_code, 200)
        self.assertEqual(set(filtered.json()["summary"]), {"b@example.com"})
        self.assertEqual(pool.query_count, 2)
        self.assertTrue(any(
            "where lower(a.address::text) = any(%s)" in s for s, _ in pool.executed
        ))

        main_mod.invalidate_unread_cache()
        self.client.get(f"{main_mod.API_PREFIX}/unread")
        self.assertEqual(pool.query_count, 3)

    def test_mark_all_read_invalidates_unread_cache(self):
        rows = [{"alias_id": 1, "address": "a@example.com", "message_id": 1}]
        pool = AdminStatePool([_msg(1)], unread_rows=rows)
        reads = FakeAsyncReads()
        self.set_state(pool, reads)
        main_mod.app.dependency_overrides[main_mod.require_admin] = lambda: None
        main_mod.app.dependency_overrides[main_mod.require_admin_write] = lambda: None
        self.client.get(f"{main_mod.API_PREFIX}/unread")
        self.assertEqual(pool.query_count, 1)
        resp = self.client.post(
            f"{main_mod.API_PREFIX}/mark-all-read", params={"address": "a@example.com"}
        )
        self.assertEqual(resp.status_code, 200)
        self.assertIn(("mark_many", 1, [1]), reads.calls)
        self.client.get(f"{main_mod.API_PREFIX}/unread")
        self.assertEqual(pool.query_count, 2)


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
        self.pool.executed.append((s, params))
        self._rows = []
        self._one = None
        p = params or ()
        if "from aliases where id = any(%s)" in s:
            if self.pool.on_alias_query is not None:
                self.pool.on_alias_query()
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
    def __init__(self, aliases_map, on_alias_query=None):
        self.aliases_map = dict(aliases_map)
        self.on_alias_query = on_alias_query
        self.executed = []

    def connection(self):
        return self

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    def cursor(self):
        return _PruneCursor(self)


class SqliteOrphanCleanupTests(unittest.IsolatedAsyncioTestCase):
    async def test_sqlite_first_prune_preserves_concurrent_and_exact_rotation(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = ReadStateStore(os.path.join(tmp, "reads.db"))
            try:
                h_old = b"\x01" * 32
                h_new = b"\x02" * 32
                h_keep = b"\x03" * 32
                h_fresh = b"\x04" * 32
                c_old = store.get_or_create_short_code(1, h_old)
                c_new = store.get_or_create_short_code(1, h_new)
                c_keep = store.get_or_create_short_code(2, h_keep)
                store.mark_read(1, 11)
                store.mark_read(99, 33)
                created = {}

                def on_alias_query():
                    # Simulates a new alias/short link created after the SQLite snapshot.
                    if "code" not in created:
                        created["code"] = store.get_or_create_short_code(3, h_fresh)

                pool = _PrunePool({1: h_new, 2: h_keep}, on_alias_query=on_alias_query)
                res = await main_mod.prune_sqlite_orphans_once(pool, store)
                self.assertEqual(res["deleted_short_links"], 1)
                self.assertEqual(res["deleted_read_rows"], 1)
                # Rotated old key removed, new key preserved.
                self.assertIsNone(store.get_short_link(c_old))
                self.assertIsNotNone(store.get_short_link(c_new))
                self.assertIsNotNone(store.get_short_link(c_keep))
                # Concurrently-created row was not in the snapshot -> untouched.
                self.assertIn("code", created)
                self.assertIsNotNone(store.get_short_link(created["code"]))
                # Reads: alias 99 orphan pruned, live alias 1 kept.
                self.assertEqual(store.get_read_set(99), set())
                self.assertEqual(store.get_read_set(1), {11})
            finally:
                store.close()

    async def test_prune_skips_pg_when_sqlite_has_no_candidates(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = ReadStateStore(os.path.join(tmp, "reads.db"))
            try:
                class _BoomPool:
                    def connection(self):
                        raise AssertionError("PG should not be queried")

                res = await main_mod.prune_sqlite_orphans_once(_BoomPool(), store)
                self.assertEqual(res, {"deleted_short_links": 0, "deleted_read_rows": 0, "deleted_vault_rows": 0})
            finally:
                store.close()

    async def test_prune_aborts_when_pg_aliases_look_unexpectedly_empty(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = ReadStateStore(os.path.join(tmp, "reads.db"))
            try:
                codes = [
                    store.get_or_create_short_code(aid, bytes([aid]) * 32)
                    for aid in range(1, 6)
                ]
                pool = _PrunePool({})
                res = await main_mod.prune_sqlite_orphans_once(pool, store)
                self.assertEqual(res, {"deleted_short_links": 0, "deleted_read_rows": 0, "deleted_vault_rows": 0})
                for code in codes:
                    self.assertIsNotNone(store.get_short_link(code))
                sqls = [s for s, _ in pool.executed]
                self.assertTrue(any("exists(select 1 from aliases)" in s for s in sqls))
            finally:
                store.close()

    async def test_prune_aborts_on_single_candidate_when_pg_aliases_empty(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = ReadStateStore(os.path.join(tmp, "reads.db"))
            try:
                code = store.get_or_create_short_code(7, b"\x07" * 32)
                store.mark_read(7, 70)
                pool = _PrunePool({})
                res = await main_mod.prune_sqlite_orphans_once(pool, store)
                self.assertEqual(res, {"deleted_short_links": 0, "deleted_read_rows": 0, "deleted_vault_rows": 0})
                self.assertIsNotNone(store.get_short_link(code))
                self.assertEqual(store.get_read_set(7), {70})
                sqls = [s for s, _ in pool.executed]
                self.assertTrue(any("exists(select 1 from aliases)" in s for s in sqls))
            finally:
                store.close()

    async def test_cursor_paginated_prune_cleans_all_batches_and_exact_read_pairs(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = ReadStateStore(os.path.join(tmp, "reads.db"))
            try:
                h_live = b"\x11" * 32
                c_live = store.get_or_create_short_code(1, h_live)
                c_rotated = store.get_or_create_short_code(1, b"\x12" * 32)
                orphan_codes = [
                    store.get_or_create_short_code(aid, bytes([aid]) * 32)
                    for aid in range(2, 6)
                ]
                store.mark_read(1, 11)
                store.mark_read(99, 33)
                for aid in range(2, 6):
                    store.mark_read(aid, 100 + aid)
                created = {}

                def on_alias_query():
                    if "done" not in created:
                        created["done"] = True
                        # Appear only after the SQLite snapshot was taken.
                        store.mark_read(99, 34)
                        created["code"] = store.get_or_create_short_code(6, b"\x06" * 32)

                pool = _PrunePool({1: h_live}, on_alias_query=on_alias_query)
                res = await main_mod.prune_sqlite_orphans_once(pool, store, batch_size=2)
                self.assertEqual(res["deleted_short_links"], 5)
                self.assertEqual(res["deleted_read_rows"], 5)
                self.assertIsNone(store.get_short_link(c_rotated))
                for code in orphan_codes:
                    self.assertIsNone(store.get_short_link(code))
                self.assertIsNotNone(store.get_short_link(c_live))
                self.assertIsNotNone(store.get_short_link(created["code"]))
                self.assertEqual(store.get_read_set(99), {34})
                self.assertEqual(store.get_read_set(1), {11})
                for aid in range(2, 6):
                    self.assertEqual(store.get_read_set(aid), set())
                self.assertEqual(store.count(), 2)
            finally:
                store.close()


class FakeSessionClient:
    def __init__(self, status=200, delay=0.0):
        self.status = status
        self.delay = delay
        self.calls = 0

    async def get(self, url, headers=None, timeout=None, **kwargs):
        self.calls += 1
        if self.delay:
            await asyncio.sleep(self.delay)
        return SimpleNamespace(status_code=self.status)


class RequireAdminWriteTests(AdminRoutesTestBase):
    def test_rejects_cross_site_and_mismatched_origin(self):
        client = FakeSessionClient(200)
        self.set_state(AdminStatePool([_msg(1)]), FakeAsyncReads())
        main_mod.app.state.http_client = client
        cases = [
            {"cookie": "sid=1", "host": "console.example.org", "sec-fetch-site": "cross-site"},
            {"cookie": "sid=1", "host": "console.example.org", "sec-fetch-site": "same-site"},
            {"cookie": "sid=1", "host": "console.example.org", "origin": "https://evil.example"},
            {"cookie": "sid=1", "host": "console.example.org", "origin": "null"},
        ]
        for headers in cases:
            with self.subTest(headers=headers):
                resp = self.client.post(
                    f"{main_mod.API_PREFIX}/domains",
                    json={"domain": "example.com"},
                    headers=headers,
                )
                self.assertEqual(resp.status_code, 403)
        self.assertEqual(client.calls, 0)

    def test_missing_cookie_is_401_and_valid_same_origin_bypasses_cache(self):
        client = FakeSessionClient(200)
        self.set_state(AdminStatePool([_msg(1)]), FakeAsyncReads())
        main_mod.app.state.http_client = client
        resp = self.client.post(
            f"{main_mod.API_PREFIX}/domains",
            json={"domain": "example.com"},
            headers={"host": "console.example.org", "origin": "https://console.example.org",
                     "sec-fetch-site": "same-origin"},
        )
        self.assertEqual(resp.status_code, 401)
        self.assertEqual(client.calls, 0)

        headers = {
            "cookie": "sid=fresh",
            "host": "console.example.org",
            "origin": "https://console.example.org",
            "sec-fetch-site": "none",
        }
        resp1 = self.client.post(
            f"{main_mod.API_PREFIX}/domains", json={"domain": "example.com"}, headers=headers
        )
        self.assertEqual(resp1.status_code, 503)  # passed auth/origin, watcher missing
        self.assertEqual(client.calls, 1)
        cache_key = hashlib.sha256(b"sid=fresh").hexdigest()
        main_mod._auth_cache[cache_key] = time.monotonic() + 100.0
        resp2 = self.client.post(
            f"{main_mod.API_PREFIX}/domains", json={"domain": "example.com"}, headers=headers
        )
        self.assertEqual(resp2.status_code, 503)
        self.assertEqual(client.calls, 2)  # write dep bypassed pre-primed cache


class RequireAdminSingleFlightTests(unittest.IsolatedAsyncioTestCase):
    async def test_concurrent_cache_misses_hit_session_once(self):
        client = FakeSessionClient(200, delay=0.05)
        request = SimpleNamespace(
            headers={"cookie": "sid=burst"},
            app=SimpleNamespace(state=SimpleNamespace(http_client=client)),
        )
        main_mod._auth_cache.clear()
        main_mod._auth_locks.clear()
        main_mod._auth_cache.pop(hashlib.sha256(b"sid=burst").hexdigest(), None)
        try:
            await asyncio.gather(*(main_mod.require_admin(request) for _ in range(10)))
            self.assertEqual(client.calls, 1)
        finally:
            main_mod._auth_cache.clear()
            main_mod._auth_locks.clear()


class UnreadSingleFlightTests(unittest.IsolatedAsyncioTestCase):
    async def test_concurrent_unread_requests_share_single_flight(self):
        rows = [{"alias_id": 1, "address": "a@example.com", "message_id": 1}]
        pool = AdminStatePool([], unread_rows=rows)
        reads = FakeAsyncReads()
        main_mod.invalidate_unread_cache()
        request = SimpleNamespace(
            app=SimpleNamespace(state=SimpleNamespace(pg_pool=pool, reads=reads))
        )
        try:
            results = await asyncio.gather(*(
                main_mod.get_unread_summary(request, addresses=None) for _ in range(5)
            ))
            self.assertEqual(pool.query_count, 1)
            self.assertEqual(reads.all_pair_requests, 1)
            self.assertEqual(len(results), 5)
        finally:
            main_mod.invalidate_unread_cache()


class _PublicAliasPool:
    def __init__(self, alias_row):
        self.alias_row = alias_row

    def connection(self):
        return self

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    def cursor(self):
        return self

    async def execute(self, sql, params=None):
        return None

    async def fetchone(self):
        return self.alias_row

    async def fetchall(self):
        return [self.alias_row]


class PublicSseRemediationTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.old_hb = main_mod.SSE_HEARTBEAT_S
        self.old_auth = main_mod.SSE_AUTH_RECHECK_S
        main_mod.app.state.master_key = KEY
        main_mod.app.state.event_hub = EventHub()

    async def asyncTearDown(self):
        main_mod.SSE_HEARTBEAT_S = self.old_hb
        main_mod.SSE_AUTH_RECHECK_S = self.old_auth

    def _request(self, pool, disconnected=False):
        main_mod.app.state.pg_pool = pool

        class DummyRequest:
            def __init__(self):
                self.app = SimpleNamespace(state=main_mod.app.state)

            async def is_disconnected(self):
                return disconnected

        return DummyRequest()

    async def test_heartbeat_under_continuous_unrelated_events(self):
        main_mod.SSE_HEARTBEAT_S = 0.05
        main_mod.SSE_AUTH_RECHECK_S = 100.0
        row = {
            "id": 1, "account_id": 11, "address": "a@example.com",
            "api_key_hash": API_HASH, "enabled": True,
        }
        request = self._request(_PublicAliasPool(row))
        alias = {"id": 1, "account_id": 11, "address": "a@example.com", "token": "tok"}
        resp = await main_mod.public_view_events(request, alias=alias)
        gen = resp.body_iterator
        ready = await gen.__anext__()
        self.assertIn("event: ready", ready)

        async def spam_unrelated():
            for i in range(20):
                main_mod.app.state.event_hub.publish({
                    "type": "new_mail",
                    "addresses": ["other@example.com"],
                    "synced_accounts": [11],
                    "exact": True,
                    "ts": i,
                })
                await asyncio.sleep(0.005)

        spam_task = asyncio.create_task(spam_unrelated())
        try:
            frame = await asyncio.wait_for(gen.__anext__(), timeout=1.0)
        finally:
            spam_task.cancel()
            await gen.aclose()
        self.assertEqual(frame, ": keepalive\n\n")
        self.assertEqual(main_mod.app.state.event_hub.subscriber_count, 0)

    async def test_public_sse_revoked_alias_closes_stream(self):
        main_mod.SSE_HEARTBEAT_S = 100.0
        main_mod.SSE_AUTH_RECHECK_S = 0.0
        row = {"id": 1, "enabled": False, "api_key_hash": API_HASH}
        request = self._request(_PublicAliasPool(row))
        alias = {"id": 1, "account_id": 11, "address": "a@example.com", "token": "tok"}
        resp = await main_mod.public_view_events(request, alias=alias)
        gen = resp.body_iterator
        ready = await gen.__anext__()
        self.assertIn("event: ready", ready)
        revoked = await asyncio.wait_for(gen.__anext__(), timeout=1.0)
        self.assertEqual(revoked, "event: revoked\ndata: {}\n\n")
        with self.assertRaises(StopAsyncIteration):
            await gen.__anext__()
        self.assertEqual(main_mod.app.state.event_hub.subscriber_count, 0)

    async def test_public_sse_closes_after_three_consecutive_auth_errors(self):
        main_mod.SSE_HEARTBEAT_S = 100.0
        main_mod.SSE_AUTH_RECHECK_S = 0.0
        row = {
            "id": 1, "account_id": 11, "address": "a@example.com",
            "api_key_hash": API_HASH, "enabled": True,
        }
        request = self._request(_PublicAliasPool(row))
        alias = {"id": 1, "account_id": 11, "address": "a@example.com", "token": "tok"}
        calls = 0

        async def auth_check():
            nonlocal calls
            calls += 1
            raise RuntimeError("transient pg failure")

        resp = await main_mod._public_events_response(request, alias, auth_check)
        gen = resp.body_iterator
        ready = await gen.__anext__()
        self.assertIn("event: ready", ready)
        revoked = await asyncio.wait_for(gen.__anext__(), timeout=3.0)
        self.assertEqual(revoked, "event: revoked\ndata: {}\n\n")
        with self.assertRaises(StopAsyncIteration):
            await gen.__anext__()
        self.assertEqual(calls, 3)
        self.assertEqual(main_mod.app.state.event_hub.subscriber_count, 0)

    async def test_admin_sse_revokes_when_session_expires(self):
        main_mod.SSE_HEARTBEAT_S = 100.0
        main_mod.SSE_AUTH_RECHECK_S = 0.0
        hub = EventHub()
        main_mod.app.state.event_hub = hub
        main_mod.app.state.http_client = FakeSessionClient(401)

        class DummyRequest:
            def __init__(self):
                self.app = SimpleNamespace(state=main_mod.app.state)
                self.headers = {"cookie": "sid=expired"}

            async def is_disconnected(self):
                return False

        resp = await main_mod.stream_events(DummyRequest())
        gen = resp.body_iterator
        ready = await gen.__anext__()
        self.assertIn("event: ready", ready)
        revoked = await asyncio.wait_for(gen.__anext__(), timeout=1.0)
        self.assertEqual(revoked, "event: revoked\ndata: {}\n\n")
        with self.assertRaises(StopAsyncIteration):
            await gen.__anext__()
        self.assertEqual(hub.subscriber_count, 0)

    async def test_admin_sse_closes_after_three_verification_errors(self):
        main_mod.SSE_HEARTBEAT_S = 100.0
        main_mod.SSE_AUTH_RECHECK_S = 0.0
        hub = EventHub()
        main_mod.app.state.event_hub = hub

        class RaisingClient:
            def __init__(self):
                self.calls = 0

            async def get(self, *args, **kwargs):
                self.calls += 1
                raise RuntimeError("session backend down")

        client = RaisingClient()
        main_mod.app.state.http_client = client

        class DummyRequest:
            def __init__(self):
                self.app = SimpleNamespace(state=main_mod.app.state)
                self.headers = {"cookie": "sid=x"}

            async def is_disconnected(self):
                return False

        resp = await main_mod.stream_events(DummyRequest())
        gen = resp.body_iterator
        ready = await gen.__anext__()
        self.assertIn("event: ready", ready)
        revoked = await asyncio.wait_for(gen.__anext__(), timeout=3.0)
        self.assertEqual(revoked, "event: revoked\ndata: {}\n\n")
        with self.assertRaises(StopAsyncIteration):
            await gen.__anext__()
        self.assertEqual(client.calls, 3)
        self.assertEqual(hub.subscriber_count, 0)

    async def test_sse_subscriber_cap_returns_429(self):
        from fastapi import HTTPException

        hub = EventHub(max_clients=1, max_per_alias=1)
        main_mod.app.state.event_hub = hub
        hub.subscribe()
        class DummyRequest:
            def __init__(self):
                self.app = SimpleNamespace(state=main_mod.app.state)

            async def is_disconnected(self):
                return True

        request = DummyRequest()
        with self.assertRaises(HTTPException) as ctx:
            await main_mod.stream_events(request)
        self.assertEqual(ctx.exception.status_code, 429)
        self.assertGreaterEqual(hub.stats()["sse_clients"], 1)


if __name__ == "__main__":
    unittest.main()

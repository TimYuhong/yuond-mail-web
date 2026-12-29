"""Mail contract tests: list cursor, permissions, and old-API compatibility.

These lock the public contract agreed across the team. They run against the
real route handlers (including the merged cursor pagination, ``?preview=1``,
per-message ``/read`` and per-address admin ``/events`` surfaces) using the
same in-memory mock style as the rest of the suite (no database, no network).

Contract highlights asserted here:
  * list with ``?limit``/``?cursor`` returns the original fields plus
    ``next_cursor: str | null`` keyed by ``(internal_date, id)`` DESC, with
    ``total_count`` / ``max_message_id`` covering the whole mailbox;
  * the paginated path runs the aggregate + page inside one explicit
    ``REPEATABLE READ, READ ONLY`` transaction (SET TRANSACTION);
  * without the new params the legacy response shape is untouched;
  * permissions: admin list is scoped to the requested address, the public
    list is scoped to the token's alias, writes require the CSRF guard, and
    ``/read`` verifies the message belongs to the address;
  * ``?preview=1`` returns the detail plus sanitised ``html`` and never marks
    the message read; the plain detail keeps the old shape without ``html``.
"""

import asyncio
import hashlib
import json
import sys
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app import crypto  # noqa: E402
from app import main as main_mod  # noqa: E402
from app.idle_watcher import EventHub  # noqa: E402

KEY = bytes(range(1, 33))
HASH_A = hashlib.sha256(b"hash-a").digest()
HASH_B = hashlib.sha256(b"hash-b").digest()

BASE_NS = 1_700_000_000_000_000_000


def _norm(sql: str) -> str:
    return " ".join(sql.lower().split())


def _msg(msg_id: int, alias_id: int = 1, internal_date: int | None = None,
         subject: str | None = None) -> dict:
    return {
        "id": msg_id,
        "alias_id": alias_id,
        "subject": subject or f"Subject {msg_id}",
        "from_json": json.dumps([{"name": "Sender", "email": "s@example.test"}]),
        "to_json": json.dumps([{"name": "", "email": "a@example.test"}]),
        "internal_date": BASE_NS + msg_id if internal_date is None else internal_date,
        "content_path": f"box/{msg_id}.eml",
        "content_state": "parsed",
        "otp": "123456",
    }


class ContractCursor:
    """In-memory stand-in for the admin/public list/detail queries."""

    def __init__(self, pool: "ContractPool"):
        self.pool = pool
        self._rows: list[dict] = []

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    async def execute(self, sql, params=None):
        s = _norm(sql)
        p = params or ()
        self.pool.executed.append((s, p))
        self._rows = []

        if s.startswith("set transaction") or s.startswith("set local"):
            # mail_reader.page snapshot preamble; no rows returned.
            return None
        if s.startswith("select id, account_id, address::text as address, api_key_hash, enabled from aliases"):
            # require_alias_token
            aid = int(p[0])
            row = self.pool.aliases.get(aid)
            self._rows = [row] if row else []
        elif s.startswith("select id, account_id, address::text as address from aliases where lower(address::text)"):
            # _resolve_alias_for_events (new list/events path)
            addr = str(p[0]).lower()
            self._rows = [
                {"id": a["id"], "account_id": a.get("account_id"), "address": a["address"]}
                for a in self.pool.aliases.values()
                if a["address"].lower() == addr
            ]
        elif s.startswith("select id, address::text as address from aliases where lower(address::text)"):
            addr = str(p[0]).lower()
            self._rows = [
                {"id": a["id"], "address": a["address"]}
                for a in self.pool.aliases.values()
                if a["address"].lower() == addr
            ]
        elif s.startswith("select a.id as alias_id, a.address::text as address"):
            # _fetch_message_row (admin detail / html / read); the message must
            # genuinely belong to the queried alias (real association).
            addr, msg_id = str(p[0]).lower(), int(p[1])
            for aid, al in self.pool.aliases.items():
                if al["address"].lower() != addr:
                    continue
                if self.pool.alias_messages.get(msg_id) != aid:
                    continue
                row = self.pool.messages.get(msg_id)
                if row:
                    self._rows = [{**row, "alias_id": aid, "address": al["address"]}]
        elif s.startswith("select count(*) as total_count, coalesce(max(message_id), 0) as max_message_id from alias_messages"):
            # mail_reader.page aggregate (full mailbox, not the page)
            aid = int(p[0])
            ids = [mid for mid, a in self.pool.alias_messages.items() if a == aid]
            self._rows = [{
                "total_count": len(ids),
                "max_message_id": max(ids) if ids else 0,
            }]
        elif s.startswith("select m.id, m.subject"):
            aid = int(p[0])
            ids = [mid for mid, a in self.pool.alias_messages.items() if a == aid]
            rows = []
            for mid in ids:
                row = self.pool.messages.get(mid)
                if not row:
                    continue
                out = dict(row)
                if "count(*) over ()" in s:
                    out["total_count"] = len(ids)
                    out["max_message_id"] = max(ids) if ids else 0
                rows.append(out)
            # Mirror the SQL ordering exactly: internal_date DESC, id DESC.
            rows.sort(key=lambda r: (-int(r["internal_date"]), -int(r["id"])))
            if "count(*) over ()" in s:
                # Legacy no-cursor path: hardcoded LIMIT 200 window query.
                self._rows = rows[:200]
            else:
                # mail_reader.page: keyset WHERE + LIMIT %s (limit + 1).
                if "and (m.internal_date < %s" in s:
                    cursor_date = int(p[1])
                    cursor_id = int(p[3])
                    rows = [
                        r for r in rows
                        if int(r["internal_date"]) < cursor_date
                        or (int(r["internal_date"]) == cursor_date and int(r["id"]) < cursor_id)
                    ]
                self._rows = rows[: int(p[-1])]
        return None

    async def fetchall(self):
        return list(self._rows)

    async def fetchone(self):
        return self._rows[0] if self._rows else None


class ContractConn:
    def __init__(self, pool: "ContractPool"):
        self.pool = pool

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    def cursor(self):
        return ContractCursor(self.pool)

    async def commit(self):
        return None


class ContractPool:
    def __init__(self, messages, aliases=None):
        self.aliases = aliases or {1: {"id": 1, "address": "a@example.test", "account_id": 11}}
        self.messages = {m["id"]: dict(m) for m in messages}
        self.alias_messages = {m["id"]: int(m.get("alias_id", 1)) for m in messages}
        self.executed: list[tuple[str, tuple]] = []

    def connection(self):
        return ContractConn(self)


class ContractReads:
    def __init__(self, read=None):
        self.read = set(read or set())
        self.calls: list[tuple] = []

    async def aget_read_set(self, alias_id=None):
        return self.read

    async def amark_read(self, alias_id, message_ids):
        if isinstance(message_ids, int):
            message_ids = [message_ids]
        self.calls.append(("mark", alias_id, list(message_ids)))

    async def amark_many_read(self, alias_id, message_ids):
        self.calls.append(("mark_many", alias_id, list(message_ids)))


class ContractRouteTestBase(unittest.TestCase):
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

    def admin_list(self, address="a@example.test", **params):
        main_mod.app.dependency_overrides[main_mod.require_admin] = lambda: None
        # Never stringify absent params (e.g. cursor=None would be sent as "None").
        query = {"address": address}
        query.update({k: v for k, v in params.items() if v is not None})
        return self.client.get(f"{main_mod.API_PREFIX}/messages", params=query)


class ListCursorContractTests(ContractRouteTestBase):
    def test_list_without_new_params_keeps_original_fields(self):
        pool = ContractPool([_msg(1), _msg(2), _msg(3)])
        self.set_state(pool, ContractReads())
        resp = self.admin_list()
        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        # Backward compatibility: the original fields must always be present.
        for key in ("alias_id", "address", "messages", "total_count", "max_message_id"):
            self.assertIn(key, data)
        self.assertEqual(data["address"], "a@example.test")
        for msg in data["messages"]:
            for key in ("id", "subject", "from", "received_at", "otp",
                        "content_state", "unread"):
                self.assertIn(key, msg)

    def test_list_orders_by_internal_date_then_id_desc(self):
        # Uncorrelated dates force the tuple ordering (not just id) to be tested:
        # id 3 and id 2 share the same (highest) timestamp -> id 3 first.
        msgs = [
            _msg(1, internal_date=BASE_NS + 100),
            _msg(2, internal_date=BASE_NS + 300),
            _msg(3, internal_date=BASE_NS + 300),
            _msg(4, internal_date=BASE_NS + 200),
        ]
        pool = ContractPool(msgs)
        self.set_state(pool, ContractReads())
        resp = self.admin_list()
        self.assertEqual(resp.status_code, 200)
        ids = [m["id"] for m in resp.json()["messages"]]
        self.assertEqual(ids, [3, 2, 4, 1])

    def test_list_sql_uses_internal_date_id_desc_ordering(self):
        pool = ContractPool([_msg(1), _msg(2)])
        self.set_state(pool, ContractReads())
        self.admin_list()
        message_queries = [
            s for s, _ in pool.executed if s.startswith("select m.id, m.subject")
        ]
        self.assertEqual(len(message_queries), 1)
        self.assertIn("order by m.internal_date desc, m.id desc", message_queries[0])

    def test_total_count_and_max_id_are_full_mailbox_not_page_capped(self):
        msgs = [_msg(i) for i in range(1, 251)]
        pool = ContractPool(msgs)
        self.set_state(pool, ContractReads())
        resp = self.admin_list()
        data = resp.json()
        self.assertEqual(data["total_count"], 250)
        self.assertEqual(data["max_message_id"], 250)
        self.assertEqual(len(data["messages"]), 200)

    def test_next_cursor_contract(self):
        msgs = [_msg(i) for i in range(1, 46)]
        pool = ContractPool(msgs)
        self.set_state(pool, ContractReads())
        first = self.admin_list(limit=5)
        self.assertEqual(first.status_code, 200)
        body = first.json()
        self.assertIn("next_cursor", body)
        self.assertIsInstance(body["next_cursor"], str)
        self.assertEqual(len(body["messages"]), 5)
        self.assertEqual(body["total_count"], 45)
        self.assertEqual(body["max_message_id"], 45)

        ordered = [m["id"] for m in body["messages"]]
        cursor = body["next_cursor"]
        pages = 1
        while cursor is not None:
            body = self.admin_list(limit=5, cursor=cursor).json()
            self.assertIsInstance(body.get("next_cursor"), (str, type(None)))
            self.assertEqual(body["total_count"], 45)
            self.assertEqual(body["max_message_id"], 45)
            ids = [m["id"] for m in body["messages"]]
            self.assertEqual(ids, sorted(ids, reverse=True))
            ordered.extend(ids)
            cursor = body["next_cursor"]
            pages += 1
            self.assertLess(pages, 50, "cursor paging did not terminate")
        # Walked the whole mailbox exactly once, globally ordered, no dupes/gaps.
        self.assertEqual(pages, 9)
        self.assertEqual(ordered, list(range(45, 0, -1)))

        # The paginated path must run aggregate + page in one REPEATABLE READ
        # READ ONLY snapshot transaction.
        sqls = [s for s, _ in pool.executed]
        self.assertTrue(any(
            s.startswith("set transaction isolation level repeatable read, read only")
            for s in sqls
        ))
        self.assertTrue(any(
            s.startswith("select count(*) as total_count, coalesce(max(message_id), 0)")
            for s in sqls
        ))
        self.assertTrue(any(
            s.startswith("set local max_parallel_workers_per_gather")
            for s in sqls
        ))

    def test_cursor_errors_are_400_not_500(self):
        pool = ContractPool([_msg(1), _msg(2), _msg(3)])
        self.set_state(pool, ContractReads())
        for bad in ("not-base64!", "%%%", "a" * 300):
            resp = self.admin_list(limit=5, cursor=bad)
            self.assertEqual(resp.status_code, 400, bad)


class OldApiCompatTests(ContractRouteTestBase):
    def test_detail_keeps_original_fields_and_has_no_html_without_preview(self):
        pool = ContractPool([_msg(1)])
        reads = ContractReads()
        self.set_state(pool, reads)
        main_mod.app.dependency_overrides[main_mod.require_admin] = lambda: None
        with mock.patch.object(main_mod, "parse_eml_file",
                               return_value=("<p>hi</p>", "hi", [])):
            resp = self.client.get(
                f"{main_mod.API_PREFIX}/messages/1",
                params={"address": "a@example.test"},
            )
        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        for key in ("id", "alias_id", "address", "subject", "from", "to",
                    "received_at", "otp", "has_html", "text", "attachments", "html_url"):
            self.assertIn(key, data)
        # Old server returns no inline html; clients fall back to html_url.
        self.assertNotIn("html", data)
        self.assertIn("/html", data["html_url"])

    def test_missing_address_is_422(self):
        pool = ContractPool([_msg(1)])
        self.set_state(pool, ContractReads())
        main_mod.app.dependency_overrides[main_mod.require_admin] = lambda: None
        resp = self.client.get(f"{main_mod.API_PREFIX}/messages")
        self.assertEqual(resp.status_code, 422)


class PermissionContractTests(ContractRouteTestBase):
    def test_public_list_is_scoped_to_token_alias_only(self):
        aliases = {
            1: {"id": 1, "account_id": 11, "address": "a@example.test",
                "api_key_hash": HASH_A, "enabled": True},
            2: {"id": 2, "account_id": 22, "address": "b@example.test",
                "api_key_hash": HASH_B, "enabled": True},
        }
        msgs = [_msg(1, alias_id=1), _msg(2, alias_id=2, subject="Other mailbox")]
        pool = ContractPool(msgs, aliases=aliases)
        self.set_state(pool, ContractReads())
        token = crypto.make_otp_token(KEY, 1, HASH_A)
        resp = self.client.get(
            f"{main_mod.PUBLIC_VIEW_PREFIX}/messages", params={"token": token}
        )
        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        self.assertEqual(data["address"], "a@example.test")
        self.assertEqual([m["id"] for m in data["messages"]], [1])

    def test_public_list_cursor_pages_without_leaking_admin_totals(self):
        aliases = {
            1: {"id": 1, "account_id": 11, "address": "a@example.test",
                "api_key_hash": HASH_A, "enabled": True},
        }
        msgs = [_msg(i) for i in range(1, 26)]
        pool = ContractPool(msgs, aliases=aliases)
        self.set_state(pool, ContractReads())
        token = crypto.make_otp_token(KEY, 1, HASH_A)
        resp = self.client.get(
            f"{main_mod.PUBLIC_VIEW_PREFIX}/messages",
            params={"token": token, "limit": 10},
        )
        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        self.assertEqual(len(data["messages"]), 10)
        self.assertIn("next_cursor", data)
        # Public payload keeps its original shape: no admin totals leak.
        self.assertNotIn("total_count", data)
        self.assertNotIn("alias_id", data)

        seen = set(m["id"] for m in data["messages"])
        cursor = data["next_cursor"]
        pages = 1
        while cursor is not None:
            page = self.client.get(
                f"{main_mod.PUBLIC_VIEW_PREFIX}/messages",
                params={"token": token, "limit": 10, "cursor": cursor},
            ).json()
            self.assertIn("next_cursor", page)
            for m in page["messages"]:
                self.assertNotIn(m["id"], seen)
                seen.add(m["id"])
            cursor = page["next_cursor"]
            pages += 1
            self.assertLess(pages, 20, "public cursor paging did not terminate")
        self.assertEqual(seen, set(range(1, 26)))

    def test_admin_list_is_scoped_to_requested_address_only(self):
        aliases = {
            1: {"id": 1, "address": "a@example.test", "account_id": 11},
            2: {"id": 2, "address": "b@example.test", "account_id": 22},
        }
        msgs = [_msg(1, alias_id=1), _msg(2, alias_id=2)]
        pool = ContractPool(msgs, aliases=aliases)
        self.set_state(pool, ContractReads())
        resp = self.admin_list(address="a@example.test")
        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        self.assertEqual(data["address"], "a@example.test")
        self.assertEqual([m["id"] for m in data["messages"]], [1])

    def test_admin_write_requires_csrf(self):
        # Cross-site / cross-origin writes are rejected before any DB work;
        # the real CSRF guard runs (require_admin_write is intentionally not
        # overridden here).
        pool = ContractPool([_msg(1)])
        self.set_state(pool, ContractReads())
        for headers in (
            {"host": "uapi.example.test", "sec-fetch-site": "cross-site"},
            {"host": "uapi.example.test", "origin": "https://evil.example.test"},
        ):
            with self.subTest(headers=headers):
                resp = self.client.post(
                    f"{main_mod.API_PREFIX}/mark-all-read",
                    params={"address": "a@example.test"},
                    headers=headers,
                )
                self.assertEqual(resp.status_code, 403)


class _EventsRequest:
    """Minimal request for direct route calls (no ASGI server involved)."""

    def __init__(self, app):
        self.app = app
        self.headers = {"cookie": "sid=ok"}
        self.query_params = {"address": "a@example.test"}

    async def is_disconnected(self):
        return False


class PreviewReadEventsContractTests(ContractRouteTestBase):
    def test_preview_param_returns_sanitized_html_and_never_marks_read(self):
        pool = ContractPool([_msg(1)])
        reads = ContractReads()
        self.set_state(pool, reads)
        main_mod.app.dependency_overrides[main_mod.require_admin] = lambda: None
        with mock.patch.object(
            main_mod, "parse_eml_file",
            return_value=("<p onclick=\"x()\">hi</p><script>bad()</script>", "hi", []),
        ):
            resp = self.client.get(
                f"{main_mod.API_PREFIX}/messages/1",
                params={"address": "a@example.test", "preview": 1},
            )
        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        for key in ("id", "alias_id", "address", "subject", "from", "to",
                    "received_at", "otp", "has_html", "text", "attachments",
                    "html", "html_url"):
            self.assertIn(key, data)
        self.assertNotIn("<script", data["html"].lower())
        self.assertNotIn("onclick", data["html"].lower())
        # Prefetch must not mark the message read; only a real open does.
        self.assertFalse(any(c[0] in ("mark", "mark_many") for c in reads.calls))

    def test_read_mark_endpoint_returns_204_and_requires_csrf(self):
        pool = ContractPool([_msg(1)])
        reads = ContractReads()
        self.set_state(pool, reads)
        # Cross-site must be rejected by the existing CSRF guard.
        resp = self.client.post(
            f"{main_mod.API_PREFIX}/messages/1/read",
            params={"address": "a@example.test"},
            headers={"host": "uapi.example.test", "sec-fetch-site": "cross-site"},
        )
        self.assertEqual(resp.status_code, 403)
        main_mod.app.dependency_overrides[main_mod.require_admin_write] = lambda: None
        ok = self.client.post(
            f"{main_mod.API_PREFIX}/messages/1/read",
            params={"address": "a@example.test"},
            headers={"host": "uapi.example.test", "sec-fetch-site": "same-origin"},
        )
        self.assertEqual(ok.status_code, 204)
        self.assertIn(("mark", 1, [1]), reads.calls)
        # A message not owned by the address must 404 (cross-alias protection).
        missing = self.client.post(
            f"{main_mod.API_PREFIX}/messages/999/read",
            params={"address": "a@example.test"},
            headers={"host": "uapi.example.test", "sec-fetch-site": "same-origin"},
        )
        self.assertEqual(missing.status_code, 404)

    def test_admin_events_per_address_streams_ready_and_scopes(self):
        pool = ContractPool([_msg(1)])
        reads = ContractReads()
        self.set_state(pool, reads)
        main_mod.app.dependency_overrides[main_mod.require_admin] = lambda: None

        # Unknown mailbox must 404, not fall back to the global stream.
        missing = self.client.get(
            f"{main_mod.API_PREFIX}/events",
            params={"address": "missing@example.test"},
        )
        self.assertEqual(missing.status_code, 404)

        # TestClient.stream would hang on the infinite SSE: call the route
        # directly and read only the ready frame, then close the generator.
        async def _read_ready():
            resp = await main_mod.stream_events(
                _EventsRequest(main_mod.app), address="a@example.test"
            )
            gen = resp.body_iterator
            try:
                return await asyncio.wait_for(gen.__anext__(), timeout=2.0)
            finally:
                await gen.aclose()

        chunk = asyncio.run(_read_ready())
        self.assertIn("event: ready", chunk)
        self.assertIn('"ok":true', chunk)
        # aclose must have unsubscribed from the simulated EventHub.
        self.assertEqual(main_mod.app.state.event_hub.subscriber_count, 0)


if __name__ == "__main__":
    unittest.main()

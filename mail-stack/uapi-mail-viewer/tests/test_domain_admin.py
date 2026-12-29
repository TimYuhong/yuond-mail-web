import asyncio
import struct
import sys
import unittest
from pathlib import Path
from unittest import mock

import httpx

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app import domain_admin  # noqa: E402
from app.idle_watcher import EventHub, MaddyIdleWatcher  # noqa: E402


def _encode_name(name: str) -> bytes:
    return b"".join(bytes([len(p)]) + p.encode("ascii") for p in name.split(".")) + b"\x00"


def build_mx_response(records, txid: int = 0x1234) -> bytes:
    """Build an RFC1035 response for `example.com` MX with answer-name pointer."""
    question = _encode_name("example.com") + struct.pack("!HH", 15, 1)
    answers = b""
    for prio, exchange_bytes in records:
        rdata = struct.pack("!H", prio) + exchange_bytes
        answers += b"\xc0\x0c" + struct.pack("!HHIH", 15, 1, 300, len(rdata)) + rdata
    header = struct.pack("!HHHHHH", txid, 0x8180, 1, len(records), 0, 0)
    return header + question + answers


class MxParsingTests(unittest.TestCase):
    def test_parse_mx_with_compression_pointer(self):
        compressed_mx = b"\x02mx\xc0\x0c"  # "mx" + pointer to "example.com" at offset 12
        packet = build_mx_response([
            (20, compressed_mx),
            (10, _encode_name("mail.example.org")),
        ])
        records = domain_admin.parse_mx_response(packet)
        self.assertEqual(
            records,
            [
                {"priority": 10, "exchange": "mail.example.org"},
                {"priority": 20, "exchange": "mx.example.com"},
            ],
        )

    def test_build_mx_result_matches_expected_host(self):
        records = [
            {"priority": 10, "exchange": "mail.example.org"},
            {"priority": 20, "exchange": "mx.example.com"},
        ]
        ok = domain_admin.build_mx_result("example.com", "mail.example.org", records)
        self.assertTrue(ok["mx_ok"])
        self.assertEqual(ok["expected"], "mail.example.org")
        self.assertEqual(ok["error"], "")

        bad = domain_admin.build_mx_result("example.com", "mail.example.org", [
            {"priority": 10, "exchange": "mx.other.com."},
        ])
        self.assertFalse(bad["mx_ok"])

    def test_mx_status_classification(self):
        primary = domain_admin.build_mx_result(
            "example.com", "mail.example.org",
            [{"priority": 10, "exchange": "mail.example.org"}],
        )
        self.assertTrue(primary["mx_ok"])
        self.assertEqual(primary["mx_status"], "primary_ok")

        shared = domain_admin.build_mx_result(
            "example.com", "mail.example.org",
            [
                {"priority": 10, "exchange": "mail.example.org"},
                {"priority": 10, "exchange": "mx2.example.com"},
            ],
        )
        self.assertTrue(shared["mx_ok"])
        self.assertEqual(shared["mx_status"], "shared_priority")

        backup = domain_admin.build_mx_result(
            "example.com", "mail.example.org",
            [
                {"priority": 10, "exchange": "mx1.other.com"},
                {"priority": 20, "exchange": "mail.example.org"},
            ],
        )
        self.assertFalse(backup["mx_ok"])
        self.assertEqual(backup["mx_status"], "backup_only")

        no_mx = domain_admin.build_mx_result("example.com", "mail.example.org", [])
        self.assertFalse(no_mx["mx_ok"])
        self.assertEqual(no_mx["mx_status"], "no_mx")

        dns_err = domain_admin.build_mx_result(
            "example.com", "mail.example.org", [], error="timeout"
        )
        self.assertFalse(dns_err["mx_ok"])
        self.assertEqual(dns_err["mx_status"], "dns_error")

    def test_query_packet_is_valid_rfc1035(self):
        q = domain_admin.build_mx_query("example.com", 0xABCD)
        self.assertEqual(struct.unpack("!HHHHHH", q[:12]), (0xABCD, 0x0100, 1, 0, 0, 0))
        self.assertTrue(q.endswith(b"\x07example\x03com\x00" + struct.pack("!HH", 15, 1)))


class ValidateDomainTests(unittest.TestCase):
    def test_valid(self):
        self.assertEqual(domain_admin.validate_domain(" New-Domain.COM "), "new-domain.com")
        self.assertEqual(domain_admin.validate_domain("@example.com"), "example.com")
        self.assertEqual(domain_admin.validate_domain(".example.com."), "example.com")
        self.assertEqual(domain_admin.validate_domain("a.b.c-d.io"), "a.b.c-d.io")

    def test_label_length_max_63_bytes(self):
        ok = "a" * 63 + ".com"
        self.assertEqual(domain_admin.validate_domain(ok), ok)
        with self.assertRaises(ValueError):
            domain_admin.validate_domain("a" * 64 + ".com")

    def test_invalid(self):
        for raw in [
            "",
            "com",
            "a.com;rm -rf /",
            "-flag.com",
            "..com",
            "a..com",
            "a_b.com",
            "a b.com",
            "*.example.com",
            "a" * 250 + ".com",
            None,
        ]:
            with self.subTest(raw=raw):
                with self.assertRaises(ValueError):
                    domain_admin.validate_domain(raw)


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
    def __init__(self):
        self.account_posts = []

    async def get(self, url, headers=None, **kwargs):
        return FakeResponse(200, {"data": {"csrf_token": "csrf"}}, ["csrf_cookie=1"])

    async def post(self, url, json=None, headers=None, **kwargs):
        if url.endswith("/auth/login"):
            return FakeResponse(200, {"data": {"csrf_token": "sess"}}, ["sid=new"])
        if url.endswith("/accounts"):
            self.account_posts.append(json)
            return FakeResponse(201, {"data": {"id": 9, "name": json["name"],
                                               "email": f"custom@{json['email_suffix']}"}})
        raise AssertionError(f"unexpected POST {url}")


class FakeCursor:
    def __init__(self, rows):
        self._all = rows
        self._rows = []

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    async def execute(self, sql, params=None):
        if "FROM aliases" in sql:
            self._rows = [r for r in self._all if r.get("_kind") == "alias_count"]
        else:
            self._rows = [r for r in self._all if "email" in r]
        return None

    async def fetchall(self):
        return list(self._rows)

    async def fetchone(self):
        return self._rows[0] if self._rows else None


class FakeConn:
    def __init__(self, pool):
        self._pool = pool

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    def cursor(self):
        return FakeCursor(self._pool.rows)


class FakePool:
    def __init__(self, rows=None):
        self.rows = rows or []

    def connection(self):
        return FakeConn(self)


def make_watcher(pool, http):
    return MaddyIdleWatcher(
        imap_host="192.0.2.10",
        imap_port=993,
        imap_sni="mail.example.org",
        imap_user="inbox@yuond.test",
        imap_password="relay-secret",
        master_key=None,
        uapi_base_url="http://icloud-api:8080/admin/api/v1",
        uapi_public_host="console.example.org",
        uapi_admin_user="admin",
        uapi_admin_password="pw",
        pg_pool=pool,
        http_client=http,
        event_hub=EventHub(),
    )


class CreateCustomAccountTests(unittest.TestCase):
    def test_existing_account_is_reused_without_http_post(self):
        pool = FakePool([
            {"id": 3, "name": "Example", "email": "custom@example.com"},
        ])
        http = FakeHTTP()
        watcher = make_watcher(pool, http)
        result = asyncio.run(watcher.create_custom_account("example.com", "Example"))
        self.assertEqual(result["id"], 3)
        self.assertTrue(result["already_existed"])
        self.assertEqual(http.account_posts, [])

    def test_creates_custom_account_with_expected_payload(self):
        pool = FakePool([])
        http = FakeHTTP()
        watcher = make_watcher(pool, http)
        result = asyncio.run(watcher.create_custom_account("new.com"))
        self.assertFalse(result["already_existed"])
        self.assertEqual(result["id"], 9)
        self.assertEqual(len(http.account_posts), 1)
        self.assertEqual(
            http.account_posts[0],
            {
                "name": "new.com",
                "mailbox_type": "custom",
                "email_suffix": "new.com",
                "imap_host": "mail.example.org",
                "imap_port": 993,
                "imap_username": "inbox@new.com",
                "imap_password": "relay-secret",
            },
        )


class ZeroIdHTTP(FakeHTTP):
    async def post(self, url, json=None, headers=None, **kwargs):
        if url.endswith("/accounts"):
            self.account_posts.append(json)
            return FakeResponse(201, {"data": {"id": 0, "name": json.get("name", "")}})
        return await super().post(url, json=json, headers=headers, **kwargs)


class CreateCustomAccountValidationTests(unittest.TestCase):
    def test_rejects_disabled_or_non_custom_existing_account(self):
        for row in (
            {"id": 3, "name": "Example", "email": "custom@example.com",
             "enabled": False, "mailbox_type": "custom"},
            {"id": 3, "name": "Example", "email": "custom@example.com",
             "enabled": True, "mailbox_type": "icloud"},
        ):
            pool = FakePool([row])
            http = FakeHTTP()
            watcher = make_watcher(pool, http)
            with self.assertRaises(RuntimeError):
                asyncio.run(watcher.create_custom_domain_account("example.com", "Example"))

    def test_reuses_enabled_custom_account_and_rejects_zero_id(self):
        pool = FakePool([
            {"id": 3, "name": "Example", "email": "custom@example.com",
             "enabled": True, "mailbox_type": "custom"},
        ])
        watcher = make_watcher(pool, FakeHTTP())
        result = asyncio.run(watcher.create_custom_account("example.com", "Example"))
        self.assertEqual(result["id"], 3)
        self.assertTrue(result["already_existed"])

        watcher2 = make_watcher(FakePool([]), ZeroIdHTTP())
        with self.assertRaises(RuntimeError):
            asyncio.run(watcher2.create_custom_account("new.com"))


class FakeWatcher:
    def __init__(self, account=None, mailboxes=None):
        self.account = account or {
            "id": 7,
            "name": "example.com",
            "email": "custom@example.com",
            "already_existed": False,
        }
        self.mailboxes = mailboxes or {}
        self.calls = []

    async def create_custom_account(self, domain, name=""):
        self.calls.append(("create", domain, name))
        return self.account

    async def trigger_discover(self):
        self.calls.append(("discover",))

    def status_dict(self):
        return {"mailboxes": self.mailboxes}


class EndpointHelperMixin:
    def _client(self):
        from fastapi.testclient import TestClient

        from app import main as main_mod

        main_mod.app.dependency_overrides[main_mod.require_admin] = lambda: None
        main_mod.app.dependency_overrides[main_mod.require_admin_write] = lambda: None
        self.addCleanup(main_mod.app.dependency_overrides.clear)
        return main_mod, TestClient(main_mod.app)

    def _set_state(self, main_mod, watcher=None, pool=None):
        main_mod.app.state.idle_watcher = watcher
        main_mod.app.state.pg_pool = pool
        main_mod.app.state.http_client = None
        main_mod.app.state.event_hub = EventHub()
        main_mod.app.state.reads = None


class PostDomainsTests(EndpointHelperMixin, unittest.TestCase):
    def test_create_domain_orchestration(self):
        main_mod, client = self._client()
        watcher = FakeWatcher()
        self._set_state(main_mod, watcher=watcher)

        with mock.patch.object(
            main_mod, "call_maddy_helper",
            return_value={"ok": True, "domain": "example.com", "mailbox": "inbox@example.com"},
        ) as helper_call, mock.patch.object(
            main_mod, "check_mx_records",
            return_value={"domain": "example.com", "expected": "mail.example.org",
                          "records": [{"priority": 10, "exchange": "mail.example.org"}],
                          "mx_ok": True, "error": ""},
        ):
            resp = client.post(
                f"{main_mod.API_PREFIX}/domains",
                json={"domain": " Example.COM ", "name": "My Domain"},
            )

        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        self.assertEqual(data["ok"], True)
        self.assertEqual(data["domain"], "example.com")
        self.assertEqual(data["mailbox"], "inbox@example.com")
        self.assertEqual(data["account_id"], 7)
        self.assertFalse(data["already_existed"])
        self.assertTrue(data["mx_ok"])
        self.assertEqual(len(data["mx_records"]), 1)
        self.assertEqual(resp.headers.get("cache-control"), "no-store")

        args, _kwargs = helper_call.call_args
        self.assertEqual(args[1], {"action": "add_domain", "domain": "example.com"})
        self.assertEqual(
            watcher.calls,
            [("create", "example.com", "My Domain"), ("discover",)],
        )

    def test_existing_account_still_triggers_discover(self):
        main_mod, client = self._client()
        watcher = FakeWatcher(account={
            "id": 7, "name": "example.com", "email": "custom@example.com",
            "already_existed": True,
        })
        self._set_state(main_mod, watcher=watcher)

        with mock.patch.object(
            main_mod, "call_maddy_helper",
            return_value={"ok": True, "domain": "example.com", "mailbox": "inbox@example.com"},
        ), mock.patch.object(
            main_mod, "check_mx_records",
            return_value={"domain": "example.com", "expected": "mail.example.org",
                          "records": [], "mx_ok": False, "error": ""},
        ):
            resp = client.post(f"{main_mod.API_PREFIX}/domains", json={"domain": "example.com"})

        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        self.assertTrue(data["already_existed"])
        self.assertFalse(data["mx_ok"])
        self.assertEqual(data["mx_records"], [])
        self.assertEqual(watcher.calls, [("create", "example.com", ""), ("discover",)])

    def test_helper_failure_blocks_creation(self):
        main_mod, client = self._client()
        watcher = FakeWatcher()
        self._set_state(main_mod, watcher=watcher)

        with mock.patch.object(
            main_mod, "call_maddy_helper",
            return_value={"ok": False, "error": "add-domain script exited 1"},
        ), mock.patch.object(main_mod, "check_mx_records") as mx:
            resp = client.post(f"{main_mod.API_PREFIX}/domains", json={"domain": "example.com"})

        self.assertEqual(resp.status_code, 502)
        self.assertIn("add-domain script exited 1", resp.json()["detail"])
        self.assertEqual(watcher.calls, [])
        mx.assert_not_called()

    def test_invalid_domain_rejected_before_helper(self):
        main_mod, client = self._client()
        self._set_state(main_mod, watcher=FakeWatcher())

        with mock.patch.object(main_mod, "call_maddy_helper") as helper_call:
            resp = client.post(
                f"{main_mod.API_PREFIX}/domains", json={"domain": "a.com;rm -rf /"}
            )

        self.assertEqual(resp.status_code, 400)
        helper_call.assert_not_called()


class PostDomainsStageFlagTests(EndpointHelperMixin, unittest.TestCase):
    def test_idle_trigger_failure_reported_honestly(self):
        class FailingDiscoverWatcher(FakeWatcher):
            async def trigger_discover(self):
                self.calls.append(("discover",))
                raise RuntimeError("discover boom")

        main_mod, client = self._client()
        watcher = FailingDiscoverWatcher()
        self._set_state(main_mod, watcher=watcher)
        with mock.patch.object(
            main_mod, "call_maddy_helper",
            return_value={"ok": True, "domain": "example.com", "mailbox": "inbox@example.com"},
        ), mock.patch.object(
            main_mod, "check_mx_records",
            return_value={"domain": "example.com", "expected": "mail.example.org",
                          "records": [{"priority": 20, "exchange": "mail.example.org"},
                                      {"priority": 10, "exchange": "mx.other.com"}],
                          "mx_ok": False, "mx_status": "backup_only", "error": ""},
        ):
            resp = client.post(f"{main_mod.API_PREFIX}/domains", json={"domain": "example.com"})
        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        self.assertTrue(data["maddy_ok"])
        self.assertTrue(data["account_ok"])
        self.assertFalse(data["idle_triggered"])
        self.assertFalse(data["mx_ok"])
        self.assertEqual(data["mx_status"], "backup_only")

    def test_check_mx_surfaces_mx_status(self):
        main_mod, client = self._client()
        self._set_state(main_mod)
        with mock.patch.object(
            main_mod, "check_mx_records",
            return_value={"domain": "example.com", "expected": "mail.example.org",
                          "records": [{"priority": 10, "exchange": "mail.example.org"}],
                          "mx_ok": True, "mx_status": "primary_ok", "error": ""},
        ):
            resp = client.get(
                f"{main_mod.API_PREFIX}/domains/check-mx", params={"domain": "example.com"}
            )
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.json()["mx_status"], "primary_ok")


class GetDomainsTests(EndpointHelperMixin, unittest.TestCase):
    def test_lists_maddy_and_pg_domains_with_idle_state(self):
        main_mod, client = self._client()
        pool = FakePool([
            {"id": 1, "name": "Example", "email": "custom@example.com", "enabled": True,
             "last_sync_status": "ok", "imap_username": "inbox@example.com"},
            {"id": 2, "name": "iCloud", "email": "u@icloud.com", "enabled": True,
             "last_sync_status": "ok", "imap_username": "u@icloud.com"},
            {"_kind": "alias_count", "domain": "example.com", "c": 3},
        ])
        watcher = FakeWatcher(mailboxes={
            "inbox@example.com": {"host": "mail.example.org", "port": 993, "connected": True,
                                  "account_ids": [1], "last_error": ""},
        })
        self._set_state(main_mod, watcher=watcher, pool=pool)

        with mock.patch.object(
            main_mod, "call_maddy_helper",
            return_value={"ok": True, "domains": ["yuond.test", "example.com"]},
        ):
            resp = client.get(f"{main_mod.API_PREFIX}/domains")

        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        self.assertTrue(data["helper_available"])
        self.assertEqual(data["mail_host"], "mail.example.org")
        by_domain = {d["domain"]: d for d in data["domains"]}
        self.assertEqual(set(by_domain), {"yuond.test", "example.com"})

        ex = by_domain["example.com"]
        self.assertTrue(ex["in_maddy"])
        self.assertEqual(len(ex["accounts"]), 1)
        acct = ex["accounts"][0]
        self.assertEqual(acct["account_id"], 1)
        self.assertEqual(acct["alias_count"], 3)
        self.assertEqual(acct["last_sync_status"], "ok")
        self.assertTrue(acct["enabled"])
        self.assertTrue(ex["idle"]["connected"])

        yd = by_domain["yuond.test"]
        self.assertTrue(yd["in_maddy"])
        self.assertEqual(yd["accounts"], [])
        self.assertFalse(yd["idle"]["connected"])
        # The non-relay iCloud account is not listed as a local domain.
        self.assertNotIn("icloud.com", by_domain)

    def test_helper_unavailable_degrades_to_pg(self):
        main_mod, client = self._client()
        pool = FakePool([
            {"id": 1, "name": "Example", "email": "custom@example.com", "enabled": True,
             "last_sync_status": "ok", "imap_username": "inbox@example.com"},
        ])
        self._set_state(main_mod, watcher=None, pool=pool)

        with mock.patch.object(
            main_mod, "call_maddy_helper", side_effect=FileNotFoundError("no socket")
        ):
            resp = client.get(f"{main_mod.API_PREFIX}/domains")

        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        self.assertFalse(data["helper_available"])
        self.assertEqual([d["domain"] for d in data["domains"]], ["example.com"])
        self.assertFalse(data["domains"][0]["in_maddy"])


class CheckMxEndpointTests(EndpointHelperMixin, unittest.TestCase):
    def test_rejects_invalid_domain(self):
        main_mod, client = self._client()
        self._set_state(main_mod)
        resp = client.get(f"{main_mod.API_PREFIX}/domains/check-mx", params={"domain": "-bad.com"})
        self.assertEqual(resp.status_code, 400)

    def test_returns_mx_result(self):
        main_mod, client = self._client()
        self._set_state(main_mod)
        with mock.patch.object(
            main_mod, "check_mx_records",
            return_value={"domain": "example.com", "expected": "mail.example.org",
                          "records": [{"priority": 10, "exchange": "mail.example.org"}],
                          "mx_ok": True, "error": ""},
        ):
            resp = client.get(
                f"{main_mod.API_PREFIX}/domains/check-mx", params={"domain": "example.com"}
            )
        self.assertEqual(resp.status_code, 200)
        self.assertTrue(resp.json()["mx_ok"])


if __name__ == "__main__":
    unittest.main()

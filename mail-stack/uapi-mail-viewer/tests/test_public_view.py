import base64
import hashlib
import hmac
import json
import secrets
import string
import struct
import sys
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app import crypto  # noqa: E402
from app.public_view import (  # noqa: E402
    render_public_token_entry_page,
    render_public_view_page,
)

KEY = bytes(range(1, 33))
API_KEY_HASH = hashlib.sha256(b"alias-api-key-hash-1").digest()
HASH_A = hashlib.sha256(b"hash-a").digest()
HASH_B = hashlib.sha256(b"hash-b").digest()
HASH_C = hashlib.sha256(b"hash-c").digest()
HASH_WRONG = hashlib.sha256(b"wrong-hash").digest()
ALIAS_ID = 42

_VERSION_CONTEXTS = {
    1: b"icloud-api/direct-link/token/v1",
    2: b"icloud-api/direct-link/token/recent-mail/v2",
    3: b"icloud-api/direct-link/token/otp/v2",
}


def make_token_with_version(master_key, alias_id, api_key_hash, version):
    """Independent reference implementation of icloud-api secure.go direct-link token (32B payload)."""
    key = hmac.new(master_key, b"icloud-api/direct-link/key/v1", hashlib.sha256).digest()
    header = b"dlt" + bytes([version]) + struct.pack(">Q", alias_id)
    mac = hmac.new(key, _VERSION_CONTEXTS[version] + header + api_key_hash, hashlib.sha256).digest()[:20]
    return "icm_" + base64.urlsafe_b64encode(header + mac).decode("ascii").rstrip("=")


class DirectLinkTokenTests(unittest.TestCase):
    def test_make_otp_token_matches_reference_format(self):
        self.assertEqual(
            crypto.DIRECT_LINK_KEY_CONTEXT, b"icloud-api/direct-link/key/v1"
        )
        self.assertEqual(crypto.DIRECT_LINK_MAGIC, b"dlt")
        self.assertEqual(crypto.DIRECT_LINK_PREFIX, "icm_")
        token = crypto.make_otp_token(KEY, ALIAS_ID, API_KEY_HASH)
        self.assertEqual(token, make_token_with_version(KEY, ALIAS_ID, API_KEY_HASH, 3))
        self.assertTrue(token.startswith("icm_"))
        self.assertEqual(len(token), 4 + 43)
        self.assertNotIn("=", token)

        raw = base64.urlsafe_b64decode(token[4:] + "=" * (-len(token[4:]) % 4))
        self.assertEqual(len(raw), 32)
        self.assertEqual(raw[:3], b"dlt")
        self.assertEqual(raw[3], 3)
        self.assertEqual(struct.unpack(">Q", raw[4:12])[0], ALIAS_ID)
        self.assertEqual(len(raw[12:]), 20)

    def test_parse_versions_1_2_3(self):
        for version in (1, 2, 3):
            with self.subTest(version=version):
                token = make_token_with_version(KEY, ALIAS_ID, API_KEY_HASH, version)
                parsed = crypto.parse_direct_link_token(token)
                self.assertIsNotNone(parsed)
                v, aid, mac = parsed
                self.assertEqual(v, version)
                self.assertEqual(aid, ALIAS_ID)
                self.assertEqual(len(mac), 20)

    def test_verify_accepts_each_version_and_checks_binding(self):
        for version in (1, 2, 3):
            token = make_token_with_version(KEY, ALIAS_ID, API_KEY_HASH, version)
            with self.subTest(version=version):
                self.assertTrue(
                    crypto.verify_direct_link_token(KEY, token, ALIAS_ID, API_KEY_HASH)
                )
                self.assertFalse(
                    crypto.verify_direct_link_token(KEY, token, ALIAS_ID + 1, API_KEY_HASH)
                )
                self.assertFalse(
                    crypto.verify_direct_link_token(KEY, token, ALIAS_ID, HASH_WRONG)
                )
                self.assertFalse(
                    crypto.verify_direct_link_token(KEY, token, ALIAS_ID, b"short-hash")
                )
                self.assertFalse(
                    crypto.verify_direct_link_token(bytes(range(33, 65)), token, ALIAS_ID, API_KEY_HASH)
                )

    def test_tampered_mac_or_header_rejected(self):
        token = crypto.make_otp_token(KEY, ALIAS_ID, API_KEY_HASH)
        raw = bytearray(base64.urlsafe_b64decode(token[4:] + "=" * (-len(token[4:]) % 4)))
        for idx in (12, 20, 31):
            tampered = bytearray(raw)
            tampered[idx] ^= 0x01
            bad = "icm_" + base64.urlsafe_b64encode(bytes(tampered)).decode("ascii").rstrip("=")
            with self.subTest(idx=idx):
                self.assertFalse(
                    crypto.verify_direct_link_token(KEY, bad, ALIAS_ID, API_KEY_HASH)
                )

    def test_malformed_tokens_rejected(self):
        valid = crypto.make_otp_token(KEY, ALIAS_ID, API_KEY_HASH)
        raw = bytearray(base64.urlsafe_b64decode(valid[4:] + "=" * (-len(valid[4:]) % 4)))

        bad_magic = bytearray(raw)
        bad_magic[0:3] = b"xxx"
        bad_version = bytearray(raw)
        bad_version[3] = 4
        zero_alias = bytearray(raw)
        zero_alias[4:12] = struct.pack(">Q", 0)

        cases = [
            "",
            "not-a-token",
            valid.replace("icm_", "icx_", 1),
            valid[:-4],
            valid + "AAAA",
            "icm_!!!not-base64!!!",
            "icm_" + base64.urlsafe_b64encode(bytes(bad_magic)).decode().rstrip("="),
            "icm_" + base64.urlsafe_b64encode(bytes(bad_version)).decode().rstrip("="),
            "icm_" + base64.urlsafe_b64encode(bytes(zero_alias)).decode().rstrip("="),
            "icm_" + base64.urlsafe_b64encode(b"dlt" + b"\x03" * 20).decode().rstrip("="),
            None,
        ]
        for token in cases:
            with self.subTest(token=token):
                self.assertIsNone(crypto.parse_direct_link_token(token))
                self.assertFalse(
                    crypto.verify_direct_link_token(KEY, token, ALIAS_ID, API_KEY_HASH)
                )


def _msg_row(msg_id, alias_id, address, subject="Your code", otp="123456"):
    return {
        "id": msg_id,
        "alias_id": alias_id,
        "address": address,
        "subject": subject,
        "from_json": json.dumps([{"name": "Sender", "address": "no-reply@service.com"}]),
        "to_json": json.dumps([{"name": "", "address": address}]),
        "internal_date": 1_700_000_000_000_000_000,
        "content_path": f"box/{msg_id}.eml",
        "content_state": "parsed",
        "otp": otp,
    }


class FakeCursor:
    def __init__(self, pool):
        self._pool = pool
        self._rows = []
        self.last_sql = ""
        self.last_params = None

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    async def execute(self, sql, params=None):
        s = " ".join(sql.lower().split())
        self.last_sql = s
        self.last_params = params
        self._rows = []
        if "from aliases where id = %s" in s:
            row = self._pool.aliases.get(int(params[0]))
            self._rows = [row] if row else []
        elif "from aliases where lower(address::text) = any(%s)" in s:
            wants = {str(x).lower() for x in (params[0] or [])}
            self._rows = [
                a for a in self._pool.aliases.values() if a["address"].lower() in wants
            ]
        elif "from aliases where lower(address::text) = %s" in s:
            want = str(params[0]).lower()
            self._rows = [
                a for a in self._pool.aliases.values() if a["address"].lower() == want
            ]
        elif "from alias_messages" in s:
            if "m.id = %s" in s:
                aid, mid = int(params[0]), int(params[1])
                self._rows = [
                    m for m in self._pool.messages.get(aid, []) if m["id"] == mid
                ]
            else:
                self._rows = list(self._pool.messages.get(int(params[0]), []))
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
        return FakeCursor(self._pool)


class FakePool:
    def __init__(self, aliases, messages=None):
        self.aliases = aliases
        self.messages = messages or {}

    def connection(self):
        return FakeConn(self)


class FakeReads:
    def __init__(self):
        self.short_links = {}
        self._by_alias_key = {}

    def get_read_set(self, alias_id=None):
        return set()

    async def aget_read_set(self, alias_id=None):
        return set()

    async def aget_all_read_pairs(self):
        return set()

    async def aget_read_pairs_for_aliases(self, alias_ids):
        return set()

    async def aget_vault_alias_ids(self, account_id=None):
        return set(getattr(self, "vaulted", set()))

    async def ais_vaulted(self, alias_id):
        return int(alias_id) in getattr(self, "vaulted", set())

    def seed_short_code(self, alias_id, api_key_hash):
        key = (int(alias_id), bytes(api_key_hash).hex())
        code = "".join(secrets.choice(string.ascii_letters + string.digits) for _ in range(10))
        self._by_alias_key[key] = code
        self.short_links[code] = {
            "code": code,
            "alias_id": key[0],
            "api_key_hash_hex": key[1],
            "created_at": 0,
        }
        return code

    async def aget_or_create_short_code(self, alias_id, api_key_hash):
        key = (int(alias_id), bytes(api_key_hash).hex())
        if key in self._by_alias_key:
            return self._by_alias_key[key]
        return self.seed_short_code(alias_id, api_key_hash)

    async def aget_or_create_short_codes_batch(self, items):
        result = {}
        for alias_id, api_key_hash in items:
            result[int(alias_id)] = await self.aget_or_create_short_code(
                alias_id, api_key_hash
            )
        return result

    async def aget_short_link(self, code):
        return self.short_links.get(code)

    async def adelete_short_links_for_alias(self, alias_id):
        removed = 0
        for c in [c for c, v in self.short_links.items() if v["alias_id"] == int(alias_id)]:
            self.short_links.pop(c, None)
            removed += 1
        self._by_alias_key = {
            k: v for k, v in self._by_alias_key.items() if k[0] != int(alias_id)
        }
        return removed


def _make_pool():
    aliases = {
        1: {
            "id": 1,
            "account_id": 11,
            "address": "a@example.com",
            "api_key_hash": HASH_A,
            "enabled": True,
        },
        2: {
            "id": 2,
            "account_id": 22,
            "address": "b@example.com",
            "api_key_hash": HASH_B,
            "enabled": True,
        },
        3: {
            "id": 3,
            "account_id": 33,
            "address": "c@example.com",
            "api_key_hash": HASH_C,
            "enabled": False,
        },
    }
    messages = {
        1: [_msg_row(100, 1, "a@example.com")],
        2: [_msg_row(200, 2, "b@example.com", subject="Other mailbox")],
        3: [_msg_row(300, 3, "c@example.com")],
    }
    return FakePool(aliases, messages)


class PublicApiTestBase(unittest.TestCase):
    def setUp(self):
        from fastapi.testclient import TestClient

        from app import main as main_mod

        self.main_mod = main_mod
        self.pool = _make_pool()
        main_mod.app.state.pg_pool = self.pool
        self.reads = FakeReads()
        main_mod.app.state.reads = self.reads
        main_mod.app.state.master_key = KEY
        main_mod.app.state.event_hub = None
        main_mod.app.state.idle_watcher = None
        main_mod.app.state.http_client = None
        self.client = TestClient(main_mod.app)
        self.addCleanup(main_mod.app.dependency_overrides.clear)

    def token_for(self, alias_id, api_key_hash):
        return crypto.make_otp_token(KEY, alias_id, api_key_hash)


class RequireAliasTokenTests(PublicApiTestBase):
    def _get_messages(self, token):
        return self.client.get(
            f"{self.main_mod.PUBLIC_VIEW_PREFIX}/messages", params={"token": token}
        )

    def test_valid_token_allowed(self):
        token = self.token_for(1, HASH_A)
        resp = self._get_messages(token)
        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        self.assertEqual(data["address"], "a@example.com")
        self.assertEqual(len(data["messages"]), 1)
        self.assertEqual(data["messages"][0]["otp"], "123456")

    def test_invalid_token_rejected(self):
        for token in ("garbage", "icm_bad", "icm_" + "A" * 43, self.token_for(1, HASH_WRONG)):
            with self.subTest(token=token):
                self.assertEqual(self._get_messages(token).status_code, 401)

    def test_disabled_alias_rejected(self):
        token = self.token_for(3, HASH_C)
        self.assertEqual(self._get_messages(token).status_code, 401)

    def test_missing_alias_row_rejected(self):
        token = self.token_for(999, HASH_A)
        self.assertEqual(self._get_messages(token).status_code, 401)

    def test_missing_master_key_rejected(self):
        self.main_mod.app.state.master_key = None
        token = self.token_for(1, HASH_A)
        self.assertEqual(self._get_messages(token).status_code, 401)


class PublicViewIdorTests(PublicApiTestBase):
    def test_detail_of_other_mailbox_is_404(self):
        token_a = self.token_for(1, HASH_A)
        with mock.patch.object(
            self.main_mod, "parse_eml_file", return_value=("<p>hi</p>", "hi", [])
        ):
            resp = self.client.get(
                f"{self.main_mod.PUBLIC_VIEW_PREFIX}/messages/200",
                params={"token": token_a},
            )
        self.assertEqual(resp.status_code, 404)

    def test_html_of_other_mailbox_is_404(self):
        token_a = self.token_for(1, HASH_A)
        with mock.patch.object(
            self.main_mod, "parse_eml_file", return_value=("<p>hi</p>", "hi", [])
        ):
            resp = self.client.get(
                f"{self.main_mod.PUBLIC_VIEW_PREFIX}/messages/200/html",
                params={"token": token_a},
            )
        self.assertEqual(resp.status_code, 404)

    def test_own_detail_and_html_ok(self):
        token_a = self.token_for(1, HASH_A)
        with mock.patch.object(
            self.main_mod, "parse_eml_file", return_value=("<p>Hello</p>", "Hello", [])
        ):
            resp = self.client.get(
                f"{self.main_mod.PUBLIC_VIEW_PREFIX}/messages/100",
                params={"token": token_a},
            )
            self.assertEqual(resp.status_code, 200)
            data = resp.json()
            self.assertEqual(data["address"], "a@example.com")
            self.assertTrue(data["has_html"])
            self.assertIn("/api/v1/view/messages/100/html?token=", data["html_url"])
            self.assertIn(token_a, data["html_url"])

            html_resp = self.client.get(
                f"{self.main_mod.PUBLIC_VIEW_PREFIX}/messages/100/html",
                params={"token": token_a},
            )
        self.assertEqual(html_resp.status_code, 200)
        self.assertEqual(html_resp.headers.get("x-frame-options"), "SAMEORIGIN")
        csp = html_resp.headers.get("content-security-policy", "")
        self.assertIn("sandbox;", csp)
        self.assertIn("script-src 'none'", csp)
        self.assertIn("style-src 'unsafe-inline'", csp)
        self.assertIn("form-action 'none'", csp)
        self.assertIn("frame-ancestors 'self'", csp)
        self.assertEqual(html_resp.headers.get("cache-control"), "no-store")
        self.assertEqual(html_resp.headers.get("x-content-type-options"), "nosniff")
        self.assertEqual(html_resp.headers.get("referrer-policy"), "no-referrer")
        self.assertNotIn("<script", html_resp.text.lower())


class SseIsolationTests(unittest.TestCase):
    def test_only_own_address_or_account_events_pass(self):
        from app.main import _sse_format_alias_event

        other_event = {
            "type": "new_mail",
            "addresses": ["other@example.com"],
            "synced_accounts": [99],
            "ts": 111,
        }
        self.assertIsNone(_sse_format_alias_event(other_event, "a@example.com", 11))

        by_address = {
            "type": "new_mail",
            "addresses": ["A@Example.com", "other@example.com"],
            "synced_accounts": [99],
            "ts": 111,
        }
        frame = _sse_format_alias_event(by_address, "a@example.com", 11)
        self.assertIsNotNone(frame)
        self.assertTrue(frame.startswith("event: new_mail\n"))
        payload = json.loads(frame.split("data: ", 1)[1].strip())
        self.assertEqual(payload, {"type": "new_mail", "ts": 111})
        self.assertNotIn("other@example.com", frame)
        self.assertNotIn("A@Example.com", frame)

        # Non-exact events with explicit addresses must not fan out to other aliases
        # on the same account (no cross-alias storm).
        by_account = {
            "type": "new_mail",
            "addresses": ["x@example.com"],
            "synced_accounts": [11],
            "ts": 222,
        }
        self.assertIsNone(_sse_format_alias_event(by_account, "a@example.com", 11))
        # Only an empty-address legacy event may fall back to account matching.
        legacy = {
            "type": "new_mail",
            "addresses": [],
            "synced_accounts": [11],
            "ts": 223,
        }
        frame2 = _sse_format_alias_event(legacy, "a@example.com", 11)
        self.assertIsNotNone(frame2)
        exact_other = {
            "type": "new_mail",
            "addresses": ["x@example.com"],
            "synced_accounts": [11],
            "exact": True,
            "ts": 224,
        }
        self.assertIsNone(_sse_format_alias_event(exact_other, "a@example.com", 11))
        exact_own = {
            "type": "new_mail",
            "addresses": ["a@example.com"],
            "synced_accounts": [99],
            "exact": True,
            "ts": 225,
        }
        self.assertIsNotNone(_sse_format_alias_event(exact_own, "a@example.com", 11))

        self.assertIsNone(
            _sse_format_alias_event({"type": "other", "addresses": ["a@example.com"]},
                                    "a@example.com", 11)
        )


class PublicViewPageTests(PublicApiTestBase):
    def test_view_page_html(self):
        token = self.token_for(1, HASH_A)
        resp = self.client.get(f"{self.main_mod.PUBLIC_VIEW_PREFIX}", params={"token": token})
        self.assertEqual(resp.status_code, 200)
        self.assertTrue(resp.headers["content-type"].startswith("text/html"))
        self.assertEqual(resp.headers.get("cache-control"), "no-store")
        html = resp.text
        self.assertIn("a@example.com", html)
        self.assertIn("/api/v1/view/events?", html)
        self.assertIn("new EventSource", html)
        self.assertNotIn("原始 JSON", html)
        self.assertNotIn("mode-html", html)
        self.assertNotIn("mode-text", html)
        self.assertNotIn("http://", html)
        self.assertNotIn("https://", html)

    def test_view_page_requires_valid_token(self):
        resp = self.client.get(
            f"{self.main_mod.PUBLIC_VIEW_PREFIX}", params={"token": "icm_bad"}
        )
        self.assertEqual(resp.status_code, 401)

    def test_public_client_silent_refresh_does_not_reopen_unchanged_message(self):
        token = self.token_for(1, HASH_A)
        resp = self.client.get(f"{self.main_mod.PUBLIC_VIEW_PREFIX}", params={"token": token})
        page = resp.text
        self.assertIn("loadingList", page)
        self.assertIn("listReqSeq", page)
        self.assertIn("esDisconnected", page)
        self.assertNotIn("else if (silent && state.selectedId)", page)
        start = page.index("async function loadMessages")
        end = page.index("function scheduleRefresh")
        body = page[start:end]
        self.assertNotIn("openMessage(state.selectedId", body)
        self.assertIn("state.selectedId = null", body)
        self.assertIn("state.messages[0].id", body)
        # Reconnect ready handler performs a one-shot silent catch-up.
        ready_start = page.index('es.addEventListener("ready"')
        ready_end = page.index("es.addEventListener(\"new_mail\"", ready_start)
        self.assertIn("loadMessages(true)", page[ready_start:ready_end])

    def test_render_escapes_address_and_token(self):
        address = '<script>alert(1)</script>@x"y'
        token = 'icm_X"><img src=x onerror=alert(2)>'
        page = render_public_view_page(address, token)
        self.assertNotIn("<script>alert(1)", page)
        self.assertNotIn("<img src=x", page)
        self.assertIn("&lt;script&gt;alert(1)&lt;/script&gt;@x&quot;y", page)
        # JS literal must not break out of the string or the inline <script> block.
        self.assertIn('\\u003cscript>alert(1)', page)
        self.assertIn('\\u003cimg src=x', page)
        self.assertNotIn("</script>@x", page)


class ViewLinkAdminTests(PublicApiTestBase):
    def setUp(self):
        super().setUp()
        self.main_mod.app.dependency_overrides[self.main_mod.require_admin] = lambda: None

    def test_view_link_generates_verifiable_token(self):
        resp = self.client.get(
            f"{self.main_mod.API_PREFIX}/view-link", params={"address": "A@example.com"}
        )
        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        self.assertEqual(data["address"], "a@example.com")
        token = data["view_path"].split("token=", 1)[1]
        self.assertTrue(token.startswith("icm_"))
        self.assertEqual(crypto.parse_direct_link_token(token)[1], 1)
        self.assertTrue(crypto.verify_direct_link_token(KEY, token, 1, HASH_A))
        self.assertEqual(data["json_path"], f"/api/v1/view/messages?token={token}")

        # The generated link actually opens the public view.
        page_resp = self.client.get(f"{self.main_mod.PUBLIC_VIEW_PREFIX}", params={"token": token})
        self.assertEqual(page_resp.status_code, 200)

    def test_view_link_unknown_alias_404(self):
        resp = self.client.get(
            f"{self.main_mod.API_PREFIX}/view-link", params={"address": "nobody@example.com"}
        )
        self.assertEqual(resp.status_code, 404)

    def test_view_link_disabled_alias_409(self):
        resp = self.client.get(
            f"{self.main_mod.API_PREFIX}/view-link", params={"address": "c@example.com"}
        )
        self.assertEqual(resp.status_code, 409)

    def test_public_view_has_no_delete_routes(self):
        token = self.token_for(1, HASH_A)
        for method in ("delete", "put", "patch"):
            resp = getattr(self.client, method)(
                f"{self.main_mod.PUBLIC_VIEW_PREFIX}/messages",
                params={"token": token, "address": "a@example.com"},
            )
            self.assertIn(resp.status_code, (404, 405))


class FakeUpstreamResponse:
    def __init__(self, status_code, payload):
        self.status_code = status_code
        self._payload = payload
        self.text = json.dumps(payload)

    def json(self):
        return self._payload


class FakeUpstreamClient:
    def __init__(self, response):
        self.response = response
        self.calls = []

    async def get(self, url, headers=None, timeout=None):
        self.calls.append({"url": url, "headers": headers, "timeout": timeout})
        return self.response


class ShortLinkClientTests(PublicApiTestBase):
    def setUp(self):
        super().setUp()
        self.code_a = self.reads.seed_short_code(1, HASH_A)
        self.code_b = self.reads.seed_short_code(2, HASH_B)

    def test_view_page_has_no_icm_token_and_uses_short_paths(self):
        resp = self.client.get(f"/html/{self.code_a}")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.headers.get("cache-control"), "no-store")
        page = resp.text
        self.assertIn("a@example.com", page)
        self.assertNotIn("icm_", page)
        self.assertIn(f'var SHORT_CODE = "{self.code_a}"', page)
        self.assertIn('var API_BASE = "/html/" + encodeURIComponent(SHORT_CODE)', page)
        self.assertIn(
            'var EVENTS_PREFIX = "/html/" + encodeURIComponent(SHORT_CODE) + "/events"',
            page,
        )
        self.assertIn('API_BASE + "/messages"', page)
        self.assertNotIn("/api/v1/view", page)

        # Removed /m/{code} and /c/{code} routes return 404.
        self.assertEqual(self.client.get(f"/m/{self.code_a}").status_code, 404)
        self.assertEqual(self.client.get(f"/c/{self.code_a}").status_code, 404)

    def test_messages_list_and_detail_and_html(self):
        list_resp = self.client.get(f"/html/{self.code_a}/messages")
        self.assertEqual(list_resp.status_code, 200)
        data = list_resp.json()
        self.assertEqual(data["address"], "a@example.com")
        self.assertEqual(len(data["messages"]), 1)
        self.assertEqual(data["messages"][0]["otp"], "123456")

        self.assertEqual(self.client.get(f"/m/{self.code_a}/messages").status_code, 404)

        with mock.patch.object(
            self.main_mod, "parse_eml_file", return_value=("<p>Hello</p>", "Hello", [])
        ):
            detail_resp = self.client.get(f"/html/{self.code_a}/messages/100")
            self.assertEqual(detail_resp.status_code, 200)
            detail = detail_resp.json()
            self.assertEqual(detail["address"], "a@example.com")
            self.assertTrue(detail["has_html"])
            self.assertEqual(
                detail["html_url"], f"/html/{self.code_a}/messages/100/html"
            )
            self.assertNotIn("icm_", detail["html_url"])

            html_resp = self.client.get(f"/html/{self.code_a}/messages/100/html")
            self.assertEqual(self.client.get(f"/m/{self.code_a}/messages/100").status_code, 404)
            self.assertEqual(self.client.get(f"/m/{self.code_a}/messages/100/html").status_code, 404)
        self.assertEqual(html_resp.status_code, 200)
        csp = html_resp.headers.get("content-security-policy", "")
        self.assertIn("sandbox allow-popups allow-popups-to-escape-sandbox;", csp)
        self.assertIn("script-src 'none'", csp)
        self.assertEqual(html_resp.headers.get("cache-control"), "no-store")
        self.assertEqual(html_resp.headers.get("x-frame-options"), "SAMEORIGIN")

    def test_cross_alias_idor_blocked(self):
        with mock.patch.object(
            self.main_mod, "parse_eml_file", return_value=("<p>hi</p>", "hi", [])
        ):
            self.assertEqual(
                self.client.get(f"/html/{self.code_a}/messages/200").status_code, 404
            )
            self.assertEqual(
                self.client.get(f"/html/{self.code_a}/messages/200/html").status_code, 404
            )

    def test_disabled_alias_blocked(self):
        code_c = self.reads.seed_short_code(3, HASH_C)
        self.assertEqual(self.client.get(f"/html/{code_c}").status_code, 401)
        self.assertEqual(self.client.get(f"/html/{code_c}/messages").status_code, 401)

    def test_rotated_api_key_hash_revokes_short_code(self):
        self.assertEqual(self.client.get(f"/html/{self.code_a}/messages").status_code, 200)
        self.pool.aliases[1]["api_key_hash"] = hashlib.sha256(b"rotated").digest()
        self.assertEqual(self.client.get(f"/html/{self.code_a}/messages").status_code, 401)
        self.assertEqual(self.client.get(f"/html/{self.code_a}").status_code, 401)
        self.assertEqual(self.client.get(f"/json/{self.code_a}").status_code, 401)

    def test_invalid_or_unknown_short_code_rejected(self):
        for code in ("short", "toolongcode1234567", "bad_code!", "AAAAAAAAAA"):
            with self.subTest(code=code):
                self.assertEqual(self.client.get(f"/html/{code}").status_code, 401)
                self.assertEqual(self.client.get(f"/html/{code}/messages").status_code, 401)
                self.assertEqual(self.client.get(f"/json/{code}").status_code, 401)

    def test_json_route_mints_otp_token_and_relays_json(self):
        payload = {"ok": True, "otp": "654321", "address": "a@example.com"}
        upstream = FakeUpstreamClient(FakeUpstreamResponse(200, payload))
        self.main_mod.app.state.http_client = upstream
        resp = self.client.get(f"/json/{self.code_a}")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.json(), payload)
        self.assertEqual(resp.headers.get("cache-control"), "no-store")
        self.assertEqual(len(upstream.calls), 1)
        call = upstream.calls[0]
        self.assertEqual(call["headers"].get("Accept"), "application/json")
        self.assertTrue(call["url"].startswith("http://"))
        token = call["url"].split("token=", 1)[1]
        token = __import__("urllib.parse", fromlist=["unquote"]).unquote(token)
        self.assertTrue(token.startswith("icm_"))
        self.assertTrue(crypto.verify_direct_link_token(KEY, token, 1, HASH_A))
        self.assertEqual(self.client.get(f"/c/{self.code_a}").status_code, 404)

    def test_json_route_relays_upstream_status(self):
        upstream = FakeUpstreamClient(FakeUpstreamResponse(404, {"error": "not found"}))
        self.main_mod.app.state.http_client = upstream
        resp = self.client.get(f"/json/{self.code_a}")
        self.assertEqual(resp.status_code, 404)
        self.assertEqual(resp.json(), {"error": "not found"})
        self.assertEqual(resp.headers.get("cache-control"), "no-store")

    def test_json_route_upstream_error_502(self):
        class BoomClient:
            async def get(self, *a, **k):
                raise RuntimeError("boom")

        self.main_mod.app.state.http_client = BoomClient()
        self.assertEqual(self.client.get(f"/json/{self.code_a}").status_code, 502)

    def test_json_route_non_json_upstream_hides_raw_body_and_keeps_retry_after(self):
        class RawResponse:
            status_code = 429
            text = "X" * 2500 + " SECRET_UPSTREAM_BODY"
            headers = {"Retry-After": "120"}

            def json(self):
                raise ValueError("not json")

        class RawClient:
            async def get(self, *a, **k):
                return RawResponse()

        self.main_mod.app.state.http_client = RawClient()
        resp = self.client.get(f"/json/{self.code_a}")
        self.assertEqual(resp.status_code, 429)
        self.assertEqual(resp.json(), {"detail": "upstream error"})
        self.assertEqual(resp.headers.get("retry-after"), "120")
        self.assertEqual(resp.headers.get("cache-control"), "no-store")
        self.assertNotIn("SECRET_UPSTREAM_BODY", resp.text)
        self.assertLess(len(resp.text), 200)

    def test_json_route_non_json_ok_status_maps_to_502(self):
        class RawResponse:
            status_code = 200
            text = "<html>oops SECRET</html>"
            headers = {}

            def json(self):
                raise ValueError("not json")

        class RawClient:
            async def get(self, *a, **k):
                return RawResponse()

        self.main_mod.app.state.http_client = RawClient()
        resp = self.client.get(f"/json/{self.code_a}")
        self.assertEqual(resp.status_code, 502)
        self.assertEqual(resp.json(), {"detail": "upstream error"})
        self.assertNotIn("SECRET", resp.text)

    def test_json_route_logs_masked_short_code_on_proxy_failure(self):
        code = self.code_a

        class BoomClient:
            async def get(self, *a, **k):
                raise RuntimeError("boom")

        self.main_mod.app.state.http_client = BoomClient()
        with mock.patch.object(self.main_mod.logger, "warning") as warn:
            resp = self.client.get(f"/json/{code}")
        self.assertEqual(resp.status_code, 502)
        logged = " ".join(str(x) for x in warn.call_args[0])
        self.assertIn(f"{code[:3]}***", logged)
        self.assertNotIn(code, logged)

    def test_json_route_missing_master_key_503(self):
        self.main_mod.app.state.master_key = None
        self.assertEqual(self.client.get(f"/json/{self.code_a}").status_code, 503)


class ShortViewLinkAdminTests(PublicApiTestBase):
    def setUp(self):
        super().setUp()
        self.main_mod.app.dependency_overrides[self.main_mod.require_admin] = lambda: None

    def test_view_link_returns_short_and_legacy_fields(self):
        with mock.patch.object(self.main_mod, "PUBLIC_SHORT_ORIGIN", "https://links.example.org/"):
            resp = self.client.get(
                f"{self.main_mod.API_PREFIX}/view-link", params={"address": "a@example.com"}
            )
        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        code = data["short_code"]
        self.assertRegex(code, r"^[A-Za-z0-9]{10}$")
        self.assertIn("view_path", data)
        self.assertIn("json_path", data)
        self.assertEqual(data["short_view_path"], f"/html/{code}")
        self.assertEqual(data["short_otp_path"], f"/json/{code}")
        self.assertEqual(data["short_view_url"], f"https://links.example.org/html/{code}")
        self.assertEqual(data["short_otp_url"], f"https://links.example.org/json/{code}")

        # Short code is persisted and idempotent across repeated requests.
        resp2 = self.client.get(
            f"{self.main_mod.API_PREFIX}/view-link", params={"address": "a@example.com"}
        )
        self.assertEqual(resp2.json()["short_code"], code)
        self.assertEqual(self.client.get(f"/html/{code}").status_code, 200)
        self.assertEqual(self.client.get(f"/m/{code}").status_code, 404)
        with mock.patch.object(
            self.main_mod, "parse_eml_file", return_value=("<p>hi</p>", "hi", [])
        ):
            detail = self.client.get(f"/html/{code}/messages/100")
            self.assertEqual(detail.status_code, 200)
            self.assertEqual(detail.json()["html_url"], f"/html/{code}/messages/100/html")

    def test_view_link_without_origin_uses_relative_urls(self):
        with mock.patch.object(self.main_mod, "PUBLIC_SHORT_ORIGIN", ""):
            resp = self.client.get(
                f"{self.main_mod.API_PREFIX}/view-link", params={"address": "a@example.com"}
            )
        data = resp.json()
        self.assertTrue(data["short_view_url"].startswith("/html/"))
        self.assertTrue(data["short_otp_url"].startswith("/json/"))


class ShortEntryPageTests(PublicApiTestBase):
    def test_root_and_short_entry_pages(self):
        for path in ("/", "/html"):
            with self.subTest(path=path):
                resp = self.client.get(path)
                self.assertEqual(resp.status_code, 200)
                self.assertEqual(resp.headers.get("cache-control"), "no-store")
                body = resp.text
                self.assertIn("icm_", body)
                self.assertIn("/html/", body)
                self.assertIn("(?:html|json)", body)
        self.assertEqual(self.client.get("/m").status_code, 404)


class PublicViewSourceHygieneTests(unittest.TestCase):
    def test_public_view_compiles_without_syntax_warning_and_handles_revoked(self):
        import warnings

        path = Path(__file__).resolve().parents[1] / "app" / "public_view.py"
        source = path.read_text(encoding="utf-8")
        with warnings.catch_warnings():
            warnings.simplefilter("error", SyntaxWarning)
            compile(source, str(path), "exec")
        self.assertIn('addEventListener("revoked"', source)
        self.assertIn("if (state.revoked)", source)
        page = render_public_view_page("a@example.com", short_code="Abcdef1234")
        self.assertIn('addEventListener("revoked"', page)
        self.assertIn('if (state.revoked)', page)
        entry = render_public_token_entry_page()
        self.assertIn(
            r"var shortUrl = raw.match(/\/(?:html|json)\/([A-Za-z0-9]{8,16})(?:[?#\/]|$)/);",
            entry,
        )
        self.assertIn('location.href = "/html/" + encodeURIComponent(shortUrl[1])', entry)
        self.assertIn('location.href = "/html/" + encodeURIComponent(raw)', entry)


class ShortLinksBatchTests(PublicApiTestBase):
    def setUp(self):
        super().setUp()
        self.main_mod.app.dependency_overrides[self.main_mod.require_admin_write] = lambda: None

    def test_batch_short_links_returns_only_enabled_aliases(self):
        with mock.patch.object(self.main_mod, "PUBLIC_SHORT_ORIGIN", "https://links.example.org"):
            resp = self.client.post(
                f"{self.main_mod.API_PREFIX}/short-links/batch",
                json={"addresses": ["A@example.com", "c@example.com", "nobody@example.com"]},
            )
        self.assertEqual(resp.status_code, 200)
        items = resp.json()["items"]
        self.assertIn("a@example.com", items)
        self.assertNotIn("c@example.com", items)
        self.assertNotIn("nobody@example.com", items)
        code = items["a@example.com"]["short_code"]
        self.assertEqual(items["a@example.com"]["short_otp_path"], f"/json/{code}")
        self.assertEqual(items["a@example.com"]["short_view_path"], f"/html/{code}")
        self.assertEqual(items["a@example.com"]["short_otp_url"], f"https://links.example.org/json/{code}")
        self.assertEqual(items["a@example.com"]["short_view_url"], f"https://links.example.org/html/{code}")


if __name__ == "__main__":
    unittest.main()

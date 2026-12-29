import sys
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app import otp_fast  # noqa: E402
from app.public_view import render_public_view_page  # noqa: E402


class OtpFastSanitizeTests(unittest.IsolatedAsyncioTestCase):
    async def test_v2_list_and_non_dict_pass_through_without_fallback(self):
        req = object()
        fallback = mock.AsyncMock(side_effect=AssertionError("fallback must not be called"))

        for payload in (
            [{"otp": "654321", "time": "2026-12-21T08:00:00Z"}],
            [],
            None,
        ):
            with self.subTest(payload=payload):
                res = await otp_fast.sanitize(req, 1, payload, fallback)
                self.assertIs(res, payload)
        fallback.assert_not_called()

    async def test_empty_missing_or_blank_code_fast_returns_without_fallback(self):
        req = object()
        fallback = mock.AsyncMock(side_effect=AssertionError("fallback must not be called"))

        for payload in (
            {},
            {"code": None, "mail": None},
            {"code": ""},
            {"code": "   \t\n"},
            {"ok": True, "otp": "123456", "address": "user@example.test"},
        ):
            with self.subTest(payload=payload):
                res = await otp_fast.sanitize(req, 1, payload, fallback)
                self.assertIs(res, payload)
        fallback.assert_not_called()

    async def test_non_empty_code_delegates_to_fallback_without_cross_request_cache(self):
        req = object()
        first_body = {"code": "123456", "mail": {"subject": "Code 1"}}
        second_body = {"code": "654321", "mail": {"subject": "Code 2"}}
        fallback = mock.AsyncMock(side_effect=[{"code": "123456"}, {"code": None, "mail": None}])

        res1 = await otp_fast.sanitize(req, 42, first_body, fallback)
        res2 = await otp_fast.sanitize(req, 42, second_body, fallback)

        self.assertEqual(res1, {"code": "123456"})
        self.assertEqual(res2, {"code": None, "mail": None})
        self.assertEqual(
            fallback.await_args_list,
            [
                mock.call(req, 42, first_body),
                mock.call(req, 42, second_body),
            ],
        )


class PublicViewContractTests(unittest.TestCase):
    def test_public_view_pagination_preview_sse_and_revoke_contract(self):
        page = render_public_view_page("user@example.test", short_code="Abcd1234Ef")
        self.assertIn("加载更多", page)
        self.assertIn("PAGE_LIMIT = 20", page)
        self.assertIn("DETAIL_CACHE_TTL_MS = 5 * 60 * 1000", page)
        self.assertIn("MAX_DETAIL_CACHE_BYTES = 32 * 1024 * 1024", page)
        self.assertIn("next_cursor", page)
        self.assertIn("?preview=1", page)
        self.assertIn('addEventListener("mailbox_changed"', page)
        self.assertIn('addEventListener("new_mail"', page)
        self.assertIn('addEventListener("revoked"', page)
        self.assertIn('addEventListener("pagehide"', page)
        self.assertIn('addEventListener("pageshow"', page)
        self.assertIn("ev.persisted", page)
        self.assertIn("clearSensitiveState", page)
        self.assertIn("clearReaderView", page)
        self.assertIn("abortAllInflight", page)
        self.assertIn('sandbox="allow-popups allow-popups-to-escape-sandbox"', page)
        self.assertNotIn("http://", page)
        self.assertNotIn("https://", page)
        self.assertNotIn("localStorage", page)
        self.assertNotIn("sessionStorage", page)


if __name__ == "__main__":
    unittest.main()

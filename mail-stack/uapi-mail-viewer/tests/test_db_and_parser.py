import asyncio
import os
import shutil
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app.db import ReadStateStore  # noqa: E402
from app import mail_parser  # noqa: E402
from app.mail_parser import (  # noqa: E402
    _estimate_attachment_size,
    build_safe_html_document,
    clean_otp,
    parse_eml_file,
    sanitize_email_html,
)


class ReadStateStoreTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="reads-test-")
        self.db_path = os.path.join(self.tmp, "nested", "reads.db")
        self.store = ReadStateStore(self.db_path)

    def tearDown(self):
        try:
            self.store.close()
        finally:
            shutil.rmtree(self.tmp, ignore_errors=True)

    def test_concurrent_read_write_consistency(self):
        errors: list[Exception] = []

        def worker(i: int):
            try:
                self.store.mark_read(i, list(range(1, 21)))
                self.assertEqual(len(self.store.get_read_set(i)), 20)
                self.store.unmark_read(i, 1)
                self.store.unmark_read(i, 2)
                all_reads = self.store.get_read_set()
                self.assertIn((i, 3), all_reads)
                if i % 2 == 0:
                    self.store.clear_alias(i)
            except Exception as exc:  # pragma: no cover - reported below
                errors.append(exc)

        threads = [threading.Thread(target=worker, args=(i,)) for i in range(50)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=30)
            self.assertFalse(t.is_alive())

        self.assertEqual(errors, [])
        final = self.store.get_read_set()
        expected = {(i, mid) for i in range(50) if i % 2 == 1 for mid in range(3, 21)}
        self.assertEqual(final, expected)

        self.store.close()
        self.store.close()  # idempotent


class ReadStateStoreAsyncTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tmp = tempfile.mkdtemp(prefix="reads-async-test-")
        self.db_path = os.path.join(self.tmp, "reads.db")
        self.store = ReadStateStore(self.db_path)

    async def asyncTearDown(self):
        try:
            await asyncio.to_thread(self.store.close)
        finally:
            shutil.rmtree(self.tmp, ignore_errors=True)

    async def test_async_executor_methods(self):
        await self.store.amark_read(1, [10, 11])
        self.assertEqual(await self.store.aget_read_set(1), {10, 11})
        await self.store.amark_many_read(2, [20])
        self.assertEqual(await self.store.aget_all_read_pairs(), {(1, 10), (1, 11), (2, 20)})
        self.assertEqual(await self.store.acount(), 3)
        self.assertEqual(await self.store.acount(1), 2)
        await self.store.adelete_message(1, 10)
        self.assertEqual(await self.store.aget_read_set(1), {11})
        await self.store.adelete_messages(1, [11])
        self.assertEqual(await self.store.aget_read_set(1), set())
        await self.store.abootstrap_from_pairs([(3, 30), (3, 31)])
        self.assertEqual(await self.store.aget_read_set(3), {30, 31})
        await self.store.adelete_alias(3)
        self.assertEqual(await self.store.aget_read_set(3), set())
        self.assertTrue(await self.store.ais_seeded())

    async def test_write_transaction_rolls_back_on_error(self):
        real_conn = self.store._conn
        state = {"rollbacks": 0, "commit_attempts": 0}

        class FailingConn:
            def __init__(self, wrapped):
                self._wrapped = wrapped

            def executemany(self, *args, **kwargs):
                raise RuntimeError("disk full")

            def execute(self, *args, **kwargs):
                return self._wrapped.execute(*args, **kwargs)

            def commit(self):
                state["commit_attempts"] += 1
                return self._wrapped.commit()

            def rollback(self):
                state["rollbacks"] += 1
                return self._wrapped.rollback()

            def close(self):
                return self._wrapped.close()

            def __getattr__(self, name):
                return getattr(self._wrapped, name)

        self.store._conn = FailingConn(real_conn)
        try:
            with self.assertRaises(RuntimeError):
                self.store.mark_read(1, [1, 2])
            self.assertEqual(state["rollbacks"], 1)
            self.assertEqual(state["commit_attempts"], 0)
            self.store._conn = real_conn
            self.assertEqual(self.store.get_read_set(1), set())
        finally:
            self.store._conn = real_conn

    async def test_short_links_async_roundtrip(self):
        code = await self.store.aget_or_create_short_code(7, b"\x01\x02\xff")
        self.assertRegex(code, r"^[A-Za-z0-9]{10}$")
        rec = await self.store.aget_short_link(code)
        self.assertEqual(rec["alias_id"], 7)
        self.assertEqual(rec["api_key_hash_hex"], "0102ff")
        self.assertEqual(rec["code"], code)
        self.assertIsInstance(rec["created_at"], int)
        self.assertIsNone(await self.store.aget_short_link("bad!"))
        self.assertIsNone(await self.store.aget_short_link("short"))
        self.assertIsNone(await self.store.aget_short_link("A" * 17))
        self.assertEqual(await self.store.adelete_short_links_for_alias(7), 1)
        self.assertIsNone(await self.store.aget_short_link(code))


class ShortLinkStoreTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="short-links-test-")
        self.store = ReadStateStore(os.path.join(self.tmp, "reads.db"))

    def tearDown(self):
        try:
            self.store.close()
        finally:
            shutil.rmtree(self.tmp, ignore_errors=True)

    def test_code_is_10_char_base62_and_idempotent(self):
        code = self.store.get_or_create_short_code(1, b"hash-one")
        self.assertRegex(code, r"^[A-Za-z0-9]{10}$")
        self.assertEqual(self.store.get_or_create_short_code(1, b"hash-one"), code)
        # Different alias or rotated key gets a different code.
        other_alias = self.store.get_or_create_short_code(2, b"hash-one")
        self.assertRegex(other_alias, r"^[A-Za-z0-9]{10}$")
        self.assertNotEqual(other_alias, code)
        rotated = self.store.get_or_create_short_code(1, b"hash-two")
        self.assertRegex(rotated, r"^[A-Za-z0-9]{10}$")
        self.assertNotEqual(rotated, code)
        self.assertEqual(self.store.get_or_create_short_code(1, b"hash-two"), rotated)

    def test_get_short_link_validates_format(self):
        for bad in ("", "abc", "short", "A" * 17, "bad_code!", "bad/code!"):
            with self.subTest(bad=bad):
                self.assertIsNone(self.store.get_short_link(bad))
        self.assertIsNone(self.store.get_short_link("AAAAAAAAAA"))

    def test_delete_short_links_for_alias(self):
        c1 = self.store.get_or_create_short_code(5, b"k1")
        c2 = self.store.get_or_create_short_code(5, b"k2")
        c3 = self.store.get_or_create_short_code(6, b"k1")
        self.assertEqual(self.store.delete_short_links_for_alias(5), 2)
        self.assertIsNone(self.store.get_short_link(c1))
        self.assertIsNone(self.store.get_short_link(c2))
        self.assertIsNotNone(self.store.get_short_link(c3))
        self.assertEqual(self.store.delete_short_links_for_alias(5), 0)

    def test_primary_key_collision_retries(self):
        chars = iter("A" * 20 + "B" * 10)
        with mock.patch("app.db.secrets.choice", side_effect=lambda _alphabet: next(chars)):
            existing = self.store.get_or_create_short_code(1, b"k1")
            self.assertEqual(existing, "AAAAAAAAAA")
            retried = self.store.get_or_create_short_code(2, b"k2")
            self.assertEqual(retried, "BBBBBBBBBB")
        self.assertIsNotNone(self.store.get_short_link(existing))
        self.assertIsNotNone(self.store.get_short_link(retried))


class HtmlSanitizerTests(unittest.TestCase):
    def test_strips_dangerous_elements_handlers_and_urls(self):
        malicious = (
            '<html><head><meta charset="latin-1"><script>alert(1)</script></head>'
            '<body><p style="color:red">Hello</p>'
            '<img src="data:image/png;base64,AAAA" onerror="alert(2)">'
            '<img src="data:text/html,<script>x</script>">'
            '<a href="javascript:alert(3)" onclick="x()">bad link</a>'
            '<a href="  java\nscript:alert(4)">split</a>'
            '<a href="https://example.com/ok" style="font-weight:bold">ok link</a>'
            '<iframe src="https://evil.test">inner iframe</iframe>'
            '<object data="x">obj</object><embed src="y">'
            '<applet code="z">app</applet>'
            '<form action="https://evil.test"><input name="q"></form>'
            '<div srcdoc="<script>bad</script>">safe div</div>'
            '<table><tr><td>cell</td></tr></table>'
            '</body></html>'
        )
        sanitized = sanitize_email_html(malicious)
        doc = build_safe_html_document(malicious, "fallback")
        for bad in (
            "<script", "alert(1)", "onerror", "onclick", "javascript:", "vbscript:",
            "inner iframe", "<iframe", "<object", "<embed", "<applet", "<form",
            "srcdoc", "data:text/html", "inner iframe", "<meta charset=\"latin-1\">",
        ):
            self.assertNotIn(bad, sanitized, f"unexpected {bad!r} in sanitized output")
        self.assertIn('<p style="color:red">Hello</p>', sanitized)
        self.assertIn("data:image/png;base64,AAAA", sanitized)
        self.assertIn("https://example.com/ok", sanitized)
        self.assertIn("ok link", sanitized)
        self.assertIn("<table><tr><td>cell</td></tr></table>", sanitized)
        self.assertIn("safe div", sanitized)
        self.assertIn('<base target="_blank">', doc)
        self.assertIn('<meta charset="utf-8">', doc)
        self.assertNotIn("javascript:", doc)
        self.assertNotIn("onerror", doc)

    def test_plain_text_fallback_escapes_html(self):
        doc = build_safe_html_document("", "<script>alert(1)</script>")
        self.assertNotIn("<script>", doc)
        self.assertIn("&lt;script&gt;", doc)


class MimeParsingTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="mime-test-")
        mail_parser.clear_parse_cache()

    def tearDown(self):
        mail_parser.clear_parse_cache()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _write(self, name: str, content: bytes) -> str:
        path = os.path.join(self.tmp, name)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "wb") as fh:
            fh.write(content)
        return path

    def test_attachment_size_estimate_avoids_decode(self):
        class FakePart:
            def get_payload(self, decode=False):
                if decode:
                    raise AssertionError("must not decode full attachment payload")
                return "A" * 4000

            def get(self, name):
                return "base64" if name == "Content-Transfer-Encoding" else None

        self.assertEqual(_estimate_attachment_size(FakePart()), 3000)

        class PlainPart:
            def get_payload(self, decode=False):
                if decode:
                    raise AssertionError("must not decode")
                return "hello"

            def get(self, name):
                return "7bit"

        self.assertEqual(_estimate_attachment_size(PlainPart()), 5)

    def test_parse_eml_attachment_size_without_decode_and_cache_hit(self):
        raw = (
            b"From: a@example.com\r\nTo: b@example.com\r\n"
            b"Subject: Test\r\nMIME-Version: 1.0\r\n"
            b"Content-Type: multipart/mixed; boundary=\"BOUND\"\r\n\r\n"
            b"--BOUND\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nHello body\r\n"
            b"--BOUND\r\nContent-Type: application/octet-stream\r\n"
            b"Content-Disposition: attachment; filename=\"blob.bin\"\r\n"
            b"Content-Transfer-Encoding: base64\r\n\r\n"
            b"QUJDREVGR0g=\r\n--BOUND--\r\n"
        )
        self._write("box/1.eml", raw)
        calls = {"n": 0}
        real = mail_parser._parse_eml_file_uncached

        def counting(full):
            calls["n"] += 1
            return real(full)

        with mock.patch.object(mail_parser, "_parse_eml_file_uncached", side_effect=counting):
            html1, text1, atts1 = parse_eml_file(self.tmp, "box/1.eml")
            html2, text2, atts2 = parse_eml_file(self.tmp, "box/1.eml")
        self.assertEqual(calls["n"], 1)
        self.assertEqual(text1, "Hello body")
        self.assertEqual(text1, text2)
        self.assertEqual(len(atts1), 1)
        self.assertEqual(atts1[0]["filename"], "blob.bin")
        self.assertEqual(atts1[0]["size"], len("QUJDREVGR0g=") * 3 // 4)
        self.assertEqual(atts1, atts2)

    def test_concurrent_parse_single_flight(self):
        raw = (
            b"From: a@example.com\r\nSubject: Slow\r\nMIME-Version: 1.0\r\n"
            b"Content-Type: text/plain; charset=utf-8\r\n\r\nSlow body\r\n"
        )
        self._write("box/slow.eml", raw)
        calls = {"n": 0}
        real = mail_parser._parse_eml_file_uncached

        def slow_counting(full):
            calls["n"] += 1
            time.sleep(0.15)
            return real(full)

        results = []
        errors = []

        def worker():
            try:
                results.append(parse_eml_file(self.tmp, "box/slow.eml"))
            except Exception as exc:  # pragma: no cover
                errors.append(exc)

        with mock.patch.object(mail_parser, "_parse_eml_file_uncached", side_effect=slow_counting):
            threads = [threading.Thread(target=worker) for _ in range(4)]
            for t in threads:
                t.start()
            for t in threads:
                t.join(timeout=10)
        self.assertEqual(errors, [])
        self.assertEqual(calls["n"], 1)
        self.assertEqual(len(results), 4)
        self.assertTrue(all(r[1] == "Slow body" for r in results))

    def test_unknown_charset_falls_back_to_utf8(self):
        body = "验证码 739201".encode("utf-8")
        import base64 as _b64
        raw = (
            b"From: a@example.com\r\nSubject: Charset\r\nMIME-Version: 1.0\r\n"
            b"Content-Type: text/plain; charset=x-does-not-exist\r\n"
            b"Content-Transfer-Encoding: base64\r\n\r\n"
            + _b64.encodebytes(body)
        )
        self._write("box/charset.eml", raw)
        html, text, atts = parse_eml_file(self.tmp, "box/charset.eml")
        self.assertEqual(html, "")
        self.assertIn("验证码", text)
        self.assertIn("739201", text)
        self.assertEqual(atts, [])

    def test_non_multipart_non_text_payload_is_safe(self):
        import base64 as _b64
        raw = (
            b"From: a@example.com\r\nSubject: Binary\r\nMIME-Version: 1.0\r\n"
            b"Content-Type: application/octet-stream\r\n"
            b"Content-Transfer-Encoding: base64\r\n\r\n"
            + _b64.encodebytes(b"\x00\x01binary")
        )
        self._write("box/bin.eml", raw)
        html, text, atts = parse_eml_file(self.tmp, "box/bin.eml")
        self.assertIsInstance(html, str)
        self.assertIsInstance(text, str)
        self.assertEqual(len(atts), 1)

    def test_message_rfc822_attachment_not_descended(self):
        raw = (
            b"From: a@example.com\r\nSubject: Nested\r\nMIME-Version: 1.0\r\n"
            b"Content-Type: multipart/mixed; boundary=\"B\"\r\n\r\n"
            b"--B\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nTOP BODY\r\n"
            b"--B\r\nContent-Type: message/rfc822\r\n"
            b"Content-Disposition: attachment; filename=\"forwarded.eml\"\r\n\r\n"
            b"From: inner@example.com\r\nSubject: Inner\r\n"
            b"Content-Type: text/plain; charset=utf-8\r\n\r\nINNER BODY\r\n"
            b"--B--\r\n"
        )
        self._write("box/nested.eml", raw)
        html, text, atts = parse_eml_file(self.tmp, "box/nested.eml")
        self.assertEqual(text, "TOP BODY")
        self.assertNotIn("INNER BODY", text)
        self.assertEqual(len(atts), 1)
        self.assertEqual(atts[0]["content_type"], "message/rfc822")


class CleanOtpTests(unittest.TestCase):
    def test_meta_traditional_chinese_html_uses_visible_confirmation_code(self):
        subject = "確認你的新 Meta 帳號的電子郵件地址"
        html = (
            '<p>請輸入以下確認碼，為你的新帳號確認電子郵件地址。</p>'
            '<div>確認碼</div><div style="color:#123456"><b>046281</b></div>'
            '<a href="https://example.test/?id=789012">說明</a>'
            '<footer>Sample City, CA 94025</footer>'
        )
        for raw in ("", "046281", "94025", "123456", "789012"):
            with self.subTest(raw=raw):
                self.assertEqual(clean_otp(raw, subject, html_body=html), "046281")

    def test_traditional_chinese_labels_in_subject_and_body(self):
        for label in ("驗證碼", "驗證代碼", "確認代碼", "認證碼", "校驗碼", "登入碼",
                      "登入代碼", "登錄碼", "安全碼", "動態碼", "一次性密碼", "臨時代碼"):
            with self.subTest(label=label):
                self.assertEqual(clean_otp("", f"你的{label}為：０１２３４５"), "012345")
                self.assertEqual(clean_otp("", "通知", f"{label}\n032179，請勿外洩"), "032179")
                self.assertEqual(clean_otp("032179", f"你的{label}", "032179"), "032179")
        self.assertEqual(clean_otp("", "073814 是您的登入驗證碼"), "073814")
        self.assertEqual(clean_otp("", "驗證碼：2026"), "2026")
        self.assertEqual(clean_otp("", "確認你的電子郵件地址",
                                   html_body="<p>確認碼&nbsp;：&nbsp;<b>000053</b></p>"), "000053")

    def test_traditional_chinese_does_not_recover_unrelated_numbers(self):
        for raw, body in (
            ("482913", "確認訂單，訂單編號：482913"),
            ("482913", "驗證碼已失效，訂單編號：482913"),
            ("2026", "確認碼：2026-12-27"),
            ("2026", "確認碼：2026年12月27日"),
            ("94025", "確認碼已過期。Sample City, CA 94025"),
            ("123456", '<p style="color:#123456">確認碼</p>'),
            ("456789", '<a href="https://example.test/456789">確認電子郵件</a>'),
            ("", "<style>/* 驗證碼：123456 */</style>請按連結確認帳號"),
            ("", "驗證碼：123456789"),
            ("", "確認碼：123456AB"),
            ("", "請輸入驗證碼。此連結將於 10 分鐘後失效。郵遞區號：123456"),
        ):
            with self.subTest(body=body):
                self.assertEqual(clean_otp(raw, "確認你的電子郵件地址", html_body=body), "")

    def test_expiring_link_and_postal_numbers_are_not_codes(self):
        subject = "Your secure link is here"
        html = (
            "<a>Sign in</a> This link expires in 10 minutes."
            "<footer>PMB&nbsp;85314, Sample City, CA 95320</footer>"
        )
        for number in ("85314", "95320"):
            with self.subTest(number=number):
                self.assertEqual(clean_otp(number, subject, html_body=html), "")
                self.assertEqual(clean_otp(number, "Verify your email", html_body=html), "")
        self.assertEqual(clean_otp("85314", subject), "")
        self.assertEqual(clean_otp("85314", "Log in", "Link expires in 5 minutes. Ref: 85314"), "")
        self.assertEqual(clean_otp("85314", "Welcome", "ZIP code: 85314"), "")

    def test_mailbox_number_does_not_hide_a_real_code(self):
        text = "Your verification code is 04298. PMB 85314, Sample City, CA 95320."
        for raw in ("85314", "04298"):
            self.assertEqual(clean_otp(raw, "Login", text), "04298")
        self.assertEqual(clean_otp("85314", "Code", "Your code: 85314. PMB 85314"), "85314")

    def test_keeps_normal_otp(self):
        self.assertEqual(clean_otp("482913", "Your verification code"), "482913")
        self.assertEqual(clean_otp(" 12345678 ", ""), "12345678")
        self.assertEqual(clean_otp("", "subject"), "")

    def test_filters_year_false_positive(self):
        self.assertEqual(clean_otp("2025", "Your 2025 order"), "")
        self.assertEqual(clean_otp("2025", "Receipt 2025-12-16"), "")

    def test_year_false_positive_recovers_code_from_body(self):
        self.assertEqual(
            clean_otp("2025", "Your 2025 order", text_body="验证码 739201，5分钟内有效"),
            "739201",
        )
        self.assertEqual(
            clean_otp("2025", "2025 order", html_body="<p>Your code: 284917</p>"),
            "284917",
        )
        self.assertEqual(
            clean_otp("2026", "Your 2026 order", text_body="code: 4821"),
            "4821",
        )

    def test_year_kept_when_otp_context_is_adjacent(self):
        self.assertEqual(
            clean_otp("2026", "Your order", text_body="验证码：2026，请勿泄露"),
            "2026",
        )
        self.assertEqual(
            clean_otp("2026", "Your 2026 order", text_body="验证码：2026"),
            "2026",
        )
        self.assertEqual(
            clean_otp("2026", "Your order", html_body="<b>code: 2026</b>"),
            "2026",
        )
        self.assertEqual(clean_otp("2026", "Your 2026 order"), "")

    def test_filters_body_date_url_and_non_otp_false_positives(self):
        # OpenAI login alert with year 2026 in English date
        self.assertEqual(
            clean_otp(
                "2026",
                "New sign-in to your OpenAI account",
                text_body="Hello,\nWe noticed a new sign-in to your OpenAI account.\nApp: ChatGPT Web\nTime: December 20, 2026 at 5:35 PM (PST)",
            ),
            "",
        )
        self.assertEqual(
            clean_otp("2026", "New sign-in to your OpenAI account"),
            "",
        )
        # GitHub onboarding email with tracking query param PID=19075
        self.assertEqual(
            clean_otp(
                "19075",
                "Create your GitHub profile to show off your skills",
                html_body='<a href="https://clicks.github.com/x?PID=19075&amp;TID=0000">Start</a><p>Create your GitHub profile.</p>',
            ),
            "",
        )
        # GitHub welcome email with year 2025 inside URL path
        self.assertEqual(
            clean_otp(
                "2025",
                "Welcome to GitHub—let’s get started 💻",
                text_body="In this free, 10-part course ( https://cs50.harvard.edu/x/2025/weeks/0/?utm_source=github ), you can learn CS.",
            ),
            "",
        )
        # Zip code / mailing address in a receipt email
        self.assertEqual(
            clean_otp(
                "94107",
                "Your receipt from Acme",
                text_body="Thanks for your payment. Acme Inc., 548 Market St, San Francisco, CA 94107",
            ),
            "",
        )

    def test_keeps_real_chatgpt_and_english_otps_with_body(self):
        self.assertEqual(
            clean_otp(
                "048764",
                "你的临时 ChatGPT 登录代码",
                html_body="<style>body{font-family:Helvetica;}</style><p>输入此临时验证码以继续：048764</p>",
            ),
            "048764",
        )
        self.assertEqual(
            clean_otp(
                "741909",
                "你的 ChatGPT 临时验证码",
                text_body="741909",
            ),
            "741909",
        )
        self.assertEqual(
            clean_otp(
                "684291",
                "Verify your email",
                text_body="Please enter 684291 to continue.",
            ),
            "684291",
        )




class OrphanPruneTests(unittest.TestCase):
    def test_prune_orphan_records_removes_deleted_and_rotated(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = ReadStateStore(os.path.join(tmp, "reads.db"))
            try:
                h1 = b"\x01" * 32
                h1_new = b"\x02" * 32
                h2 = b"\x03" * 32
                c1_old = store.get_or_create_short_code(1, h1)
                c1_new = store.get_or_create_short_code(1, h1_new)
                c2_del = store.get_or_create_short_code(2, h2)
                store.mark_read(1, 100)
                store.mark_read(2, 200)

                res = store.prune_orphan_records({1: h1_new.hex()})
                self.assertEqual(res["deleted_short_links"], 2)
                self.assertEqual(res["deleted_read_rows"], 1)
                self.assertIsNone(store.get_short_link(c1_old))
                self.assertIsNotNone(store.get_short_link(c1_new))
                self.assertIsNone(store.get_short_link(c2_del))
                self.assertEqual(store.get_read_set(1), {100})
                self.assertEqual(store.get_read_set(2), set())
            finally:
                store.close()


if __name__ == "__main__":
    unittest.main()

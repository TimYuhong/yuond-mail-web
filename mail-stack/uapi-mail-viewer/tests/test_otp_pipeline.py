import asyncio
import base64
import io
import threading
import unittest
from unittest import mock

from app import mail_parser, otp_pipeline


class OtpPipelineTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.row = {"id": 7, "subject": "通知", "otp": "", "content_path": "message.eml"}
        self.version = self.enterContext(mock.patch.object(
            otp_pipeline, "eml_file_version", return_value=("message.eml", 1, 2, 100, 3, 4)
        ))
        self.parse = mock.AsyncMock(return_value=("", "驗證碼：０１２３４５", []))

    async def resolve(self, *, latest=True, **changes):
        return await otp_pipeline.resolve_otp(
            {**self.row, **changes}, latest=latest, root=".", parse_eml=self.parse
        )

    async def test_history_gate_precedes_cache_and_missing_archive_still_calls_parser(self):
        self.assertEqual(await self.resolve(), "012345")
        self.assertEqual(await self.resolve(latest=False), "")
        self.version.return_value = None
        self.parse.return_value = ("<p>確認碼：000023</p>", "", [])
        for _ in range(2):
            self.assertEqual(await self.resolve(latest=False, subject="確認地址"), "000023")
        self.assertEqual(self.parse.await_args_list, [mock.call("message.eml")] * 3)
        self.assertEqual(await self.resolve(content_path="", otp=" 012345 "), "012345")
        self.assertEqual(await self.resolve(content_path="", subject="Receipt", otp="2026"), "")
        self.assertEqual(self.parse.await_count, 3)

    async def test_shared_read_survives_cancellation_and_cleans_off_loop(self):
        entered, release = asyncio.Event(), asyncio.Event()
        loop_thread = threading.get_ident()

        async def read(path):
            entered.set()
            await release.wait()
            return "<p>驗證碼：000019</p>", "", []

        def clean(*args):
            self.assertNotEqual(threading.get_ident(), loop_thread)
            return mail_parser.clean_otp(*args)

        self.parse.side_effect = read
        with mock.patch.object(otp_pipeline, "clean_otp", side_effect=clean) as cleaner:
            first = asyncio.create_task(self.resolve())
            await entered.wait()
            first.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await first
            release.set()
            results = await asyncio.gather(*(self.resolve() for _ in range(8)))
            self.assertEqual(results, ["000019"] * 8)
            self.parse.assert_awaited_once_with("message.eml")
            cleaner.assert_called_once()

    async def test_replacement_deletion_and_row_changes_do_not_hit_old_code(self):
        self.assertEqual(await self.resolve(), "012345")
        self.parse.return_value = ("", "確認碼：000002", [])
        self.version.return_value = ("message.eml", 1, 9, 100, 3, 4)
        self.assertEqual(await self.resolve(), "000002")
        for i, fields in enumerate(({"id": 8}, {"subject": "確認"}, {"otp": "012345"}), 3):
            code = f"{i:06d}"
            self.parse.return_value = ("", f"確認碼：{code}", [])
            self.assertEqual(await self.resolve(**fields), code)
        self.version.return_value = None
        self.parse.return_value = ("", "", [])
        self.assertEqual(await self.resolve(), "")

    async def test_concurrent_resolves_share_version_lookup_and_parse(self):
        calls = 0
        entered = threading.Event()
        release = threading.Event()

        def version(*args):
            nonlocal calls
            calls += 1
            if calls == 1:
                entered.set()
                self.assertTrue(release.wait(2))
            return ("message.eml", 1, 2, 100, 3, 4)

        self.version.side_effect = version
        tasks = [asyncio.create_task(self.resolve()) for _ in range(8)]
        self.assertTrue(await asyncio.to_thread(entered.wait, 2))
        await asyncio.sleep(0.05)
        release.set()
        self.assertEqual(await asyncio.gather(*tasks), ["012345"] * 8)
        self.assertEqual(calls, 2)  # One shared version lookup + one post-parse check.
        self.parse.assert_awaited_once_with("message.eml")

    async def test_change_during_parse_discards_inflight_result(self):
        async def replace(path):
            self.version.return_value = ("message.eml", 1, 2, 100, 5, 6)
            self.parse.side_effect = None
            self.parse.return_value = ("", "確認碼：000002", [])
            return "", "確認碼：000001", []

        self.parse.side_effect = replace
        self.assertEqual(await self.resolve(), "000002")
        self.assertEqual(self.parse.await_count, 2)

    async def test_failure_empty_and_bodyless_fallback_are_not_cached(self):
        self.parse.side_effect = [
            ValueError("decode"),
            ("", "ordinary text", []),
            ("", "", []),
            ("<p>驗證碼：000004</p>", "", []),
        ]
        with self.assertRaisesRegex(ValueError, "decode"):
            await self.resolve(otp="123456")
        for expected in ("", "123456", "000004", "000004"):
            self.assertEqual(await self.resolve(otp="123456"), expected)
        self.assertEqual(self.parse.await_count, 4)

    async def test_cache_has_fixed_expiry_and_entry_limit(self):
        with mock.patch.object(otp_pipeline, "time") as clock, \
                mock.patch.object(otp_pipeline, "_MAX_ENTRIES", 2):
            clock.monotonic.return_value = 0
            await self.resolve()
            clock.monotonic.return_value = otp_pipeline._TTL_SECONDS - 1
            await self.resolve()
            self.assertEqual(self.parse.await_count, 1)
            clock.monotonic.return_value = otp_pipeline._TTL_SECONDS
            await self.resolve()
            await self.resolve(id=8)
            await self.resolve(id=9)
            await self.resolve()
            self.assertEqual(self.parse.await_count, 5)


class OtpParserTests(unittest.TestCase):
    def parse_bytes(self, data):
        with mock.patch("builtins.open", return_value=io.BytesIO(data)):
            return mail_parser._parse_eml_file_uncached("message.eml")

    def test_plain_body_preserves_line_breaks_and_fullwidth_digits(self):
        body = "通知\r\n確認碼：００００２３"
        raw = b'Content-Type: text/plain; charset="UTF-8"\r\nContent-Transfer-Encoding: 8bit\r\n\r\n'
        with mock.patch.object(mail_parser.email, "message_from_bytes") as mime:
            parsed = self.parse_bytes(raw + body.encode() + b"\r\n")
        mime.assert_not_called()
        self.assertEqual(parsed, ("", body, []))
        self.assertEqual(mail_parser.clean_otp("", text_body=parsed[1]), "000023")

    def test_simple_html_fast_path_matches_mime_and_hides_non_visible_codes(self):
        raw = b'Content-Type: text/html; charset=UTF-8\r\n\r\n'
        raw += "<style>驗證碼：765432</style><p>登入驗證碼：０１２３４５６７</p>".encode()
        fast = self.parse_bytes(raw)
        with mock.patch.object(mail_parser, "_simple_body", return_value=None):
            self.assertEqual(fast, self.parse_bytes(raw))
        self.assertEqual(mail_parser.clean_otp("", html_body=fast[0]), "01234567")

    def test_complex_charset_and_attachments_use_mime(self):
        body = "確認碼：001234"
        raw = b"Content-Type: text/plain; charset=big5\nContent-Transfer-Encoding: base64\n\n"
        self.assertEqual(self.parse_bytes(raw + base64.b64encode(body.encode("big5"))), ("", body, []))
        raw = b"Content-Type: text/plain\nContent-Disposition: attachment; filename=note.txt\n\n"
        html, text, attachments = self.parse_bytes(raw + b"code: 123456")
        self.assertEqual((html, text), ("", ""))
        self.assertEqual(attachments[0]["filename"], "note.txt")

    def test_visible_traditional_code_overrides_subject_and_plain_body(self):
        html = (
            "<head><title>確認碼：000001</title></head><!-- 驗證碼：000002 -->"
            "<style>確認碼：000003</style><script>驗證碼：000004</script>"
            f"<b>驗證&#{ord('碼')};</b>&nbsp;：<span>０００００５</span>"
        )
        self.assertEqual(mail_parser.clean_otp("123456", "Your code: 123456", "123456", html), "000005")
        self.assertEqual(mail_parser.clean_otp("", "通知", "", html), "000005")

    def test_subject_cannot_validate_hidden_postal_or_date_numbers(self):
        for body in (
            '<a href="mailto:123456">link</a>', "mailto:123456", "www.invalid?ref=123456",
            "PMB 123456", "ZIP code: 123456", "A123456B",
        ):
            with self.subTest(body=body):
                self.assertEqual(mail_parser.clean_otp("123456", "Verify your email", "", body), "")
        self.assertEqual(mail_parser.clean_otp("2026", "Verify your email", "© 2026"), "")
        self.assertEqual(mail_parser.clean_otp("2026", "Receipt", "2026-12-27 code: 000321"), "000321")
        self.assertEqual(mail_parser.clean_otp("2026", "Receipt", "code: 2026"), "2026")

import base64
import json
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from fastapi import HTTPException

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app import mail_reader  # noqa: E402
from app import main as main_mod  # noqa: E402


def _msg(
    msg_id,
    internal_date=None,
    alias_id=7,
    otp="",
    content_path="",
    subject=None,
    address="a@example.com",
    from_json=None,
    to_json=None,
    content_state="parsed",
):
    return {
        "id": msg_id,
        "alias_id": alias_id,
        "address": address,
        "subject": subject if subject is not None else f"Subject {msg_id}",
        "from_json": from_json
        if from_json is not None
        else json.dumps([{"name": "S", "email": "s@example.com"}]),
        "to_json": to_json
        if to_json is not None
        else json.dumps([{"name": "", "email": "a@example.com"}]),
        "internal_date": internal_date
        if internal_date is not None
        else 1_700_000_000_000_000_000 + msg_id,
        "content_path": content_path,
        "content_state": content_state,
        "otp": otp,
    }


class FakeReads:
    def __init__(self, read_ids=()):
        self.read_ids = set(read_ids)
        self.mark_calls = []

    async def aget_read_set(self, alias_id=None):
        return set(self.read_ids)

    async def amark_read(self, alias_id, message_ids):
        if isinstance(message_ids, int):
            message_ids = [message_ids]
        self.mark_calls.append((alias_id, list(message_ids)))


class _FakeCursor:
    def __init__(self, agg_row, page_rows, executed):
        self._agg_row = agg_row
        self._page_rows = page_rows
        self._executed = executed

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    async def execute(self, sql, params=None):
        self._executed.append((sql, tuple(params or ())))
        return None

    async def fetchone(self):
        return self._agg_row

    async def fetchall(self):
        return list(self._page_rows)


class _FakeConn:
    def __init__(self, cursor):
        self._cursor = cursor

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    def cursor(self):
        return self._cursor


class _FakePool:
    def __init__(self, cursor):
        self._cursor = cursor

    def connection(self):
        return _FakeConn(self._cursor)


def _req(pool, reads=None):
    return SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(pg_pool=pool, reads=reads)))


class CursorCodecTests(unittest.TestCase):
    def test_roundtrip(self):
        d = 1_700_000_000_000_000_000
        self.assertEqual(mail_reader._decode_cursor(mail_reader._encode_cursor(d, 42)), (d, 42))

    def test_rejects_garbage(self):
        for bad in ("eA==", "!!!", "", ":", "::::"):
            with self.assertRaises(HTTPException) as ctx:
                mail_reader._decode_cursor(bad)
            self.assertEqual(ctx.exception.status_code, 400)

    def test_rejects_non_positive_values(self):
        for raw in (b"0:0", b"100:-1", b"-5:10", b"123:0"):
            with self.assertRaises(HTTPException):
                mail_reader._decode_cursor(base64.urlsafe_b64encode(raw).decode())

    def test_rejects_too_long(self):
        cursor = base64.urlsafe_b64encode(b"9" * 100).decode()
        self.assertGreater(len(cursor), mail_reader._CURSOR_MAX_LEN)
        with self.assertRaises(HTTPException) as ctx:
            mail_reader._decode_cursor(cursor)
        self.assertEqual(ctx.exception.status_code, 400)

    def test_rejects_non_urlsafe_alphabet(self):
        for bad in ("+/8=", "abc+def", "abc/def"):
            with self.assertRaises(HTTPException):
                mail_reader._decode_cursor(bad)

    def test_rejects_non_canonical_encoding(self):
        for raw in (b"007:42", b"123:007", b"123:+45", b" 123:45", b"123:45 "):
            with self.assertRaises(HTTPException):
                mail_reader._decode_cursor(base64.urlsafe_b64encode(raw).decode())

    def test_rejects_out_of_bigint_range(self):
        over = 1 << 63
        cursor = base64.urlsafe_b64encode(f"{over}:1".encode()).decode()
        with self.assertRaises(HTTPException):
            mail_reader._decode_cursor(cursor)
        cursor = base64.urlsafe_b64encode(b"1:99999999999999999999").decode()
        with self.assertRaises(HTTPException):
            mail_reader._decode_cursor(cursor)


class ItemTests(unittest.IsolatedAsyncioTestCase):
    async def test_traditional_code_is_consistent_in_list_push_and_preview(self):
        row = _msg(6, subject="確認你的新 Meta 帳號的電子郵件地址",
                   otp=None, content_path="box/6.eml")
        req = SimpleNamespace()
        body = ("<p>確認碼</p><div>046281</div>", "", [])
        with mock.patch.object(main_mod, "_parse_eml_content", return_value=body):
            legacy = await main_mod._clean_message_row_otp(row)
            live = await mail_reader.item(req, row, True, measure_otp=True)
            preview = await mail_reader.preview(req, row)
        self.assertEqual(legacy, "046281")
        self.assertEqual(live["otp"], legacy)
        self.assertEqual(preview["otp"], legacy)
        self.assertTrue(live["unread"])

    async def test_missing_code_checks_latest_and_relevant_history_only(self):
        rows = [
            _msg(3, subject="Meta", content_path="box/3.eml"),
            _msg(2, subject="確認你的電子郵件地址", content_path="box/2.eml"),
            _msg(1, subject="Monthly statement", content_path="box/1.eml"),
        ]
        pool = _FakePool(_FakeCursor({"total_count": 3, "max_message_id": 3}, rows, []))
        reads = FakeReads()
        with mock.patch.object(main_mod, "_parse_eml_content", return_value=("", "驗證碼：046281", [])) as parse:
            page = await mail_reader.page(_req(pool, reads), {"id": 7, "address": "a@example.com"}, 20, None)
        self.assertEqual([m["otp"] for m in page["messages"]], ["046281", "046281", ""])
        self.assertEqual(parse.await_args_list, [mock.call("box/3.eml"), mock.call("box/2.eml")])
        self.assertFalse(reads.mark_calls)

    async def test_item_shape_and_otp_delegation(self):
        row = _msg(5, otp="", content_path="")
        req = SimpleNamespace()

        async def fake_clean(row_, *, latest):
            self.assertTrue(latest)
            return "123456"

        with mock.patch.object(main_mod, "_clean_message_row_otp", side_effect=fake_clean) as clean:
            out = await mail_reader.item(req, row, True)

        self.assertEqual(clean.call_count, 1)
        self.assertEqual(out["id"], 5)
        self.assertEqual(out["subject"], "Subject 5")
        self.assertEqual(out["from"], "S <s@example.com>")
        self.assertEqual(out["otp"], "123456")
        self.assertEqual(out["content_state"], "parsed")
        self.assertTrue(out["unread"])
        self.assertIn("received_at", out)


class PreviewTests(unittest.IsolatedAsyncioTestCase):
    async def test_preview_returns_detail_plus_safe_html(self):
        row = _msg(9, otp="123456", subject="verify", content_path="box/9.eml")
        req = SimpleNamespace()

        async def fake_parse(path):
            return "<p>hi<script>alert(1)</script></p>", "hi", [
                {"filename": "a.pdf", "content_type": "application/pdf", "size": 1}
            ]

        with mock.patch.object(main_mod, "_parse_eml_content", new=fake_parse):
            out = await mail_reader.preview(req, row)

        self.assertEqual(out["id"], 9)
        self.assertEqual(out["address"], "a@example.com")
        self.assertTrue(out["has_html"])
        self.assertEqual(out["text"], "hi")
        self.assertEqual(len(out["attachments"]), 1)
        self.assertIn("html", out)
        self.assertIn("hi", out["html"])
        self.assertNotIn("<script", out["html"])


class MarkReadTests(unittest.IsolatedAsyncioTestCase):
    async def test_mark_read_verifies_ownership_and_returns_alias_id(self):
        pool = object()
        reads = FakeReads()
        req = _req(pool, reads)

        async def fake_fetch(pool_, addr, msg_id):
            self.assertEqual(addr, "a@example.com")
            self.assertEqual(msg_id, 123)
            return {"alias_id": 7}

        with mock.patch.object(main_mod, "_fetch_message_row", new=fake_fetch):
            aid = await mail_reader.mark_read(req, " A@Example.COM ", 123)

        self.assertEqual(aid, 7)
        self.assertEqual(reads.mark_calls, [(7, [123])])

    async def test_mark_read_missing_address_400(self):
        req = SimpleNamespace()
        with self.assertRaises(HTTPException) as ctx:
            await mail_reader.mark_read(req, "   ", 123)
        self.assertEqual(ctx.exception.status_code, 400)

    async def test_mark_read_propagates_not_found(self):
        reads = FakeReads()
        req = _req(object(), reads)

        async def fake_fetch(pool_, addr, msg_id):
            raise HTTPException(status_code=404, detail="message not found")

        with mock.patch.object(main_mod, "_fetch_message_row", new=fake_fetch):
            with self.assertRaises(HTTPException) as ctx:
                await mail_reader.mark_read(req, "a@example.com", 999)
            self.assertEqual(ctx.exception.status_code, 404)
        self.assertEqual(reads.mark_calls, [])


class PageTests(unittest.IsolatedAsyncioTestCase):
    async def test_first_page_returns_messages_totals_and_next_cursor(self):
        rows = [_msg(30, 300), _msg(20, 200), _msg(10, 100)]
        executed = []
        pool = _FakePool(_FakeCursor({"total_count": 3, "max_message_id": 30}, rows, executed))
        req = _req(pool, FakeReads(read_ids={30}))

        result = await mail_reader.page(req, {"id": 7, "address": "a@example.com"}, 2, None)

        # First statement sets the snapshot on the psycopg3-opened transaction.
        self.assertIn("SET TRANSACTION", executed[0][0])
        self.assertIn("ISOLATION LEVEL REPEATABLE READ", executed[0][0])
        self.assertIn("READ ONLY", executed[0][0])
        # Then the transaction-local parallel-off setting (no params).
        self.assertEqual(executed[1][0], "SET LOCAL max_parallel_workers_per_gather = 0")
        self.assertEqual(executed[1][1], ())
        # Then the whole-mailbox aggregate, then the page query.
        self.assertEqual(executed[2][1], (7,))
        self.assertEqual(executed[3][1], (7, 3))

        self.assertEqual(result["alias_id"], 7)
        self.assertEqual(result["address"], "a@example.com")
        self.assertEqual(result["total_count"], 3)
        self.assertEqual(result["max_message_id"], 30)
        self.assertEqual([m["id"] for m in result["messages"]], [30, 20])
        self.assertFalse(result["messages"][0]["unread"])
        self.assertTrue(result["messages"][1]["unread"])
        self.assertEqual(result["next_cursor"], mail_reader._encode_cursor(200, 20))

    async def test_cursor_page_filters_by_internal_date_and_id(self):
        rows = [_msg(20, 200), _msg(10, 100)]
        executed = []
        pool = _FakePool(_FakeCursor({"total_count": 3, "max_message_id": 30}, rows, executed))
        req = _req(pool, FakeReads())

        cursor = mail_reader._encode_cursor(300, 30)
        result = await mail_reader.page(req, {"id": 7, "address": "a@example.com"}, 2, cursor)

        self.assertIn("SET TRANSACTION", executed[0][0])
        self.assertEqual(executed[1][0], "SET LOCAL max_parallel_workers_per_gather = 0")
        self.assertEqual(executed[2][1], (7,))
        page_sql, page_params = executed[-1]
        self.assertIn("m.internal_date < %s", page_sql)
        self.assertEqual(page_params, (7, 300, 300, 30, 3))
        self.assertIsNone(result["next_cursor"])

    async def test_invalid_cursor_raises_400(self):
        req = _req(object(), FakeReads())
        with self.assertRaises(HTTPException) as ctx:
            await mail_reader.page(req, {"id": 7, "address": "a@example.com"}, 2, "!!!bad!!!")
        self.assertEqual(ctx.exception.status_code, 400)

    async def test_limit_is_clamped(self):
        rows = [_msg(30, 300), _msg(20, 200)]
        executed = []
        pool = _FakePool(_FakeCursor({"total_count": 2, "max_message_id": 30}, rows, executed))
        req = _req(pool, FakeReads())

        await mail_reader.page(req, {"id": 7, "address": "a@example.com"}, 0, None)
        self.assertEqual(executed[-1][1], (7, 2))

        await mail_reader.page(req, {"id": 7, "address": "a@example.com"}, 99999, None)
        self.assertEqual(executed[-1][1], (7, mail_reader.MAX_PAGE_LIMIT + 1))


if __name__ == "__main__":
    unittest.main()

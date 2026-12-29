import asyncio
import base64
import email.header
import importlib.util
import os
import shutil
import sqlite3
import sys
import tempfile
import time
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

import httpx

ROOT = Path(__file__).resolve().parents[1]
REPO_ROOT = ROOT.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app import crypto, domain_admin  # noqa: E402
from app import main as main_mod  # noqa: E402
from app.db import ReadStateStore, StagedRelayConflictError  # noqa: E402
from app.idle_watcher import EventHub  # noqa: E402


def _load_maddy_helper():
    helper_path = REPO_ROOT / "maddy" / "maddy-admin-helper.py"
    spec = importlib.util.spec_from_file_location("maddy_admin_helper_for_viewer_tests", helper_path)
    mod = importlib.util.module_from_spec(spec)
    assert spec and spec.loader
    spec.loader.exec_module(mod)
    return mod


KEY = bytes(range(1, 33))


def _norm(sql: str) -> str:
    return " ".join(sql.lower().split())


# ---------------------------------------------------------------------------
# 1. Crypto encrypt/decrypt roundtrip & tamper rejection
# ---------------------------------------------------------------------------


@unittest.skipIf(crypto.AESGCM is None, "cryptography not installed")
class CryptoEncryptTests(unittest.TestCase):
    def test_encrypt_decrypt_roundtrip_and_tamper(self):
        secret = "sUp3r-S3cr3t_Relay!2026"
        ct1 = crypto.encrypt_imap_password(KEY, secret)
        ct2 = crypto.encrypt_imap_password(KEY, secret)
        self.assertTrue(ct1.startswith("v1."))
        self.assertNotIn("=", ct1)
        self.assertNotEqual(ct1, ct2)
        self.assertEqual(crypto.decrypt_imap_password(KEY, ct1), secret)
        self.assertEqual(crypto.decrypt_imap_password(KEY, ct2), secret)

        raw = bytearray(base64.urlsafe_b64decode(ct1[3:] + "=" * (-len(ct1[3:]) % 4)))
        raw[-1] ^= 0xFF
        tampered = "v1." + base64.urlsafe_b64encode(bytes(raw)).decode("ascii").rstrip("=")
        with self.assertRaises(ValueError):
            crypto.decrypt_imap_password(KEY, tampered)

        with self.assertRaises(ValueError):
            crypto.decrypt_imap_password(bytes(range(33, 65)), ct1)


# ---------------------------------------------------------------------------
# 2. Local-part validation & helper client
# ---------------------------------------------------------------------------


class ValidateRelayLocalPartTests(unittest.TestCase):
    def test_valid_local_parts_normalized(self):
        self.assertEqual(domain_admin.validate_relay_local_part("  HME46  "), "hme46")
        self.assertEqual(domain_admin.validate_relay_local_part("a1"), "a1")
        self.assertEqual(domain_admin.validate_relay_local_part("hme_46.test-1"), "hme_46.test-1")
        self.assertEqual(domain_admin.validate_relay_local_part("a" * 32), "a" * 32)

    def test_rejects_illegal_chars_reserved_names_and_dots(self):
        invalid = [
            "",
            "   ",
            "a",
            "a" * 33,
            ".hme46",
            "-hme46",
            "_hme46",
            "hme46.",
            "hme..46",
            "hme 46",
            "hme@46",
            "hme+46",
            "hme/46",
            "hme;rm",
            "inbox",
            "INBOX",
            "postmaster",
            "POSTMASTER",
            "root",
            "abuse",
            "mailer-daemon",
            None,
            42,
        ]
        for raw in invalid:
            with self.subTest(raw=raw):
                with self.assertRaises(ValueError):
                    domain_admin.validate_relay_local_part(raw)  # type: ignore[arg-type]

    def test_provision_relay_mailbox_client_normalizes_payload_and_uses_65s_timeout(self):
        with mock.patch.object(
            domain_admin,
            "call_maddy_helper",
            return_value={"ok": True, "address": "hme46@yuond.test"},
        ) as call_mock:
            res = domain_admin.provision_relay_mailbox(
                "/run/maddy-admin/admin.sock", " HME46 ", " YUOND.TEST "
            )
        self.assertTrue(res["ok"])
        call_mock.assert_called_once_with(
            "/run/maddy-admin/admin.sock",
            {
                "action": "provision_relay_mailbox",
                "local_part": "hme46",
                "domain": "yuond.test",
            },
            timeout=65.0,
        )


# ---------------------------------------------------------------------------
# 3. maddy-admin-helper.py conf idempotency & unconfigured domain rejection
# ---------------------------------------------------------------------------


class MaddyHelperConfTests(unittest.TestCase):
    SAMPLE_CONF = """\
$(hostname) = mail.example.org
$(primary_domain) = yuond.test
$(local_domains) = yuond.test demo1.test

msgpipeline local_routing {
    destination hem45@yuond.test {
        deliver_to &local_mailboxes
    }

    destination postmaster $(local_domains) {
        modify {
            replace_rcpt &catchall_rewrites
        }
        deliver_to &local_mailboxes
    }
}
"""

    def test_conf_insertion_idempotent_and_rejects_unconfigured_domain(self):
        helper = _load_maddy_helper()
        updated, changed = helper.ensure_relay_rule_in_conf(
            self.SAMPLE_CONF, "hme46@yuond.test"
        )
        self.assertTrue(changed)
        self.assertLess(
            updated.index("destination hme46@yuond.test {"),
            updated.index("destination postmaster $(local_domains)"),
        )
        again, changed2 = helper.ensure_relay_rule_in_conf(updated, "hme46@yuond.test")
        self.assertFalse(changed2)
        self.assertEqual(again, updated)

        with tempfile.TemporaryDirectory() as tmp:
            conf_path = Path(tmp) / "maddy.conf"
            conf_path.write_text(self.SAMPLE_CONF, encoding="utf-8")
            with mock.patch.object(helper.subprocess, "run") as run_mock:
                resp = helper.handle_request(
                    {
                        "action": "provision_relay_mailbox",
                        "local_part": "hme46",
                        "domain": "not-configured.example",
                    },
                    conf_path=str(conf_path),
                )
            self.assertFalse(resp["ok"])
            self.assertIn("not configured", resp["error"])
            run_mock.assert_not_called()


# ---------------------------------------------------------------------------
# 4. SQLite staged_maddy_relays store tests (unique index, reservation, ALTER)
# ---------------------------------------------------------------------------


class StagedMaddyRelayStoreTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="staged-relay-")
        self.db_path = os.path.join(self.tmp, "reads.db")
        self.store = ReadStateStore(self.db_path)

    def tearDown(self):
        try:
            self.store.close()
        finally:
            shutil.rmtree(self.tmp, ignore_errors=True)

    def test_crud_unique_address_and_rejects_plaintext_password(self):
        ct = crypto.encrypt_imap_password(KEY, "my-secret-pw")
        saved = self.store.save_staged_maddy_relay(
            46, "HME46@YUOND.TEST", "mail.example.org", 993, ct
        )
        self.assertEqual(saved["account_id"], 46)
        self.assertEqual(saved["address"], "hme46@yuond.test")
        self.assertEqual(saved["imap_host"], "mail.example.org")
        self.assertEqual(saved["imap_port"], 993)
        self.assertEqual(saved["password_ciphertext"], ct)
        self.assertEqual(saved["state"], "ready")
        self.assertTrue(len(saved["version"]) >= 16)
        self.assertEqual(self.store.get_staged_maddy_relay(46), saved)
        self.assertEqual(
            self.store.get_staged_maddy_relay_by_address("HME46@yuond.test"), saved
        )

        # Unique index blocks a second account from claiming the same address (case-insensitive)
        with self.assertRaises(StagedRelayConflictError):
            self.store.reserve_staged_maddy_relay(47, "HME46@yuond.test", "mail.example.org", 993)

        # Reject plaintext (non-v1.) password storage
        with self.assertRaises(ValueError):
            self.store.save_staged_maddy_relay(
                47, "hme47@yuond.test", "mail.example.org", 993, "plaintext-not-allowed"
            )

        self.assertTrue(self.store.delete_staged_maddy_relay(46))
        self.assertFalse(self.store.delete_staged_maddy_relay(46))
        self.assertIsNone(self.store.get_staged_maddy_relay(46))

    def test_smooth_alter_migration_for_legacy_staged_table(self):
        legacy_path = os.path.join(self.tmp, "legacy.db")
        ct = crypto.encrypt_imap_password(KEY, "legacy-pw")
        ct_dup1 = crypto.encrypt_imap_password(KEY, "dup-pw-1")
        ct_dup2 = crypto.encrypt_imap_password(KEY, "dup-pw-2")
        conn = sqlite3.connect(legacy_path)
        conn.execute("""
            CREATE TABLE staged_maddy_relays (
                account_id INTEGER PRIMARY KEY,
                address TEXT NOT NULL,
                imap_host TEXT NOT NULL,
                imap_port INTEGER NOT NULL,
                password_ciphertext TEXT NOT NULL,
                created_at INTEGER NOT NULL
            )
        """)
        conn.execute(
            "INSERT INTO staged_maddy_relays VALUES (10, 'hme10@yuond.test', 'mail.example.org', 993, ?, 1700000100)",
            (ct,),
        )
        # Legacy duplicate case-variant addresses must be quarantined intact (never silently dropped
        # and never auto-assigned without manual confirmation).
        conn.execute(
            "INSERT INTO staged_maddy_relays VALUES (20, 'dup@yuond.test', 'mail.example.org', 993, ?, 1700000200)",
            (ct_dup1,),
        )
        conn.execute(
            "INSERT INTO staged_maddy_relays VALUES (21, 'DUP@YUOND.TEST', 'mail.example.org', 993, ?, 1700000150)",
            (ct_dup2,),
        )
        conn.commit()
        conn.close()

        migrated = ReadStateStore(legacy_path)
        try:
            row = migrated.get_staged_maddy_relay(10)
            self.assertIsNotNone(row)
            assert row is not None
            self.assertEqual(row["address"], "hme10@yuond.test")
            self.assertEqual(row["password_ciphertext"], ct)
            self.assertEqual(row["state"], "ready")
            self.assertEqual(row["version"], "")
            # Duplicate rows must NOT be auto-assigned into staged_maddy_relays
            self.assertIsNone(migrated.get_staged_maddy_relay_by_address("dup@yuond.test"))
            # Both conflicting rows must be preserved in staged_maddy_relay_conflicts
            chk = sqlite3.connect(legacy_path)
            conflicts = chk.execute(
                "SELECT account_id, address, password_ciphertext "
                "FROM staged_maddy_relay_conflicts ORDER BY account_id"
            ).fetchall()
            chk.close()
            self.assertEqual(
                conflicts,
                [
                    (20, "dup@yuond.test", ct_dup1),
                    (21, "dup@yuond.test", ct_dup2),
                ],
            )
            with self.assertRaises(StagedRelayConflictError):
                migrated.reserve_staged_maddy_relay(11, "HME10@yuond.test", "mail.example.org", 993)
        finally:
            migrated.close()

    def test_failed_second_address_preserves_ready_first_address_and_reclaims_stale_provisioning(self):
        ct_a = crypto.encrypt_imap_password(KEY, "pw-a")
        saved_a = self.store.save_staged_maddy_relay(
            46, "hme46a@yuond.test", "mail.example.org", 993, ct_a, version="ver-a"
        )
        # Reserving B for the same account must NOT touch ready row A
        res_b, reused = self.store.reserve_staged_maddy_relay(
            46, "hme46b@yuond.test", "mail.example.org", 993
        )
        self.assertFalse(reused)
        self.assertEqual(res_b["state"], "provisioning")
        self.assertEqual(
            self.store.get_staged_maddy_relay(46, address="hme46a@yuond.test"),
            saved_a,
        )
        # Cleaning up failed B leaves A intact and ready
        self.assertTrue(
            self.store.delete_staged_maddy_relay(
                46, version=res_b["version"], state="provisioning"
            )
        )
        self.assertEqual(self.store.get_staged_maddy_relay(46), saved_a)

        # Stale provisioning reservation (> 120s) is automatically reclaimed
        stale_res, _ = self.store.reserve_staged_maddy_relay(
            47, "hme47@yuond.test", "mail.example.org", 993
        )
        conn = sqlite3.connect(self.db_path)
        conn.execute(
            "UPDATE staged_maddy_relays SET created_at = ? WHERE version = ?",
            (int(time.time()) - 300, stale_res["version"]),
        )
        conn.commit()
        conn.close()
        fresh_res, reused2 = self.store.reserve_staged_maddy_relay(
            47, "hme47@yuond.test", "mail.example.org", 993
        )
        self.assertFalse(reused2)
        self.assertNotEqual(fresh_res["version"], stale_res["version"])


# ---------------------------------------------------------------------------
# 5. Apple verification email parsing & lightweight IMAPS scanning
# ---------------------------------------------------------------------------


class AppleVerificationCodeExtractionTests(unittest.TestCase):
    def test_gb2312_encoded_subject_and_body_excludes_year_2026(self):
        subj_hdr = email.header.Header("验证您的电子邮件地址", "gb2312").encode()
        body_bytes = (
            "您好，\r\n"
            "请在 2026 年完成验证。您的 Apple 验证代码为：\r\n"
            "\r\n"
            "374217\r\n"
            "\r\n"
            "Copyright (c) 2026 Apple Inc. All rights reserved.\r\n"
        ).encode("gb2312")
        raw = (
            f"From: Apple <appleid@id.apple.com>\r\n"
            f"To: hme46@yuond.test\r\n"
            f"Subject: {subj_hdr}\r\n"
            f"Date: Fri, 25 Dec 2026 01:44:47 +0000\r\n"
            f"MIME-Version: 1.0\r\n"
            f"Content-Type: text/plain; charset=\"gb2312\"\r\n"
            f"Content-Transfer-Encoding: base64\r\n\r\n"
        ).encode("ascii") + base64.encodebytes(body_bytes)

        parsed = main_mod.parse_apple_verification_email(
            raw, internal_date="25-Dec-2026 09:44:47 +0800"
        )
        self.assertIsNotNone(parsed)
        assert parsed is not None
        self.assertEqual(parsed["subject"], "验证您的电子邮件地址")
        self.assertEqual(parsed["code"], "374217")
        self.assertEqual(parsed["received_at"], "2026-12-25 09:44:47")

    def test_utf8_subject_html_body_and_excludes_year_and_hex_color(self):
        subj_hdr = email.header.Header("Apple 账户电子邮件验证", "utf-8").encode()
        html = (
            "<html><head><style>body{color:#123456;}</style></head>"
            "<body><p>Copyright &copy; 2026 Apple Inc.</p>"
            "<a href=\"https://appleid.apple.com/verify?ref=999888\">Verify</a>"
            "<p style=\"color:#654321\">Your verification code is:</p>"
            "<div><strong>849201</strong></div></body></html>"
        ).encode("utf-8")
        raw = (
            f"From: Apple <noreply@email.apple.com>\r\n"
            f"To: hme46@yuond.test\r\n"
            f"Subject: {subj_hdr}\r\n"
            f"Date: Fri, 25 Dec 2026 02:00:00 +0000\r\n"
            f"MIME-Version: 1.0\r\n"
            f"Content-Type: text/html; charset=\"utf-8\"\r\n"
            f"Content-Transfer-Encoding: base64\r\n\r\n"
        ).encode("ascii") + base64.encodebytes(html)

        parsed = main_mod.parse_apple_verification_email(raw)
        self.assertIsNotNone(parsed)
        assert parsed is not None
        self.assertEqual(parsed["subject"], "Apple 账户电子邮件验证")
        self.assertEqual(parsed["code"], "849201")
        self.assertEqual(parsed["received_at"], "2026-12-25 10:00:00")

    def test_apple_email_with_only_year_2026_returns_empty_code(self):
        raw = (
            b"From: Apple <appleid@id.apple.com>\r\n"
            b"Subject: Welcome to iCloud 2026\r\n"
            b"Date: Fri, 25 Dec 2026 01:00:00 +0000\r\n"
            b"Content-Type: text/plain; charset=utf-8\r\n\r\n"
            b"Thank you for using iCloud in 2026. Copyright 2026 Apple Inc.\r\n"
        )
        parsed = main_mod.parse_apple_verification_email(raw)
        self.assertIsNotNone(parsed)
        assert parsed is not None
        self.assertEqual(parsed["code"], "")

    def test_apple_billing_email_without_verify_semantics_returns_empty_code(self):
        raw = (
            b"From: Apple <no_reply@email.apple.com>\r\n"
            b"Subject: Your receipt from Apple\r\n"
            b"Date: Fri, 25 Dec 2026 01:00:00 +0000\r\n"
            b"Content-Type: text/plain; charset=utf-8\r\n\r\n"
            b"Order ID: 554433\r\n"
            b"One Apple Park Way, Cupertino, CA 950140\r\n"
        )
        parsed = main_mod.parse_apple_verification_email(raw)
        self.assertIsNotNone(parsed)
        assert parsed is not None
        self.assertEqual(parsed["code"], "")

    def test_non_apple_and_spoofed_sender_ignored(self):
        spoofed = (
            b'From: "apple.com" <phish@evil.example>\r\n'
            b"Subject: Code 123456\r\n"
            b"Content-Type: text/plain; charset=utf-8\r\n\r\n"
            b"Your code is 123456\r\n"
        )
        self.assertIsNone(main_mod.parse_apple_verification_email(spoofed))

    def test_lightweight_since_search_filters_size_age_and_continues_past_non_code_apple_mail(self):
        def _raw_mail(sender: str, subject: str, body: str) -> bytes:
            return (
                f"From: {sender}\r\n"
                f"Subject: {subject}\r\n"
                f"Content-Type: text/plain; charset=utf-8\r\n\r\n"
                f"{body}\r\n"
            ).encode("utf-8")

        # Staged at 2026-12-25 10:10:00 +0800 -> min_received_ts = 10:09:00 +0800
        staged_dt = datetime(2026, 12, 25, 2, 10, 0, tzinfo=timezone.utc)
        min_ts = int(staged_dt.timestamp()) - 60

        records = {
            # UID 1: Apple email with code, but TOO OLD (09:50 +0800 < 10:09 +0800) -> skipped!
            b"1": {
                "idate": b"25-Dec-2026 09:50:00 +0800",
                "size": 500,
                "hdr": b"From: Apple <appleid@id.apple.com>\r\nSubject: Old Code\r\n\r\n",
                "body": _raw_mail("appleid@id.apple.com", "Old Code", "Code: 111111"),
            },
            # UID 2: Valid fresh Apple verification code -> SHOULD BE FOUND!
            b"2": {
                "idate": b"25-Dec-2026 10:11:00 +0800",
                "size": 800,
                "hdr": b"From: Apple <noreply@email.apple.com>\r\nSubject: Verify Email\r\n\r\n",
                "body": _raw_mail("noreply@email.apple.com", "Verify Email", "Your verification code is 654321 (2026)"),
            },
            # UID 3: Oversized Apple email (> 256 KiB) -> skipped without fetching body!
            b"3": {
                "idate": b"25-Dec-2026 10:12:00 +0800",
                "size": 300 * 1024,
                "hdr": b"From: Apple <appleid@id.apple.com>\r\nSubject: Huge\r\n\r\n",
                "body": _raw_mail("appleid@id.apple.com", "Huge", "Code: 333333"),
            },
            # UID 4: Newer Apple notification WITHOUT a 6-digit code -> must NOT stop early!
            b"4": {
                "idate": b"25-Dec-2026 10:13:00 +0800",
                "size": 600,
                "hdr": b"From: Apple <appleid@id.apple.com>\r\nSubject: Welcome 2026\r\n\r\n",
                "body": _raw_mail("appleid@id.apple.com", "Welcome 2026", "Copyright 2026 Apple Inc. No code here."),
            },
            # UID 5: Newest non-Apple mail -> skipped without fetching body!
            b"5": {
                "idate": b"25-Dec-2026 10:14:00 +0800",
                "size": 400,
                "hdr": b"From: alerts@other.example\r\nSubject: Alert\r\n\r\n",
                "body": _raw_mail("alerts@other.example", "Alert", "Code: 999999"),
            },
        }
        search_calls = []
        body_fetches = []

        class FakeImap:
            def __init__(self):
                self.logged_out = False

            def login(self, user, pw):
                return "OK", [b"Logged in"]

            def select(self, mailbox, readonly=False):
                assert mailbox == "INBOX" and readonly is True
                return "OK", [b"5"]

            def uid(self, cmd, *args):
                if cmd == "SEARCH":
                    search_calls.append(args)
                    return "OK", [b"1 2 3 4 5"]
                if cmd == "FETCH":
                    uid_tok, spec = args[0], args[1]
                    rec = records[uid_tok]
                    if "HEADER.FIELDS" in spec:
                        meta = (
                            b'1 (UID ' + uid_tok
                            + b' INTERNALDATE "' + rec["idate"]
                            + b'" RFC822.SIZE ' + str(rec["size"]).encode("ascii")
                            + b' BODY[HEADER.FIELDS (FROM SUBJECT DATE)] {100})'
                        )
                        return "OK", [(meta, rec["hdr"]), b")"]
                    body_fetches.append(uid_tok)
                    return "OK", [(b"1 (BODY[] {100})", rec["body"]), b")"]
                raise AssertionError(cmd)

            def logout(self):
                self.logged_out = True
                return "BYE", [b"Logout"]

        fake = FakeImap()
        with mock.patch.object(main_mod, "_connect_local_maddy_imaps", return_value=fake):
            res = main_mod._fetch_apple_verification_code_sync(
                "hme46@yuond.test",
                "pw",
                "127.0.0.1",
                993,
                "mail.example.org",
                min_received_ts=min_ts,
                now=staged_dt,
            )

        self.assertTrue(fake.logged_out)
        # Used SINCE <yesterday>, NOT ALL
        self.assertEqual(search_calls, [(None, "SINCE", "24-Dec-2026")])
        # Body fetched ONLY for UID 4 (non-code Apple notice) and UID 2 (real Apple code),
        # NEVER for UID 5 (non-Apple), UID 3 (> 256 KiB), or UID 1 (older than staged-60s).
        self.assertEqual(body_fetches, [b"4", b"2"])
        self.assertEqual(
            res,
            {
                "address": "hme46@yuond.test",
                "found": True,
                "code": "654321",
                "subject": "Verify Email",
                "received_at": "2026-12-25 10:11:00",
            },
        )


# ---------------------------------------------------------------------------
# 6. FastAPI endpoints integration tests (provision / verification-code / bind / CSRF / concurrency)
# ---------------------------------------------------------------------------


class FakeRelayCursor:
    def __init__(self, conn):
        self.conn = conn
        self.pool = conn.pool
        self._rows = []

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    async def execute(self, sql, params=None):
        q = _norm(sql)
        params = params or ()
        self.conn.executed.append((q, params))
        self.pool.executed.append((q, params))

        if "from accounts where id = %s" in q and q.startswith("select "):
            acct = self.pool.accounts.get(int(params[0]))
            self._rows = [dict(acct)] if acct else []
        elif "from aliases where lower(address::text) = %s" in q:
            addr = str(params[0]).lower()
            found = [a for a in self.pool.aliases if a["address"].lower() == addr]
            self._rows = found[:1]
        elif "from accounts where lower(imap_username) = %s and id <> %s" in q:
            addr = str(params[0]).lower()
            excl = int(params[1])
            found = [
                {"id": a["id"]}
                for a in self.pool.accounts.values()
                if a["id"] != excl and (a.get("imap_username") or "").lower() == addr
            ]
            self._rows = found[:1]
        elif "from archived_messages where account_id = %s and uid_validity = %s" in q:
            aid, uv = int(params[0]), int(params[1])
            hit = [
                {"?column?": 1}
                for m in self.pool.archived_messages
                if m["account_id"] == aid and m["uid_validity"] == uv
            ]
            self._rows = hit[:1]
        elif q.startswith("update accounts set imap_host = %s"):
            host, port, user, ct, updated_at, aid = params
            acct = self.pool.accounts[int(aid)]
            acct["imap_host"] = host
            acct["imap_port"] = int(port)
            acct["imap_username"] = user
            acct["password_ciphertext"] = ct
            acct["last_sync_status"] = "pending"
            acct["last_sync_error"] = ""
            acct["updated_at"] = int(updated_at)
            self._rows = []
        elif q.startswith("delete from imap_sync_states where account_id = %s"):
            aid = int(params[0])
            self.pool.imap_sync_states = [
                r for r in self.pool.imap_sync_states if r["account_id"] != aid
            ]
            self._rows = []
        elif q.startswith("delete from imap_seen_tasks where account_id = %s"):
            aid = int(params[0])
            self.pool.imap_seen_tasks = [
                r for r in self.pool.imap_seen_tasks if r["account_id"] != aid
            ]
            self._rows = []
        else:
            raise AssertionError(f"unexpected SQL: {sql}")

    async def fetchone(self):
        return self._rows[0] if self._rows else None

    async def fetchall(self):
        return list(self._rows)


class FakeRelayConn:
    def __init__(self, pool):
        self.pool = pool
        self.executed = []
        self.committed = False
        self.rolled_back = False

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    def cursor(self):
        return FakeRelayCursor(self)

    async def commit(self):
        self.committed = True
        self.pool.commits += 1

    async def rollback(self):
        self.rolled_back = True
        self.pool.rollbacks += 1


class FakeRelayPool:
    def __init__(
        self,
        *,
        accounts=None,
        aliases=None,
        archived_messages=None,
        imap_sync_states=None,
        imap_seen_tasks=None,
        apple_web_sessions=None,
    ):
        self.accounts = {int(a["id"]): dict(a) for a in (accounts or [])}
        self.aliases = list(aliases or [])
        self.archived_messages = list(archived_messages or [])
        self.imap_sync_states = list(imap_sync_states or [])
        self.imap_seen_tasks = list(imap_seen_tasks or [])
        self.apple_web_sessions = list(apple_web_sessions or [])
        self.commits = 0
        self.rollbacks = 0
        self.executed = []

    def connection(self):
        return FakeRelayConn(self)


class FakeRelayWatcher:
    def __init__(self):
        self.discover_calls = 0
        self.enqueued = []

    async def trigger_discover(self):
        self.discover_calls += 1

    def _enqueue_accounts(self, account_ids, addresses):
        self.enqueued.append((list(account_ids), list(addresses)))


@unittest.skipIf(crypto.AESGCM is None, "cryptography not installed")
class MaddyRelayEndpointsTests(unittest.TestCase):
    def setUp(self):
        from fastapi.testclient import TestClient

        self.tmp = tempfile.mkdtemp(prefix="relay-api-test-")
        self.reads = ReadStateStore(os.path.join(self.tmp, "reads.db"))
        main_mod.app.dependency_overrides[main_mod.require_admin] = lambda: None
        main_mod.app.dependency_overrides[main_mod.require_admin_write] = lambda: None
        main_mod.app.dependency_overrides[main_mod.require_admin_write_csrf] = lambda: None
        self.client = TestClient(main_mod.app)

    def tearDown(self):
        main_mod.app.dependency_overrides.clear()
        main_mod.app.state.proxy_http_client = None
        main_mod.app.state.http_client = None
        try:
            self.reads.close()
        finally:
            shutil.rmtree(self.tmp, ignore_errors=True)

    def _wire(self, pool, watcher=None, proxy_client=None):
        main_mod.app.state.pg_pool = pool
        main_mod.app.state.reads = self.reads
        main_mod.app.state.master_key = KEY
        main_mod.app.state.idle_watcher = watcher
        main_mod.app.state.event_hub = EventHub()
        main_mod.app.state.http_client = proxy_client
        main_mod.app.state.proxy_http_client = proxy_client

    def test_provision_happy_path_returns_version_and_no_plaintext(self):
        pool = FakeRelayPool(accounts=[
            {
                "id": 46,
                "name": "iCloud 46",
                "email": "user46@icloud.com",
                "enabled": True,
                "mailbox_type": "icloud",
                "imap_host": "imap.mail.me.com",
                "imap_port": 993,
                "imap_username": "user46@icloud.com",
                "password_ciphertext": "",
            },
        ])
        self._wire(pool)

        with mock.patch.object(
            main_mod,
            "provision_relay_mailbox",
            return_value={
                "ok": True,
                "address": "hme46@yuond.test",
                "imap_host": "mail.example.org",
                "imap_port": 993,
                "password": "ultra-secret-password-xyz",
                "uid_validity": 11223344,
            },
        ) as prov_mock:
            resp = self.client.post(
                f"{main_mod.API_PREFIX}/accounts/46/maddy-relay/provision",
                json={"domain": "yuond.test"},
            )

        self.assertEqual(resp.status_code, 200)
        body = resp.json()
        self.assertEqual(body["address"], "hme46@yuond.test")
        self.assertEqual(body["imap_host"], "mail.example.org")
        self.assertEqual(body["imap_port"], 993)
        self.assertEqual(body["status"], "provisioned")
        self.assertTrue(len(body["version"]) >= 16)
        self.assertNotIn("password", resp.text)
        self.assertNotIn("ultra-secret-password-xyz", resp.text)
        self.assertEqual(resp.headers.get("cache-control"), "no-store")
        prov_mock.assert_called_once_with(main_mod.MADDY_ADMIN_SOCKET, "hme46", "yuond.test")

        staged = self.reads.get_staged_maddy_relay(46)
        self.assertIsNotNone(staged)
        assert staged is not None
        self.assertEqual(staged["state"], "ready")
        self.assertEqual(staged["version"], body["version"])
        self.assertEqual(
            crypto.decrypt_imap_password(KEY, staged["password_ciphertext"]),
            "ultra-secret-password-xyz",
        )

    def test_provision_already_bound_returns_already_bound_without_calling_helper(self):
        pool = FakeRelayPool(accounts=[
            {
                "id": 45,
                "name": "iCloud 45",
                "email": "user45@icloud.com",
                "enabled": True,
                "mailbox_type": "icloud",
                "imap_host": "mail.example.org",
                "imap_port": 993,
                "imap_username": "hem45@yuond.test",
                "password_ciphertext": "v1.existing",
            },
        ])
        self._wire(pool)

        with mock.patch.object(main_mod, "provision_relay_mailbox") as prov_mock:
            resp = self.client.post(
                f"{main_mod.API_PREFIX}/accounts/45/maddy-relay/provision",
                json={"domain": "yuond.test", "local_part": "hem45"},
            )

        self.assertEqual(resp.status_code, 200)
        self.assertEqual(
            resp.json(),
            {
                "address": "hem45@yuond.test",
                "imap_host": "mail.example.org",
                "imap_port": 993,
                "status": "already_bound",
                "version": "",
            },
        )
        prov_mock.assert_not_called()

    def test_provision_helper_failure_cleans_up_reservation(self):
        pool = FakeRelayPool(accounts=[
            {
                "id": 46,
                "name": "iCloud 46",
                "email": "user46@icloud.com",
                "enabled": True,
                "mailbox_type": "icloud",
                "imap_host": "imap.mail.me.com",
                "imap_port": 993,
                "imap_username": "user46@icloud.com",
            },
        ])
        self._wire(pool)

        with mock.patch.object(
            main_mod,
            "provision_relay_mailbox",
            return_value={"ok": False, "error": "mailbox_already_exists"},
        ):
            resp = self.client.post(
                f"{main_mod.API_PREFIX}/accounts/46/maddy-relay/provision",
                json={"domain": "yuond.test", "local_part": "hme46"},
            )

        self.assertEqual(resp.status_code, 409)
        self.assertIsNone(self.reads.get_staged_maddy_relay(46))

    def test_provision_rejects_custom_account_and_conflicts(self):
        pool = FakeRelayPool(
            accounts=[
                {
                    "id": 1,
                    "name": "Custom",
                    "email": "custom@yuond.test",
                    "enabled": True,
                    "mailbox_type": "custom",
                    "imap_host": "mail.example.org",
                    "imap_port": 993,
                    "imap_username": "inbox@yuond.test",
                },
                {
                    "id": 45,
                    "name": "iCloud 45",
                    "email": "u45@icloud.com",
                    "enabled": True,
                    "mailbox_type": "icloud",
                    "imap_host": "mail.example.org",
                    "imap_port": 993,
                    "imap_username": "hem45@yuond.test",
                },
                {
                    "id": 46,
                    "name": "iCloud 46",
                    "email": "u46@icloud.com",
                    "enabled": True,
                    "mailbox_type": "icloud",
                    "imap_host": "imap.mail.me.com",
                    "imap_port": 993,
                    "imap_username": "u46@icloud.com",
                },
            ],
            aliases=[{"id": 100, "address": "taken@yuond.test"}],
        )
        self._wire(pool)

        with mock.patch.object(main_mod, "provision_relay_mailbox") as prov_mock:
            self.assertEqual(
                self.client.post(
                    f"{main_mod.API_PREFIX}/accounts/1/maddy-relay/provision",
                    json={"domain": "yuond.test", "local_part": "hme1"},
                ).status_code,
                400,
            )
            self.assertEqual(
                self.client.post(
                    f"{main_mod.API_PREFIX}/accounts/999/maddy-relay/provision",
                    json={"domain": "yuond.test"},
                ).status_code,
                404,
            )
            self.assertEqual(
                self.client.post(
                    f"{main_mod.API_PREFIX}/accounts/46/maddy-relay/provision",
                    json={"domain": "yuond.test", "local_part": "taken"},
                ).status_code,
                409,
            )
            self.assertEqual(
                self.client.post(
                    f"{main_mod.API_PREFIX}/accounts/46/maddy-relay/provision",
                    json={"domain": "yuond.test", "local_part": "hem45"},
                ).status_code,
                409,
            )
            self.assertEqual(
                self.client.post(
                    f"{main_mod.API_PREFIX}/accounts/46/maddy-relay/provision",
                    json={"domain": "yuond.test", "local_part": "inbox"},
                ).status_code,
                400,
            )
            prov_mock.assert_not_called()

    def test_concurrent_cross_account_provision_same_address_only_one_wins(self):
        pool = FakeRelayPool(accounts=[
            {
                "id": 46,
                "name": "iCloud 46",
                "email": "u46@icloud.com",
                "enabled": True,
                "mailbox_type": "icloud",
                "imap_host": "imap.mail.me.com",
                "imap_port": 993,
                "imap_username": "u46@icloud.com",
            },
            {
                "id": 47,
                "name": "iCloud 47",
                "email": "u47@icloud.com",
                "enabled": True,
                "mailbox_type": "icloud",
                "imap_host": "imap.mail.me.com",
                "imap_port": 993,
                "imap_username": "u47@icloud.com",
            },
        ])
        self._wire(pool)
        helper_calls = 0

        def slow_helper(sock, lp, dom):
            nonlocal helper_calls
            helper_calls += 1
            time.sleep(0.15)
            return {
                "ok": True,
                "address": f"{lp}@{dom}",
                "imap_host": "mail.example.org",
                "imap_port": 993,
                "password": "concurrent-secret-pw",
                "uid_validity": 333444,
            }

        async def run_race():
            transport = httpx.ASGITransport(app=main_mod.app)
            async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as ac:
                return await asyncio.gather(
                    ac.post(
                        f"{main_mod.API_PREFIX}/accounts/46/maddy-relay/provision",
                        json={"domain": "yuond.test", "local_part": "shared99"},
                    ),
                    ac.post(
                        f"{main_mod.API_PREFIX}/accounts/47/maddy-relay/provision",
                        json={"domain": "yuond.test", "local_part": "shared99"},
                    ),
                )

        with mock.patch.object(main_mod, "provision_relay_mailbox", side_effect=slow_helper):
            r46, r47 = asyncio.run(run_race())

        statuses = sorted([r46.status_code, r47.status_code])
        self.assertEqual(statuses, [200, 409])
        self.assertEqual(helper_calls, 1)

    def test_verification_code_prefers_staged_and_passes_min_received_ts(self):
        ct_staged = crypto.encrypt_imap_password(KEY, "staged-pw")
        ct_bound = crypto.encrypt_imap_password(KEY, "bound-pw")
        saved = self.reads.save_staged_maddy_relay(
            46, "hme46@yuond.test", "mail.example.org", 993, ct_staged
        )

        pool = FakeRelayPool(accounts=[
            {
                "id": 45,
                "email": "u45@icloud.com",
                "imap_host": "mail.example.org",
                "imap_port": 993,
                "imap_username": "hem45@yuond.test",
                "password_ciphertext": ct_bound,
            },
            {
                "id": 47,
                "email": "u47@icloud.com",
                "imap_host": "imap.mail.me.com",
                "imap_port": 993,
                "imap_username": "u47@icloud.com",
                "password_ciphertext": ct_bound,
            },
        ])
        self._wire(pool)

        with mock.patch.object(
            main_mod,
            "_fetch_apple_verification_code_sync",
            return_value={
                "address": "hme46@yuond.test",
                "found": True,
                "code": "374217",
                "subject": "验证您的电子邮件地址",
                "received_at": "2026-12-25 09:44:47",
            },
        ) as fetch_mock:
            r1 = self.client.get(
                f"{main_mod.API_PREFIX}/accounts/46/maddy-relay/verification-code",
                params={"address": "hme46@yuond.test", "version": saved["version"]},
            )
        self.assertEqual(r1.status_code, 200)
        self.assertEqual(r1.json()["code"], "374217")
        self.assertEqual(fetch_mock.call_args[0][0], "hme46@yuond.test")
        self.assertEqual(fetch_mock.call_args[0][1], "staged-pw")
        self.assertEqual(fetch_mock.call_args[0][6], saved["created_at"] - 60)

        # Address or version mismatch returns 409 without querying IMAP
        with mock.patch.object(main_mod, "_fetch_apple_verification_code_sync") as no_call:
            r_bad_addr = self.client.get(
                f"{main_mod.API_PREFIX}/accounts/46/maddy-relay/verification-code",
                params={"address": "other@yuond.test", "version": saved["version"]},
            )
            self.assertEqual(r_bad_addr.status_code, 409)
            r_bad_ver = self.client.get(
                f"{main_mod.API_PREFIX}/accounts/46/maddy-relay/verification-code",
                params={"address": "hme46@yuond.test", "version": "wrong-ver"},
            )
            self.assertEqual(r_bad_ver.status_code, 409)
            no_call.assert_not_called()

        with mock.patch.object(
            main_mod,
            "_fetch_apple_verification_code_sync",
            return_value={
                "address": "hem45@yuond.test",
                "found": False,
                "code": "",
                "subject": "",
                "received_at": "",
            },
        ) as fetch_mock2:
            r2 = self.client.get(
                f"{main_mod.API_PREFIX}/accounts/45/maddy-relay/verification-code"
            )
        self.assertEqual(r2.status_code, 200)
        self.assertFalse(r2.json()["found"])
        # Bound account also enforces 15-minute freshness floor
        self.assertIsNotNone(fetch_mock2.call_args[0][6])
        self.assertLessEqual(
            abs(fetch_mock2.call_args[0][6] - (int(time.time()) - main_mod.APPLE_VERIFY_CODE_MAX_AGE_S)),
            5,
        )

        r3 = self.client.get(
            f"{main_mod.API_PREFIX}/accounts/47/maddy-relay/verification-code"
        )
        self.assertEqual(r3.status_code, 404)

    def test_bind_version_and_address_mismatch_return_409(self):
        ct = crypto.encrypt_imap_password(KEY, "relay-pw")
        saved = self.reads.save_staged_maddy_relay(
            46, "hme46@yuond.test", "mail.example.org", 993, ct, version="ver-abc"
        )
        pool = FakeRelayPool(accounts=[
            {
                "id": 46,
                "email": "u46@icloud.com",
                "mailbox_type": "icloud",
                "imap_host": "imap.mail.me.com",
                "imap_port": 993,
                "imap_username": "u46@icloud.com",
                "password_ciphertext": "v1.old",
            }
        ])
        self._wire(pool)

        with mock.patch.object(main_mod, "_verify_local_maddy_imaps") as verify_mock:
            r_bad_ver = self.client.post(
                f"{main_mod.API_PREFIX}/accounts/46/maddy-relay/bind",
                json={"address": "hme46@yuond.test", "version": "ver-wrong"},
            )
            self.assertEqual(r_bad_ver.status_code, 409)

            r_bad_addr = self.client.post(
                f"{main_mod.API_PREFIX}/accounts/46/maddy-relay/bind",
                json={"address": "other@yuond.test", "version": saved["version"]},
            )
            self.assertEqual(r_bad_addr.status_code, 409)
            verify_mock.assert_not_called()

    def test_bind_blocks_uid_validity_conflict_and_preserves_data(self):
        ct = crypto.encrypt_imap_password(KEY, "relay-pw")
        self.reads.save_staged_maddy_relay(46, "hme46@yuond.test", "mail.example.org", 993, ct)
        pool = FakeRelayPool(
            accounts=[
                {
                    "id": 46,
                    "email": "u46@icloud.com",
                    "mailbox_type": "icloud",
                    "imap_host": "imap.mail.me.com",
                    "imap_port": 993,
                    "imap_username": "u46@icloud.com",
                    "password_ciphertext": "v1.old",
                }
            ],
            archived_messages=[{"account_id": 46, "uid_validity": 777777}],
            imap_sync_states=[{"account_id": 46, "last_uid": 10}],
            imap_seen_tasks=[{"account_id": 46, "uid": 10}],
        )
        watcher = FakeRelayWatcher()
        self._wire(pool, watcher=watcher)

        with mock.patch.object(main_mod, "_verify_local_maddy_imaps", return_value=777777):
            resp = self.client.post(f"{main_mod.API_PREFIX}/accounts/46/maddy-relay/bind")

        self.assertEqual(resp.status_code, 409)
        self.assertEqual(pool.commits, 0)
        self.assertEqual(pool.rollbacks, 1)
        self.assertEqual(pool.accounts[46]["imap_host"], "imap.mail.me.com")
        self.assertEqual(len(pool.imap_sync_states), 1)
        self.assertEqual(len(pool.imap_seen_tasks), 1)
        self.assertIsNotNone(self.reads.get_staged_maddy_relay(46))
        self.assertEqual(watcher.discover_calls, 0)

    def test_bind_happy_path_uses_for_update_and_idempotent_retry_and_nonfatal_sqlite_cleanup(self):
        ct = crypto.encrypt_imap_password(KEY, "relay-pw")
        saved = self.reads.save_staged_maddy_relay(
            46, "hme46@yuond.test", "mail.example.org", 993, ct, version="ver-ok"
        )
        pool = FakeRelayPool(
            accounts=[
                {
                    "id": 46,
                    "email": "u46@icloud.com",
                    "mailbox_type": "icloud",
                    "imap_host": "imap.mail.me.com",
                    "imap_port": 993,
                    "imap_username": "u46@icloud.com",
                    "password_ciphertext": "v1.old",
                    "last_sync_status": "error",
                    "last_sync_error": "auth failed",
                    "updated_at": 1,
                }
            ],
            archived_messages=[{"account_id": 46, "uid_validity": 100001}],
            imap_sync_states=[{"account_id": 46, "last_uid": 10}, {"account_id": 99, "last_uid": 5}],
            imap_seen_tasks=[{"account_id": 46, "uid": 10}, {"account_id": 99, "uid": 5}],
            apple_web_sessions=[{"account_id": 46, "token": "keep-me"}],
        )
        watcher = FakeRelayWatcher()
        self._wire(pool, watcher=watcher)

        r404 = self.client.post(f"{main_mod.API_PREFIX}/accounts/99/maddy-relay/bind")
        self.assertEqual(r404.status_code, 404)

        # Simulate SQLite cleanup error after PG commit -> MUST still return 200 (never 500)
        with mock.patch.object(main_mod, "_verify_local_maddy_imaps", return_value=200002), \
                mock.patch.object(self.reads, "adelete_staged_maddy_relay", side_effect=RuntimeError("sqlite locked")):
            resp = self.client.post(
                f"{main_mod.API_PREFIX}/accounts/46/maddy-relay/bind",
                json={"address": "hme46@yuond.test", "version": saved["version"]},
            )

        self.assertEqual(resp.status_code, 200)
        expected = {
            "bound": True,
            "account_id": 46,
            "address": "hme46@yuond.test",
            "imap_host": "mail.example.org",
            "imap_port": 993,
        }
        self.assertEqual(resp.json(), expected)
        self.assertEqual(pool.commits, 1)
        self.assertEqual(pool.rollbacks, 0)

        # Verify FOR UPDATE used on aliases & accounts conflict checks inside transaction
        sqls = [q for q, _ in pool.executed]
        self.assertTrue(any("from aliases where lower(address::text) = %s for update" in q for q in sqls))
        self.assertTrue(any("from accounts where lower(imap_username) = %s and id <> %s for update" in q for q in sqls))

        acct = pool.accounts[46]
        self.assertEqual(acct["imap_host"], "mail.example.org")
        self.assertEqual(acct["imap_port"], 993)
        self.assertEqual(acct["imap_username"], "hme46@yuond.test")
        self.assertEqual(acct["password_ciphertext"], ct)
        self.assertEqual(acct["last_sync_status"], "pending")
        self.assertEqual(acct["last_sync_error"], "")
        self.assertGreater(acct["updated_at"], 1_000_000_000_000_000_000)

        self.assertEqual(pool.imap_sync_states, [{"account_id": 99, "last_uid": 5}])
        self.assertEqual(pool.imap_seen_tasks, [{"account_id": 99, "uid": 5}])
        self.assertEqual(pool.archived_messages, [{"account_id": 46, "uid_validity": 100001}])
        self.assertEqual(pool.apple_web_sessions, [{"account_id": 46, "token": "keep-me"}])
        self.assertEqual(watcher.discover_calls, 1)
        self.assertEqual(watcher.enqueued, [([46], [])])

        # Retry 1: staged still existed due to earlier cleanup failure -> idempotent 200 and cleans up staged!
        with mock.patch.object(main_mod, "_verify_local_maddy_imaps", return_value=200002):
            retry1 = self.client.post(
                f"{main_mod.API_PREFIX}/accounts/46/maddy-relay/bind",
                json={"address": "hme46@yuond.test", "version": saved["version"]},
            )
        self.assertEqual(retry1.status_code, 200)
        self.assertEqual(retry1.json(), expected)
        self.assertEqual(pool.commits, 1)  # no duplicate PG commit
        self.assertIsNone(self.reads.get_staged_maddy_relay(46))

        # Retry 2: staged is now gone, account already bound to hme46@yuond.test -> still idempotent 200!
        retry2 = self.client.post(
            f"{main_mod.API_PREFIX}/accounts/46/maddy-relay/bind",
            json={"address": "hme46@yuond.test", "version": saved["version"]},
        )
        self.assertEqual(retry2.status_code, 200)
        self.assertEqual(retry2.json(), expected)

        # Retry 3: even if ANOTHER staged address (A) still exists for account 46,
        # retrying bind or reading verification-code for the already-bound address B succeeds!
        ct_other = crypto.encrypt_imap_password(KEY, "other-staged-pw")
        self.reads.save_staged_maddy_relay(
            46, "hme46a@yuond.test", "mail.example.org", 993, ct_other, version="ver-a"
        )
        retry3 = self.client.post(
            f"{main_mod.API_PREFIX}/accounts/46/maddy-relay/bind",
            json={"address": "hme46@yuond.test", "version": saved["version"]},
        )
        self.assertEqual(retry3.status_code, 200)
        self.assertEqual(retry3.json(), expected)
        with mock.patch.object(
            main_mod,
            "_fetch_apple_verification_code_sync",
            return_value={
                "address": "hme46@yuond.test",
                "found": False,
                "code": "",
                "subject": "",
                "received_at": "",
            },
        ) as bound_fetch:
            vc_bound = self.client.get(
                f"{main_mod.API_PREFIX}/accounts/46/maddy-relay/verification-code",
                params={"address": "hme46@yuond.test"},
            )
        self.assertEqual(vc_bound.status_code, 200)
        self.assertEqual(bound_fetch.call_args[0][0], "hme46@yuond.test")


@unittest.skipIf(crypto.AESGCM is None, "cryptography not installed")
class MaddyRelayRealCsrfTests(unittest.TestCase):
    """Tests require_admin_write_csrf WITHOUT overriding auth/CSRF dependencies."""

    def setUp(self):
        from fastapi.testclient import TestClient

        self.tmp = tempfile.mkdtemp(prefix="relay-csrf-test-")
        self.reads = ReadStateStore(os.path.join(self.tmp, "reads.db"))
        main_mod.app.dependency_overrides.clear()
        main_mod._auth_cache.clear()
        self.client = TestClient(main_mod.app)

    def tearDown(self):
        main_mod.app.dependency_overrides.clear()
        main_mod._auth_cache.clear()
        main_mod.app.state.proxy_http_client = None
        main_mod.app.state.http_client = None
        try:
            self.reads.close()
        finally:
            shutil.rmtree(self.tmp, ignore_errors=True)

    def _make_session_client(self, csrf_token: str = "valid-csrf-xyz", status_code: int = 200):
        def handler(request: httpx.Request) -> httpx.Response:
            if status_code != 200:
                return httpx.Response(status_code, json={"error": "unauthorized"})
            return httpx.Response(200, json={"data": {"csrf_token": csrf_token}})

        return httpx.AsyncClient(transport=httpx.MockTransport(handler))

    def test_provision_and_bind_enforce_strict_csrf_token(self):
        pool = FakeRelayPool(accounts=[
            {
                "id": 45,
                "name": "iCloud 45",
                "email": "u45@icloud.com",
                "enabled": True,
                "mailbox_type": "icloud",
                "imap_host": "mail.example.org",
                "imap_port": 993,
                "imap_username": "hem45@yuond.test",
                "password_ciphertext": "v1.existing",
            },
        ])
        proxy = self._make_session_client("secret-csrf-token-999")
        main_mod.app.state.pg_pool = pool
        main_mod.app.state.reads = self.reads
        main_mod.app.state.master_key = KEY
        main_mod.app.state.idle_watcher = None
        main_mod.app.state.event_hub = EventHub()
        main_mod.app.state.proxy_http_client = proxy
        main_mod.app.state.http_client = proxy

        base_headers = {
            "Host": "console.example.org",
            "Origin": "https://console.example.org",
            "Sec-Fetch-Site": "same-origin",
            "Cookie": "icloud_admin_session=abc123",
        }
        try:
            # 1. Missing X-CSRF-Token -> 403 on provision & bind
            self.assertEqual(
                self.client.post(
                    f"{main_mod.API_PREFIX}/accounts/45/maddy-relay/provision",
                    json={"domain": "yuond.test", "local_part": "hem45"},
                    headers=base_headers,
                ).status_code,
                403,
            )
            self.assertEqual(
                self.client.post(
                    f"{main_mod.API_PREFIX}/accounts/45/maddy-relay/bind",
                    json={"address": "hem45@yuond.test"},
                    headers=base_headers,
                ).status_code,
                403,
            )

            # 2. Wrong X-CSRF-Token -> 403 on provision & bind
            wrong_hdrs = {**base_headers, "X-CSRF-Token": "wrong-token"}
            self.assertEqual(
                self.client.post(
                    f"{main_mod.API_PREFIX}/accounts/45/maddy-relay/provision",
                    json={"domain": "yuond.test", "local_part": "hem45"},
                    headers=wrong_hdrs,
                ).status_code,
                403,
            )
            self.assertEqual(
                self.client.post(
                    f"{main_mod.API_PREFIX}/accounts/45/maddy-relay/bind",
                    json={"address": "hem45@yuond.test"},
                    headers=wrong_hdrs,
                ).status_code,
                403,
            )

            # 3. Missing Cookie -> 401
            no_cookie_hdrs = {
                "Host": "console.example.org",
                "Origin": "https://console.example.org",
                "X-CSRF-Token": "secret-csrf-token-999",
            }
            self.assertEqual(
                self.client.post(
                    f"{main_mod.API_PREFIX}/accounts/45/maddy-relay/provision",
                    json={"domain": "yuond.test", "local_part": "hem45"},
                    headers=no_cookie_hdrs,
                ).status_code,
                401,
            )

            # 4. Correct X-CSRF-Token -> allowed (200) on both provision & bind
            ok_hdrs = {**base_headers, "X-CSRF-Token": "secret-csrf-token-999"}
            r_prov = self.client.post(
                f"{main_mod.API_PREFIX}/accounts/45/maddy-relay/provision",
                json={"domain": "yuond.test", "local_part": "hem45"},
                headers=ok_hdrs,
            )
            self.assertEqual(r_prov.status_code, 200)
            self.assertEqual(r_prov.json()["status"], "already_bound")

            r_bind = self.client.post(
                f"{main_mod.API_PREFIX}/accounts/45/maddy-relay/bind",
                json={"address": "hem45@yuond.test"},
                headers=ok_hdrs,
            )
            self.assertEqual(r_bind.status_code, 200)
            self.assertTrue(r_bind.json()["bound"])
        finally:
            asyncio.run(proxy.aclose())


if __name__ == "__main__":
    unittest.main()

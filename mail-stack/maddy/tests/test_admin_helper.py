import concurrent.futures
import contextlib
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
HELPER_PATH = ROOT / "maddy-admin-helper.py"

_spec = importlib.util.spec_from_file_location("maddy_admin_helper", HELPER_PATH)
helper = importlib.util.module_from_spec(_spec)
sys.modules["maddy_admin_helper"] = helper
_spec.loader.exec_module(helper)


CONF_TEXT = """
$(hostname) = mail.example.org
$(local_domains) = yuond.test Example.COM lyxyqz.com
"""


class ValidateDomainTests(unittest.TestCase):
    def test_normalizes_valid_domains(self):
        self.assertEqual(helper.validate_domain("  Example.COM "), "example.com")
        self.assertEqual(helper.validate_domain("@example.com"), "example.com")
        self.assertEqual(helper.validate_domain(".example.com."), "example.com")
        self.assertEqual(helper.validate_domain("a.b-c.example.com"), "a.b-c.example.com")

    def test_label_length_limit_is_63(self):
        max_label = "a" * 63 + ".com"
        self.assertEqual(helper.validate_domain(max_label), max_label)
        with self.assertRaises(ValueError):
            helper.validate_domain("a" * 64 + ".com")
        with self.assertRaises(ValueError):
            helper.validate_domain("ok.com." + "b" * 64)

    def test_rejects_invalid_and_injection_domains(self):
        bad = [
            "",
            "com",
            "a.com;rm -rf /",
            "a.com && id",
            "a.com`id`",
            "$(id).com",
            "-flag.com",
            "flag-.com",
            "..com",
            "a..com",
            "a b.com",
            "a.com/x",
            "a.com:25",
            "a.com\nb.com",
            "a" * 250 + ".com",
            None,
            123,
        ]
        for raw in bad:
            with self.subTest(raw=raw):
                with self.assertRaises(ValueError):
                    helper.validate_domain(raw)


class ParseLocalDomainsTests(unittest.TestCase):
    def test_parses_conf(self):
        self.assertEqual(
            helper.parse_local_domains(CONF_TEXT),
            ["yuond.test", "example.com", "lyxyqz.com"],
        )

    def test_missing_macro(self):
        self.assertEqual(helper.parse_local_domains("$(hostname) = mail.example.com\n"), [])


class HandleRequestTests(unittest.TestCase):
    def test_list_domains(self):
        with tempfile.TemporaryDirectory() as tmp:
            conf = Path(tmp) / "maddy.conf"
            conf.write_text(CONF_TEXT, encoding="utf-8")
            resp = helper.handle_request({"action": "list_domains"}, conf_path=str(conf))
        self.assertEqual(
            resp,
            {"ok": True, "domains": ["yuond.test", "example.com", "lyxyqz.com"]},
        )

    def test_list_domains_missing_file(self):
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            resp = helper.handle_request(
                {"action": "list_domains"}, conf_path="/nonexistent/maddy.conf"
            )
        self.assertFalse(resp["ok"])
        self.assertIn("error", resp)
        self.assertNotIn("/nonexistent", resp["error"])

    def test_add_domain_uses_shell_false_arg_list(self):
        proc = subprocess.CompletedProcess(
            args=["/opt/maddy/add-domain.sh", "example.com"],
            returncode=0,
            stdout="added example.com\n",
            stderr="",
        )
        with mock.patch.object(helper.subprocess, "run", return_value=proc) as run:
            resp = helper.handle_request(
                {"action": "add_domain", "domain": " Example.COM "},
                add_domain_script="/opt/maddy/add-domain.sh",
            )
        self.assertEqual(
            resp,
            {
                "ok": True,
                "domain": "example.com",
                "mailbox": "inbox@example.com",
                "output": "added example.com",
            },
        )
        run.assert_called_once()
        args, kwargs = run.call_args
        self.assertEqual(args[0], ["/opt/maddy/add-domain.sh", "example.com"])
        self.assertIs(kwargs["shell"], False)

    def test_add_domain_script_failure_logs_details_and_returns_concise_error(self):
        proc = subprocess.CompletedProcess(
            args=[], returncode=2, stdout="internal stdout detail", stderr="maddy restart failed"
        )
        err = io.StringIO()
        with mock.patch.object(helper.subprocess, "run", return_value=proc), \
                contextlib.redirect_stderr(err):
            resp = helper.handle_request(
                {"action": "add_domain", "domain": "example.com"},
                add_domain_script="/opt/maddy/add-domain.sh",
            )
        self.assertFalse(resp["ok"])
        self.assertIn("exit 2", resp["error"])
        self.assertNotIn("maddy restart failed", resp["error"])
        self.assertIn("maddy restart failed", err.getvalue())

    def test_add_domain_rejects_injection_without_running_script(self):
        with mock.patch.object(helper.subprocess, "run") as run:
            resp = helper.handle_request(
                {"action": "add_domain", "domain": "a.com;rm -rf /"},
                add_domain_script="/opt/maddy/add-domain.sh",
            )
        self.assertFalse(resp["ok"])
        run.assert_not_called()

    def test_unknown_action_rejected(self):
        for payload in (
            {"action": "restart_maddy"},
            {"action": "del_domain", "domain": "example.com"},
            {"action": ""},
            {},
            "not-a-dict",
        ):
            with self.subTest(payload=payload):
                resp = helper.handle_request(payload, conf_path="/nonexistent")
                self.assertFalse(resp["ok"])
                self.assertIn("error", resp)


class ConcurrencyTests(unittest.TestCase):
    def test_add_domain_calls_are_serialized(self):
        active = 0
        max_active = 0
        guard = threading.Lock()

        def fake_run(*args, **kwargs):
            nonlocal active, max_active
            with guard:
                active += 1
                max_active = max(max_active, active)
            time.sleep(0.1)
            with guard:
                active -= 1
            return subprocess.CompletedProcess(
                args=args[0], returncode=0, stdout="ok\n", stderr=""
            )

        results = []
        results_lock = threading.Lock()

        def call_helper(domain):
            resp = helper.handle_request(
                {"action": "add_domain", "domain": domain},
                add_domain_script="/opt/maddy/add-domain.sh",
            )
            with results_lock:
                results.append(resp)

        with mock.patch.object(helper.subprocess, "run", side_effect=fake_run):
            threads = [
                threading.Thread(target=call_helper, args=(f"d{i}.example.com",))
                for i in range(4)
            ]
            for t in threads:
                t.start()
            for t in threads:
                t.join()

        self.assertEqual(len(results), 4)
        self.assertTrue(all(r["ok"] for r in results))
        self.assertEqual(max_active, 1)

    def test_lock_released_after_script_error(self):
        with mock.patch.object(helper.subprocess, "run", side_effect=OSError("boom")):
            err = io.StringIO()
            with contextlib.redirect_stderr(err):
                resp = helper.handle_request(
                    {"action": "add_domain", "domain": "example.com"},
                    add_domain_script="/opt/maddy/add-domain.sh",
                )
        self.assertFalse(resp["ok"])
        self.assertFalse(helper.ADD_DOMAIN_LOCK.locked())


class BoundedExecutorTests(unittest.TestCase):
    def test_max_workers_is_four(self):
        self.assertEqual(helper.MAX_WORKERS, 4)

    def test_saturated_pool_rejects_connection_cleanly(self):
        class FakeConn:
            def __init__(self):
                self.sent = b""
                self.closed = False

            def settimeout(self, t):
                pass

            def sendall(self, b):
                self.sent += b

            def close(self):
                self.closed = True

        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as ex:
            slots = threading.BoundedSemaphore(4)
            for _ in range(4):
                self.assertTrue(slots.acquire(blocking=False))
            conn = FakeConn()
            ok = helper.dispatch_connection(
                conn, ex, slots, conf_path=None, add_domain_script=None
            )
            self.assertFalse(ok)
            self.assertTrue(conn.closed)
            resp = json.loads(conn.sent.decode("utf-8").strip())
            self.assertFalse(resp["ok"])
            self.assertIn("busy", resp["error"])
            for _ in range(4):
                slots.release()

    def test_dispatch_runs_handler_and_releases_slot(self):
        class FakeConn:
            def __init__(self, data):
                self._data = data
                self.sent = b""
                self.closed = False

            def settimeout(self, t):
                pass

            def recv(self, n):
                chunk, self._data = self._data[:n], self._data[n:]
                return chunk

            def sendall(self, b):
                self.sent += b

            def close(self):
                self.closed = True

        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as ex:
            slots = threading.BoundedSemaphore(1)
            conn = FakeConn(b'{"action":"unknown"}\n')
            ok = helper.dispatch_connection(
                conn, ex, slots, conf_path=None, add_domain_script=None
            )
            self.assertTrue(ok)
            deadline = time.time() + 5
            while not conn.closed and time.time() < deadline:
                time.sleep(0.01)
            self.assertTrue(conn.closed)
            resp = json.loads(conn.sent.decode("utf-8").strip())
            self.assertFalse(resp["ok"])
            self.assertTrue(slots.acquire(blocking=False))
            slots.release()


class StartupPermissionTests(unittest.TestCase):
    def test_socket_dir_uses_0750_and_socket_uses_0660(self):
        with mock.patch.object(helper, "_is_root", return_value=False), \
                mock.patch.object(helper.os, "makedirs"), \
                mock.patch.object(helper.os, "chown", create=True), \
                mock.patch.object(helper.os, "chmod") as chmod_dir:
            helper.prepare_socket_dir("/run/maddy-admin", 10001)
        chmod_dir.assert_called_once_with("/run/maddy-admin", 0o750)

        with mock.patch.object(helper, "_is_root", return_value=False), \
                mock.patch.object(helper.os, "chown", create=True), \
                mock.patch.object(helper.os, "chmod") as chmod_sock:
            helper.secure_socket_path("/run/maddy-admin/admin.sock", 10001)
        chmod_sock.assert_called_once_with("/run/maddy-admin/admin.sock", 0o660)

    def test_root_dir_permission_failure_fails_fast(self):
        with tempfile.TemporaryDirectory() as tmp:
            sock_dir = os.path.join(tmp, "maddy-admin")
            with mock.patch.object(helper, "_is_root", return_value=True), \
                    mock.patch.object(helper.os, "chown", create=True), \
                    mock.patch.object(helper.os, "chmod", side_effect=OSError("denied")):
                with self.assertRaises(RuntimeError):
                    helper.prepare_socket_dir(sock_dir, 10001)

    def test_root_socket_permission_failure_fails_fast(self):
        with tempfile.TemporaryDirectory() as tmp:
            sock = os.path.join(tmp, "admin.sock")
            Path(sock).write_text("", encoding="utf-8")
            with mock.patch.object(helper, "_is_root", return_value=True), \
                    mock.patch.object(helper.os, "chown", create=True), \
                    mock.patch.object(helper.os, "chmod", side_effect=OSError("denied")):
                with self.assertRaises(RuntimeError):
                    helper.secure_socket_path(sock, 10001)

    def test_serve_fails_fast_on_root_permission_error(self):
        with tempfile.TemporaryDirectory() as tmp:
            sock = os.path.join(tmp, "sub", "admin.sock")
            with mock.patch.object(helper, "_is_root", return_value=True), \
                    mock.patch.object(helper.os, "chown", create=True), \
                    mock.patch.object(helper.os, "chmod", side_effect=OSError("denied")):
                with self.assertRaises(RuntimeError):
                    helper.serve(sock)

    def test_non_root_permission_error_is_not_fatal(self):
        with tempfile.TemporaryDirectory() as tmp:
            sock_dir = os.path.join(tmp, "maddy-admin")
            with mock.patch.object(helper, "_is_root", return_value=False), \
                    mock.patch.object(helper.os, "chown", create=True), \
                    mock.patch.object(helper.os, "chmod", side_effect=OSError("denied")):
                helper.prepare_socket_dir(sock_dir, 10001)
            self.assertTrue(os.path.isdir(sock_dir))


class SocketFramingTests(unittest.TestCase):
    def test_round_trip_single_line_json(self):
        class FakeConn:
            def __init__(self, data: bytes):
                self._data = data
                self.sent = b""

            def settimeout(self, t):
                pass

            def recv(self, n):
                chunk, self._data = self._data[:n], self._data[n:]
                return chunk

            def sendall(self, b):
                self.sent += b

            def close(self):
                pass

        conn = FakeConn(b'{"action":"list_domains"}\n')
        with tempfile.TemporaryDirectory() as tmp:
            conf = Path(tmp) / "maddy.conf"
            conf.write_text(CONF_TEXT, encoding="utf-8")
            helper._handle_connection(conn, conf_path=str(conf), add_domain_script=None)
        resp = json.loads(conn.sent.decode("utf-8").strip())
        self.assertTrue(resp["ok"])
        self.assertIn("yuond.test", resp["domains"])

    def test_oversized_request_rejected(self):
        class FakeConn:
            def __init__(self):
                self.sent = b""

            def settimeout(self, t):
                pass

            def recv(self, n):
                return b"x" * 2048

            def sendall(self, b):
                self.sent += b

            def close(self):
                pass

        conn = FakeConn()
        helper._handle_connection(conn, conf_path="/nonexistent", add_domain_script=None)
        resp = json.loads(conn.sent.decode("utf-8").strip())
        self.assertFalse(resp["ok"])
        self.assertIn("too large", resp["error"])


FULL_CONF_TEXT = """\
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

    default_destination {
        reject 550 5.1.1 "User doesn't exist"
    }
}
"""


class ProvisionRelayMailboxTests(unittest.TestCase):
    def test_validate_relay_local_part(self):
        self.assertEqual(helper.validate_relay_local_part("  HME46 "), "hme46")
        self.assertEqual(helper.validate_relay_local_part("a.b_c-1"), "a.b_c-1")
        for bad in (
            "",
            "a",
            "a" * 33,
            "-abc",
            ".abc",
            "_abc",
            "abc.",
            "ab..cd",
            "hme46@yuond.test",
            "hme 46",
            "hme;id",
            "inbox",
            "INBOX",
            "postmaster",
            "root",
            "abuse",
            "mailer-daemon",
            None,
            123,
        ):
            with self.subTest(raw=bad):
                with self.assertRaises(ValueError):
                    helper.validate_relay_local_part(bad)

    def test_ensure_relay_rule_in_conf_is_idempotent_and_before_catchall(self):
        updated, changed = helper.ensure_relay_rule_in_conf(
            FULL_CONF_TEXT, "hme46@yuond.test"
        )
        self.assertTrue(changed)
        pos_header = updated.index("msgpipeline local_routing {")
        pos_new = updated.index("destination hme46@yuond.test {")
        pos_catchall = updated.index("destination postmaster $(local_domains)")
        self.assertLess(pos_header, pos_new)
        self.assertLess(pos_new, pos_catchall)
        self.assertIn("deliver_to &local_mailboxes", updated[pos_new:pos_catchall])

        # Second insertion is strictly idempotent.
        updated2, changed2 = helper.ensure_relay_rule_in_conf(
            updated, "hme46@yuond.test"
        )
        self.assertFalse(changed2)
        self.assertEqual(updated2, updated)
        self.assertEqual(updated2.count("destination hme46@yuond.test {"), 1)

        # Already-existing hem45@yuond.test is also idempotent.
        same, changed3 = helper.ensure_relay_rule_in_conf(
            FULL_CONF_TEXT, "hem45@yuond.test"
        )
        self.assertFalse(changed3)
        self.assertEqual(same, FULL_CONF_TEXT)

    def test_rejects_unconfigured_domain_without_touching_conf_or_docker(self):
        with tempfile.TemporaryDirectory() as tmp:
            conf = Path(tmp) / "maddy.conf"
            conf.write_text(FULL_CONF_TEXT, encoding="utf-8")
            with mock.patch.object(helper.subprocess, "run") as run_mock:
                resp = helper.handle_request(
                    {
                        "action": "provision_relay_mailbox",
                        "local_part": "hme46",
                        "domain": "unknown.example.com",
                    },
                    conf_path=str(conf),
                )
            self.assertFalse(resp["ok"])
            self.assertIn("not configured", resp["error"])
            run_mock.assert_not_called()
            self.assertEqual(conf.read_text(encoding="utf-8"), FULL_CONF_TEXT)

    def test_full_provision_rejects_existing_mailbox_and_secret_not_logged(self):
        with tempfile.TemporaryDirectory() as tmp:
            conf = Path(tmp) / "maddy.conf"
            conf.write_text(FULL_CONF_TEXT, encoding="utf-8")

            creds_store: dict[str, str] = {}
            accts_store: set[str] = set()
            seen_calls: list[tuple[list[str], str | None]] = []

            def fake_run(args, *, shell=False, input=None, **kwargs):
                self.assertIs(shell, False)
                seen_calls.append((list(args), input))
                if args[:5] == ["docker", "exec", "maddy", "maddy", "-config"] and args[-1] == "verify-config":
                    tmp_name = os.path.basename(args[5])
                    self.assertTrue((Path(tmp) / tmp_name).is_file())
                    return subprocess.CompletedProcess(args, 0, stdout="", stderr="")
                if args[:5] == ["docker", "exec", "maddy", "maddy", "creds"] and args[5] == "list":
                    return subprocess.CompletedProcess(
                        args, 0, stdout="\n".join(sorted(creds_store)) + "\n", stderr=""
                    )
                if args[:6] == ["docker", "exec", "-i", "maddy", "maddy", "creds"] and args[6] == "create":
                    addr = args[7]
                    self.assertIsNotNone(input)
                    self.assertNotIn(input.strip(), args)
                    creds_store[addr] = input.strip()
                    return subprocess.CompletedProcess(args, 0, stdout="", stderr="")
                if args[:5] == ["docker", "exec", "maddy", "maddy", "imap-acct"] and args[5] == "list":
                    return subprocess.CompletedProcess(
                        args, 0, stdout="\n".join(sorted(accts_store)) + "\n", stderr=""
                    )
                if args[:5] == ["docker", "exec", "maddy", "maddy", "imap-acct"] and args[5] == "create":
                    accts_store.add(args[6])
                    return subprocess.CompletedProcess(args, 0, stdout="", stderr="")
                if args == ["docker", "restart", "maddy"]:
                    return subprocess.CompletedProcess(args, 0, stdout="maddy\n", stderr="")
                raise AssertionError(f"unexpected subprocess command: {args!r}")

            out_buf = io.StringIO()
            err_buf = io.StringIO()
            with mock.patch.object(helper.subprocess, "run", side_effect=fake_run), \
                    mock.patch.object(helper, "_wait_maddy_ready") as wait_mock, \
                    mock.patch.object(helper, "_verify_imaps_mailbox", return_value=987654321) as verify_mock, \
                    contextlib.redirect_stdout(out_buf), \
                    contextlib.redirect_stderr(err_buf):
                resp1 = helper.handle_request(
                    {
                        "action": "provision_relay_mailbox",
                        "local_part": " HME46 ",
                        "domain": "YUOND.TEST",
                    },
                    conf_path=str(conf),
                )
                first_pw = resp1["password"]
                # Second provision of the same address MUST be rejected without changing password.
                resp2 = helper.handle_request(
                    {
                        "action": "provision_relay_mailbox",
                        "local_part": "hme46",
                        "domain": "yuond.test",
                    },
                    conf_path=str(conf),
                )

            self.assertTrue(resp1["ok"])
            self.assertEqual(resp1["address"], "hme46@yuond.test")
            self.assertEqual(resp1["imap_host"], "mail.example.org")
            self.assertEqual(resp1["imap_port"], 993)
            self.assertEqual(resp1["uid_validity"], 987654321)
            self.assertGreaterEqual(len(first_pw), 24)

            self.assertEqual(resp2, {"ok": False, "error": "mailbox_already_exists"})
            self.assertEqual(creds_store["hme46@yuond.test"], first_pw)

            # Verify password never appeared in stdout/stderr or CLI argv.
            combined_logs = out_buf.getvalue() + err_buf.getvalue()
            self.assertNotIn(first_pw, combined_logs)
            for argv, _inp in seen_calls:
                self.assertNotIn(first_pw, " ".join(argv))
                # Never calls `maddy creds password`
                self.assertNotIn("password", argv)

            # verify-config, restart, wait, verify ran exactly once (on first call only).
            verify_cfg_calls = [a for a, _ in seen_calls if a[-1] == "verify-config"]
            restart_calls = [a for a, _ in seen_calls if a == ["docker", "restart", "maddy"]]
            self.assertEqual(len(verify_cfg_calls), 1)
            self.assertEqual(len(restart_calls), 1)
            self.assertEqual(wait_mock.call_count, 1)
            self.assertEqual(verify_mock.call_count, 1)

            final_conf = conf.read_text(encoding="utf-8")
            self.assertEqual(final_conf.count("destination hme46@yuond.test {"), 1)
            self.assertLess(
                final_conf.index("destination hme46@yuond.test {"),
                final_conf.index("destination postmaster $(local_domains)"),
            )

    def test_provision_skips_restart_and_verify_config_when_rule_already_in_conf(self):
        with tempfile.TemporaryDirectory() as tmp:
            conf = Path(tmp) / "maddy.conf"
            conf.write_text(FULL_CONF_TEXT, encoding="utf-8")
            seen_calls: list[list[str]] = []

            def fake_run(args, *, shell=False, input=None, **kwargs):
                seen_calls.append(list(args))
                if args[4:6] == ["creds", "list"] or args[4:6] == ["imap-acct", "list"]:
                    return subprocess.CompletedProcess(args, 0, stdout="", stderr="")
                if args[5:7] == ["creds", "create"] or args[4:6] == ["imap-acct", "create"]:
                    return subprocess.CompletedProcess(args, 0, stdout="", stderr="")
                raise AssertionError(f"unexpected command (should not verify-config/restart): {args!r}")

            with mock.patch.object(helper.subprocess, "run", side_effect=fake_run), \
                    mock.patch.object(helper, "_wait_maddy_ready") as wait_mock, \
                    mock.patch.object(helper, "_verify_imaps_mailbox", return_value=424242):
                # hem45@yuond.test already has a destination rule in FULL_CONF_TEXT
                resp = helper.handle_request(
                    {
                        "action": "provision_relay_mailbox",
                        "local_part": "hem45",
                        "domain": "yuond.test",
                    },
                    conf_path=str(conf),
                )

            self.assertTrue(resp["ok"])
            self.assertEqual(resp["address"], "hem45@yuond.test")
            self.assertEqual(resp["uid_validity"], 424242)
            wait_mock.assert_not_called()
            self.assertEqual(conf.read_text(encoding="utf-8"), FULL_CONF_TEXT)

    def test_provision_rollback_on_verify_config_failure_leaves_conf_untouched(self):
        with tempfile.TemporaryDirectory() as tmp:
            conf = Path(tmp) / "maddy.conf"
            orig_bytes = FULL_CONF_TEXT.encode("utf-8")
            conf.write_bytes(orig_bytes)

            def fake_run(args, *, shell=False, input=None, **kwargs):
                if args[4:6] == ["creds", "list"] or args[4:6] == ["imap-acct", "list"]:
                    return subprocess.CompletedProcess(args, 0, stdout="", stderr="")
                if args[-1] == "verify-config":
                    return subprocess.CompletedProcess(args, 1, stdout="", stderr="syntax error")
                raise AssertionError(f"should stop after verify-config failure: {args!r}")

            err_buf = io.StringIO()
            with mock.patch.object(helper.subprocess, "run", side_effect=fake_run), \
                    contextlib.redirect_stderr(err_buf):
                resp = helper.handle_request(
                    {
                        "action": "provision_relay_mailbox",
                        "local_part": "hme99",
                        "domain": "yuond.test",
                    },
                    conf_path=str(conf),
                )

            self.assertFalse(resp["ok"])
            self.assertEqual(conf.read_bytes(), orig_bytes)
            # Temp config file cleaned up
            leftovers = [p.name for p in Path(tmp).iterdir() if p.name.startswith(".maddy.conf.tmp.")]
            self.assertEqual(leftovers, [])

    def test_provision_rollback_on_imaps_verify_failure_restores_conf_and_removes_orphans(self):
        with tempfile.TemporaryDirectory() as tmp:
            conf = Path(tmp) / "maddy.conf"
            orig_bytes = FULL_CONF_TEXT.encode("utf-8")
            conf.write_bytes(orig_bytes)
            seen_calls: list[list[str]] = []

            def fake_run(args, *, shell=False, input=None, **kwargs):
                seen_calls.append(list(args))
                if args[4:6] == ["creds", "list"] or args[4:6] == ["imap-acct", "list"]:
                    return subprocess.CompletedProcess(args, 0, stdout="", stderr="")
                return subprocess.CompletedProcess(args, 0, stdout="", stderr="")

            err_buf = io.StringIO()
            with mock.patch.object(helper.subprocess, "run", side_effect=fake_run), \
                    mock.patch.object(helper, "_wait_maddy_ready") as wait_mock, \
                    mock.patch.object(helper, "_verify_imaps_mailbox", side_effect=RuntimeError("auth failed")), \
                    contextlib.redirect_stderr(err_buf):
                resp = helper.handle_request(
                    {
                        "action": "provision_relay_mailbox",
                        "local_part": "hme88",
                        "domain": "yuond.test",
                    },
                    conf_path=str(conf),
                )

            self.assertFalse(resp["ok"])
            self.assertEqual(conf.read_bytes(), orig_bytes)
            # Verified orphan cleanup + rollback restart
            self.assertIn(
                ["docker", "exec", "-i", "maddy", "maddy", "imap-acct", "remove", "-y", "hme88@yuond.test"],
                seen_calls,
            )
            self.assertIn(
                ["docker", "exec", "-i", "maddy", "maddy", "creds", "remove", "-y", "hme88@yuond.test"],
                seen_calls,
            )
            restarts = [c for c in seen_calls if c == ["docker", "restart", "maddy"]]
            self.assertEqual(len(restarts), 2)  # initial restart + rollback restart
            self.assertEqual(wait_mock.call_count, 2)

    def test_provision_rollback_restarts_maddy_when_initial_restart_times_out(self):
        with tempfile.TemporaryDirectory() as tmp:
            conf = Path(tmp) / "maddy.conf"
            orig_bytes = FULL_CONF_TEXT.encode("utf-8")
            conf.write_bytes(orig_bytes)
            seen_calls: list[list[str]] = []
            restart_attempts = 0

            def fake_run(args, *, shell=False, input=None, **kwargs):
                nonlocal restart_attempts
                seen_calls.append(list(args))
                if args[4:6] == ["creds", "list"] or args[4:6] == ["imap-acct", "list"]:
                    return subprocess.CompletedProcess(args, 0, stdout="", stderr="")
                if args == ["docker", "restart", "maddy"]:
                    restart_attempts += 1
                    if restart_attempts == 1:
                        raise subprocess.TimeoutExpired(args, timeout=45)
                    return subprocess.CompletedProcess(args, 0, stdout="maddy\n", stderr="")
                return subprocess.CompletedProcess(args, 0, stdout="", stderr="")

            err_buf = io.StringIO()
            with mock.patch.object(helper.subprocess, "run", side_effect=fake_run), \
                    mock.patch.object(helper, "_wait_maddy_ready") as wait_mock, \
                    contextlib.redirect_stderr(err_buf):
                resp = helper.handle_request(
                    {
                        "action": "provision_relay_mailbox",
                        "local_part": "hme87",
                        "domain": "yuond.test",
                    },
                    conf_path=str(conf),
                )

            self.assertFalse(resp["ok"])
            self.assertEqual(conf.read_bytes(), orig_bytes)
            restarts = [c for c in seen_calls if c == ["docker", "restart", "maddy"]]
            self.assertEqual(len(restarts), 2)
            self.assertEqual(wait_mock.call_count, 1)


if __name__ == "__main__":
    unittest.main()

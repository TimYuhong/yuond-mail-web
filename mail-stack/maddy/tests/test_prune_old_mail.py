import contextlib
import importlib.util
import io
import json
import sys
import tempfile
import types
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "prune-old-mail.py"
RUN_PRUNE_SH = ROOT / "run-prune.sh"
ADD_DOMAIN_SH = ROOT / "add-domain.sh"

spec = importlib.util.spec_from_file_location("prune_old_mail", SCRIPT)
prune = importlib.util.module_from_spec(spec)
sys.modules["prune_old_mail"] = prune
spec.loader.exec_module(prune)


class FakeIMAP:
    def __init__(self, ids, caps="IMAP4REV1 UIDPLUS", uidvalidity=b"42"):
        self.ids = ids
        self.caps = caps
        self.uidvalidity = uidvalidity
        self.calls = []
        self.logged_out = False

    def login(self, user, password):
        self.calls.append(("login", user))
        return "OK", [b"logged in"]

    def select(self, mailbox):
        self.calls.append(("select", mailbox))
        return "OK", [b"0"]

    def capability(self):
        self.calls.append(("capability",))
        return "OK", [self.caps.encode()]

    def response(self, code):
        self.calls.append(("response", code))
        if code.upper() == "UIDVALIDITY" and self.uidvalidity is not None:
            return "UIDVALIDITY", [self.uidvalidity]
        return code, [None]

    def uid(self, command, *args):
        self.calls.append(("uid", command, *args))
        if command == "SEARCH":
            data = b" ".join(str(i).encode() for i in self.ids)
            return "OK", [data]
        if command == "STORE":
            return "OK", [None]
        if command == "EXPUNGE":
            return "OK", [None]
        return "BAD", [None]

    def search(self, charset, *criteria):
        self.calls.append(("search", charset, *criteria))
        raise AssertionError("legacy sequence SEARCH must not be used")

    def store(self, msg_set, flags, flag):
        self.calls.append(("store", msg_set, flags, flag))
        raise AssertionError("legacy sequence STORE must not be used")

    def expunge(self):
        self.calls.append(("expunge",))
        return "OK", [None]

    def logout(self):
        self.logged_out = True
        return "BYE", [b"bye"]


class PruneOldMailTests(unittest.TestCase):
    def test_date_formatting_independent_of_locale(self):
        months = [
            "Jan", "Feb", "Mar", "Apr", "May", "Jun",
            "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
        ]
        for m, name in enumerate(months, start=1):
            dt = datetime(2025, m, 5, tzinfo=timezone.utc)
            self.assertEqual(prune.format_imap_date(dt), f"05-{name}-2025")
        cutoff = prune.cutoff_date(3, now=datetime(2025, 12, 16, tzinfo=timezone.utc))
        self.assertEqual(cutoff, "13-Dec-2025")

    def test_dry_run_only_queries_by_uid(self):
        imap = FakeIMAP([1, 2, 3])
        with contextlib.redirect_stdout(io.StringIO()):
            matched, deleted = prune.prune_mailbox(imap, "13-Dec-2025", 200, dry_run=True)
        self.assertEqual(matched, 3)
        self.assertEqual(deleted, 0)
        ops = [c[0] for c in imap.calls]
        self.assertNotIn("store", ops)
        self.assertNotIn("expunge", ops)
        self.assertNotIn("search", ops)
        searches = [c for c in imap.calls if c[0] == "uid" and c[1] == "SEARCH"]
        self.assertEqual(len(searches), 1)
        self.assertEqual(searches[0][2:], (None, "BEFORE", "13-Dec-2025"))
        self.assertFalse(any(c[0] == "uid" and c[1] == "STORE" for c in imap.calls))
        self.assertFalse(any(c[0] == "uid" and c[1] == "EXPUNGE" for c in imap.calls))

    def test_uidplus_batches_store_and_scoped_uid_expunge(self):
        imap = FakeIMAP(list(range(1, 451)))
        with contextlib.redirect_stdout(io.StringIO()):
            matched, deleted = prune.prune_mailbox(imap, "13-Dec-2025", 200)
        self.assertEqual(matched, 450)
        self.assertEqual(deleted, 450)

        stores = [c for c in imap.calls if c[0] == "uid" and c[1] == "STORE"]
        self.assertEqual(len(stores), 3)
        sizes = [len(c[2].split(",")) for c in stores]
        self.assertEqual(sizes, [200, 200, 50])
        for c in stores:
            self.assertEqual(c[3], "+FLAGS.SILENT")
            self.assertEqual(c[4], r"(\Deleted)")

        expunges = [c for c in imap.calls if c[0] == "uid" and c[1] == "EXPUNGE"]
        self.assertEqual(len(expunges), 3)
        # Each UID EXPUNGE is strictly scoped to the UIDs matched in that batch.
        self.assertEqual([c[2] for c in expunges], [c[2] for c in stores])
        self.assertFalse(any(c[0] == "expunge" for c in imap.calls))

    def test_without_uidplus_falls_back_to_mailbox_expunge(self):
        imap = FakeIMAP(list(range(1, 451)), caps="IMAP4REV1")
        with contextlib.redirect_stdout(io.StringIO()):
            matched, deleted = prune.prune_mailbox(imap, "13-Dec-2025", 200)
        self.assertEqual((matched, deleted), (450, 450))
        stores = [c for c in imap.calls if c[0] == "uid" and c[1] == "STORE"]
        self.assertEqual(len(stores), 3)
        self.assertFalse(any(c[0] == "uid" and c[1] == "EXPUNGE" for c in imap.calls))
        self.assertEqual(sum(1 for c in imap.calls if c[0] == "expunge"), 1)

    def test_without_uidplus_deleted_search_no_fails_closed(self):
        class DeletedSearchNoIMAP(FakeIMAP):
            def uid(self, command, *args):
                if command == "SEARCH" and args and args[-1] == "DELETED":
                    self.calls.append(("uid", command, *args))
                    return "NO", [b"search rejected"]
                return super().uid(command, *args)

        imap = DeletedSearchNoIMAP([1, 2, 3], caps="IMAP4REV1")
        err = io.StringIO()
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(err):
            matched, deleted = prune.prune_mailbox(
                imap, "13-Dec-2025", 200, user="inbox@yuond.test"
            )
        self.assertEqual((matched, deleted), (3, 0))
        self.assertIn("skipping inbox@yuond.test: UID SEARCH DELETED failed", err.getvalue())
        self.assertFalse(
            any(c[0] == "uid" and c[1] in ("STORE", "EXPUNGE") for c in imap.calls)
        )
        self.assertFalse(any(c[0] == "expunge" for c in imap.calls))

    def test_without_uidplus_deleted_search_exception_fails_closed(self):
        class DeletedSearchBoomIMAP(FakeIMAP):
            def uid(self, command, *args):
                if command == "SEARCH" and args and args[-1] == "DELETED":
                    self.calls.append(("uid", command, *args))
                    raise RuntimeError("connection dropped")
                return super().uid(command, *args)

        imap = DeletedSearchBoomIMAP([1, 2], caps="IMAP4REV1")
        err = io.StringIO()
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(err):
            matched, deleted = prune.prune_mailbox(
                imap, "13-Dec-2025", 200, user="inbox@yuond.test"
            )
        self.assertEqual((matched, deleted), (2, 0))
        self.assertIn("skipping inbox@yuond.test: UID SEARCH DELETED failed", err.getvalue())
        self.assertFalse(
            any(c[0] == "uid" and c[1] in ("STORE", "EXPUNGE") for c in imap.calls)
        )
        self.assertFalse(any(c[0] == "expunge" for c in imap.calls))

    def test_without_uidplus_deleted_search_malformed_data_fails_closed(self):
        for bad_data in ([None], []):
            with self.subTest(bad_data=bad_data):
                class MalformedDeletedIMAP(FakeIMAP):
                    def uid(self, command, *args):
                        if command == "SEARCH" and args and args[-1] == "DELETED":
                            self.calls.append(("uid", command, *args))
                            return "OK", bad_data
                        return super().uid(command, *args)

                imap = MalformedDeletedIMAP([1, 2, 3], caps="IMAP4REV1")
                err = io.StringIO()
                with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(err):
                    matched, deleted = prune.prune_mailbox(
                        imap, "13-Dec-2025", 200, user="inbox@yuond.test"
                    )
                self.assertEqual((matched, deleted), (3, 0))
                self.assertIn("UID SEARCH DELETED", err.getvalue())
                self.assertFalse(
                    any(c[0] == "uid" and c[1] in ("STORE", "EXPUNGE") for c in imap.calls)
                )
                self.assertFalse(any(c[0] == "expunge" for c in imap.calls))

    def test_uidvalidity_is_logged(self):
        imap = FakeIMAP([1], uidvalidity=b"98765")
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            prune.prune_mailbox(imap, "13-Dec-2025", 200, dry_run=True)
        self.assertIn("UIDVALIDITY=98765", out.getvalue())

    def test_archived_uids_manifest_deletes_only_verified_uids(self):
        imap = FakeIMAP([1, 2, 3, 4], uidvalidity=b"4183740567")
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            matched, deleted = prune.prune_mailbox(
                imap,
                "13-Dec-2025",
                200,
                user="inbox@demo4.test",
                uid_validities={"4183740567": [1, 3]},
            )
        self.assertEqual((matched, deleted), (2, 2))
        self.assertIn("unverified_skipped=2", out.getvalue())
        stores = [c for c in imap.calls if c[0] == "uid" and c[1] == "STORE"]
        self.assertEqual(len(stores), 1)
        self.assertEqual(stores[0][2], "1,3")
        expunges = [c for c in imap.calls if c[0] == "uid" and c[1] == "EXPUNGE"]
        self.assertEqual([c[2] for c in expunges], ["1,3"])

    def test_archived_uids_manifest_dry_run_counts_only_verified(self):
        imap = FakeIMAP([1, 2, 3], uidvalidity=b"42")
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            matched, deleted = prune.prune_mailbox(
                imap,
                "13-Dec-2025",
                200,
                dry_run=True,
                user="inbox@yuond.test",
                uid_validities={"42": [2]},
            )
        self.assertEqual((matched, deleted), (1, 0))
        self.assertIn("unverified_skipped=2", out.getvalue())
        self.assertFalse(any(c[0] == "uid" and c[1] in ("STORE", "EXPUNGE") for c in imap.calls))

    def test_archived_uids_manifest_skips_unverified_uidvalidity(self):
        imap = FakeIMAP([1, 2], uidvalidity=b"999")
        err = io.StringIO()
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(err):
            matched, deleted = prune.prune_mailbox(
                imap,
                "13-Dec-2025",
                200,
                user="inbox@demo4.test",
                uid_validities={"4183740567": [1, 2]},
            )
        self.assertEqual((matched, deleted), (0, 0))
        self.assertIn(
            "skipping inbox@demo4.test: UIDVALIDITY 999 not verified in archive",
            err.getvalue(),
        )
        self.assertFalse(any(c[0] == "uid" and c[1] in ("STORE", "EXPUNGE") for c in imap.calls))
        self.assertFalse(any(c[0] == "expunge" for c in imap.calls))

    def test_archived_uids_manifest_empty_uidvalidity_map_skips(self):
        imap = FakeIMAP([1, 2], uidvalidity=b"42")
        err = io.StringIO()
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(err):
            matched, deleted = prune.prune_mailbox(
                imap,
                "13-Dec-2025",
                200,
                user="inbox@yuond.test",
                uid_validities={},
            )
        self.assertEqual((matched, deleted), (0, 0))
        self.assertIn("UIDVALIDITY 42 not verified in archive", err.getvalue())
        self.assertFalse(any(c[0] == "uid" and c[1] in ("STORE", "EXPUNGE") for c in imap.calls))

    def test_require_uidplus_refuses_mailbox_expunge_when_lacking_uidplus(self):
        imap = FakeIMAP([1, 2, 3], caps="IMAP4REV1", uidvalidity=b"42")
        err = io.StringIO()
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(err):
            matched, deleted = prune.prune_mailbox(
                imap,
                "13-Dec-2025",
                200,
                require_uidplus=True,
                user="inbox@yuond.test",
            )
        self.assertEqual((matched, deleted), (0, 0))
        self.assertIn("skipping inbox@yuond.test: server lacks UIDPLUS", err.getvalue())
        self.assertFalse(any(c[0] == "uid" and c[1] in ("STORE", "EXPUNGE") for c in imap.calls))
        self.assertFalse(any(c[0] == "expunge" for c in imap.calls))

    def test_require_uidplus_still_deletes_when_server_supports_it(self):
        imap = FakeIMAP([1, 2], caps="IMAP4REV1 UIDPLUS", uidvalidity=b"42")
        with contextlib.redirect_stdout(io.StringIO()):
            matched, deleted = prune.prune_mailbox(
                imap,
                "13-Dec-2025",
                200,
                require_uidplus=True,
                user="inbox@yuond.test",
            )
        self.assertEqual((matched, deleted), (2, 2))
        self.assertFalse(any(c[0] == "expunge" for c in imap.calls))

    def test_cli_archived_uids_json_passes_entry_and_skips_unverified_mailbox(self):
        calls = []

        def fake_run_prune(**kwargs):
            calls.append(kwargs)
            return (2, 2)

        manifest = {
            "inbox@yuond.test": {
                "uid_validities": {"42": [1, 2]},
            }
        }
        out, err = io.StringIO(), io.StringIO()
        with tempfile.TemporaryDirectory() as tmp:
            manifest_path = Path(tmp) / "manifest.json"
            manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
            with mock.patch.dict("os.environ", {"MADDY_IMAP_PASSWORD": "pw"}, clear=True), \
                    mock.patch.object(prune, "run_prune", side_effect=fake_run_prune), \
                    contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                rc = prune.main([
                    "--users", "inbox@yuond.test,inbox@demo4.test",
                    "--archived-uids-json", str(manifest_path),
                    "--require-uidplus",
                    "--lock-file", "",
                ])
        self.assertEqual(rc, 0)
        self.assertEqual([c["user"] for c in calls], ["inbox@yuond.test"])
        self.assertEqual(calls[0]["uid_validities"], {"42": [1, 2]})
        self.assertTrue(calls[0]["require_uidplus"])
        self.assertIn("skipping unverified mailbox inbox@demo4.test", err.getvalue())
        self.assertIn("skipped=1", out.getvalue())

    def test_cli_archived_uids_json_missing_file_fails_closed(self):
        calls = []
        err = io.StringIO()
        with mock.patch.dict("os.environ", {"MADDY_IMAP_PASSWORD": "pw"}, clear=True), \
                mock.patch.object(
                    prune, "run_prune",
                    side_effect=lambda **kw: calls.append(kw["user"]) or (0, 0),
                ), \
                contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(err):
            rc = prune.main([
                "--users", "inbox@yuond.test",
                "--archived-uids-json", "/nonexistent/manifest.json",
                "--lock-file", "",
            ])
        self.assertEqual(rc, 1)
        self.assertEqual(calls, [])
        self.assertIn("ERROR: cannot load archive manifest", err.getvalue())

    def test_no_matches_is_safe_and_exits_zero(self):
        imap = FakeIMAP([])
        with contextlib.redirect_stdout(io.StringIO()):
            matched, deleted = prune.prune_mailbox(imap, "13-Dec-2025", 200)
        self.assertEqual((matched, deleted), (0, 0))
        ops = [c[0] for c in imap.calls]
        self.assertNotIn("store", ops)
        self.assertNotIn("expunge", ops)

        with mock.patch.dict(
            "os.environ",
            {"MADDY_IMAP_PASSWORD": "test-password"},
            clear=False,
        ), mock.patch.object(prune, "run_prune", return_value=(0, 0)), \
                contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(prune.main(["--days", "3", "--lock-file", ""]), 0)

    def test_days_must_be_at_least_one(self):
        with contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaises(SystemExit):
                prune.main(["--days", "0"])

    def test_users_resolution_priority_dedupe_and_empty(self):
        with mock.patch.dict(
            "os.environ",
            {
                "MADDY_IMAP_USER": "fallback@yuond.test",
                "MADDY_IMAP_USERS": " inbox@yuond.test , ,inbox@demo1.test,inbox@yuond.test ",
            },
            clear=True,
        ):
            self.assertEqual(
                prune.resolve_users(None),
                ["inbox@yuond.test", "inbox@demo1.test"],
            )
            self.assertEqual(
                prune.resolve_users("a@x.com,b@y.com,a@x.com,, "),
                ["a@x.com", "b@y.com"],
            )
        with mock.patch.dict("os.environ", {"MADDY_IMAP_USER": "solo@yuond.test"}, clear=True):
            self.assertEqual(prune.resolve_users(None), ["solo@yuond.test"])
        with mock.patch.dict("os.environ", {}, clear=True):
            self.assertEqual(prune.resolve_users(None), ["inbox@yuond.test"])

    def test_multi_mailbox_dedupe_cleanup(self):
        calls = []

        def fake_run_prune(**kwargs):
            calls.append(kwargs["user"])
            return (5, 3) if kwargs["user"] == "inbox@yuond.test" else (2, 2)

        out = io.StringIO()
        with mock.patch.dict("os.environ", {"MADDY_IMAP_PASSWORD": "pw"}, clear=True), \
                mock.patch.object(prune, "run_prune", side_effect=fake_run_prune), \
                contextlib.redirect_stdout(out):
            rc = prune.main([
                "--users",
                " inbox@yuond.test, inbox@demo1.test ,,inbox@yuond.test",
                "--days", "3",
                "--lock-file", "",
            ])
        self.assertEqual(rc, 0)
        self.assertEqual(calls, ["inbox@yuond.test", "inbox@demo1.test"])
        text = out.getvalue()
        self.assertIn("inbox@yuond.test: matched=5 deleted=3", text)
        self.assertIn("inbox@demo1.test: matched=2 deleted=2", text)
        self.assertIn("total: matched=7 deleted=5", text)

    def test_multi_mailbox_env_users_used_when_no_cli(self):
        calls = []

        def fake_run_prune(**kwargs):
            calls.append(kwargs["user"])
            return (1, 1)

        out = io.StringIO()
        with mock.patch.dict(
            "os.environ",
            {
                "MADDY_IMAP_PASSWORD": "pw",
                "MADDY_IMAP_USERS": "inbox@yuond.test,inbox@demo4.test",
                "MADDY_IMAP_USER": "ignored@yuond.test",
            },
            clear=True,
        ), mock.patch.object(prune, "run_prune", side_effect=fake_run_prune), \
                contextlib.redirect_stdout(out):
            rc = prune.main(["--dry-run", "--lock-file", ""])
        self.assertEqual(rc, 0)
        self.assertEqual(calls, ["inbox@yuond.test", "inbox@demo4.test"])
        self.assertIn("(dry-run)", out.getvalue())

    def test_single_mailbox_failure_continues_and_returns_nonzero(self):
        calls = []

        def fake_run_prune(**kwargs):
            calls.append(kwargs["user"])
            if kwargs["user"] == "bad@yuond.test":
                raise RuntimeError("login failed")
            return (4, 4)

        out = io.StringIO()
        err = io.StringIO()
        with mock.patch.dict("os.environ", {"MADDY_IMAP_PASSWORD": "pw"}, clear=True), \
                mock.patch.object(prune, "run_prune", side_effect=fake_run_prune), \
                contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            rc = prune.main([
                "--users",
                "bad@yuond.test,inbox@yuond.test,inbox@demo1.test",
                "--lock-file", "",
            ])
        self.assertEqual(rc, 1)
        self.assertEqual(
            calls,
            ["bad@yuond.test", "inbox@yuond.test", "inbox@demo1.test"],
        )
        self.assertIn("login failed", err.getvalue())
        self.assertIn("inbox@demo1.test: matched=4 deleted=4", out.getvalue())
        self.assertIn("total: matched=8 deleted=8", out.getvalue())
        self.assertIn("failed=1", out.getvalue())

    def test_skip_users_skips_unarchived_mailboxes_with_warning(self):
        calls = []

        def fake_run_prune(**kwargs):
            calls.append(kwargs["user"])
            return (1, 1)

        out, err = io.StringIO(), io.StringIO()
        with tempfile.TemporaryDirectory() as tmp:
            lock = str(Path(tmp) / "prune.lock")
            with mock.patch.dict("os.environ", {"MADDY_IMAP_PASSWORD": "pw"}, clear=True), \
                    mock.patch.object(prune, "run_prune", side_effect=fake_run_prune), \
                    contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                rc = prune.main([
                    "--users",
                    "inbox@yuond.test,inbox@demo4.test,inbox@old-fixture.test",
                    "--skip-users",
                    "inbox@demo4.test, inbox@old-fixture.test",
                    "--lock-file", lock,
                ])
        self.assertEqual(rc, 0)
        self.assertEqual(calls, ["inbox@yuond.test"])
        warn = err.getvalue()
        self.assertIn("WARNING: skipping mailbox inbox@demo4.test", warn)
        self.assertIn("WARNING: skipping mailbox inbox@old-fixture.test", warn)
        self.assertIn("skipped=2", out.getvalue())

    def test_busy_lock_skips_run_without_pruning(self):
        class BusyFcntl:
            LOCK_EX = 2
            LOCK_NB = 4
            LOCK_UN = 8

            def flock(self, fd, op):
                raise OSError("lock busy")

        calls = []
        err = io.StringIO()
        with tempfile.TemporaryDirectory() as tmp:
            lock = str(Path(tmp) / "prune.lock")
            with mock.patch.dict("os.environ", {"MADDY_IMAP_PASSWORD": "pw"}, clear=True), \
                    mock.patch.object(prune, "fcntl", BusyFcntl()), \
                    mock.patch.object(
                        prune, "run_prune",
                        side_effect=lambda **kw: calls.append(kw["user"]) or (0, 0),
                    ), \
                    contextlib.redirect_stderr(err):
                rc = prune.main(["--users", "inbox@yuond.test", "--lock-file", lock])
        self.assertEqual(rc, 0)
        self.assertEqual(calls, [])
        self.assertIn("already running", err.getvalue())

    def test_run_lock_acquired_and_released(self):
        events = []

        class RecordingFcntl:
            LOCK_EX = 2
            LOCK_NB = 4
            LOCK_UN = 8

            def flock(self, fd, op):
                events.append(op)

        with tempfile.TemporaryDirectory() as tmp:
            lock = str(Path(tmp) / "prune.lock")
            with mock.patch.dict("os.environ", {"MADDY_IMAP_PASSWORD": "pw"}, clear=True), \
                    mock.patch.object(prune, "fcntl", RecordingFcntl()), \
                    mock.patch.object(prune, "run_prune", return_value=(2, 2)), \
                    contextlib.redirect_stdout(io.StringIO()):
                rc = prune.main(["--users", "inbox@yuond.test", "--lock-file", lock])
        self.assertEqual(rc, 0)
        self.assertEqual(events, [2 | 4, 8])


def _extract_heredocs(script_path: Path) -> list[str]:
    text = script_path.read_text(encoding="utf-8")
    marker = "<< 'PY'\n"
    end_marker = "\nPY\n"
    blocks: list[str] = []
    pos = 0
    while True:
        try:
            start = text.index(marker, pos)
        except ValueError:
            break
        start += len(marker)
        end = text.index(end_marker, start)
        blocks.append(text[start:end])
        pos = end + len(end_marker)
    return blocks


def _mock_crypto():
    crypto = types.ModuleType("app.crypto")
    crypto.load_master_key = lambda path: b"unit-test"
    crypto.decrypt_imap_password = lambda key, ciphertext: "test-only"
    return crypto


def _run_manifest_script(accounts, archived, conninfo="postgresql://user:topsecret@/db"):
    """Execute the heredoc that builds the PostgreSQL archive manifest.

    `accounts` are row dicts evaluated against the SQL predicates; `archived` rows
    are filtered by the account ids passed in the SQL parameter (`account_id = ANY(%s)`).
    """
    code = _extract_heredocs(RUN_PRUNE_SH)[0]
    executed = []
    received = {}

    class FakeResult:
        def __init__(self, rows):
            self._rows = rows

        def fetchall(self):
            return list(self._rows)

    class FakeConn:
        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def execute(self, sql, params=None):
            executed.append((sql, params))
            if "FROM accounts" in sql:
                hosts = set(params[0]) if params else set()
                rows = []
                for a in accounts:
                    if "a.enabled = true" in sql and not a["enabled"]:
                        continue
                    if "a.last_sync_status = 'ok'" in sql and a["status"] != "ok":
                        continue
                    if "a.last_synced_at IS NOT NULL" in sql and not a["synced"]:
                        continue
                    if "lower(a.imap_host)" in sql and a["host"].lower() not in hosts:
                        continue
                    rows.append((a["id"], a["imap_user"].lower(), a.get("ciphertext")))
                return FakeResult(rows)
            allowed = set(params[0]) if params else set()
            if "FROM imap_sync_states" in sql:
                return FakeResult([(1, 42, 8)] if 1 in allowed else [])
            return FakeResult([r for r in archived if r[0] in allowed])

    fake_psycopg = types.ModuleType("psycopg")

    def fake_connect(conninfo_arg):
        received["conninfo"] = conninfo_arg
        return FakeConn()

    fake_psycopg.connect = fake_connect
    fake_db = types.ModuleType("app.db")
    fake_db.discover_pg_conninfo = lambda socket_dir, creds: conninfo
    fake_app = types.ModuleType("app")
    fake_app.db = fake_db

    saved = {name: sys.modules.get(name) for name in ("psycopg", "app", "app.db", "app.crypto")}
    sys.modules["psycopg"] = fake_psycopg
    sys.modules["app"] = fake_app
    sys.modules["app.db"] = fake_db
    sys.modules["app.crypto"] = _mock_crypto()
    out, err = io.StringIO(), io.StringIO()
    try:
        with mock.patch.object(sys, "argv", ["-"]), \
                contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            exec(compile(code, "run-prune-manifest", "exec"), {"__name__": "__main__"})
    finally:
        for name, mod in saved.items():
            if mod is None:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = mod
    return out.getvalue(), err.getvalue(), executed, received


class RunPruneScriptTests(unittest.TestCase):
    def test_manifest_query_filters_healthy_local_accounts_and_archived_uids(self):
        accounts = [
            {"id": 1, "imap_user": "inbox@yuond.test", "enabled": True, "status": "ok", "synced": True, "host": "mail.example.org"},
            {"id": 3, "imap_user": "inbox@demo1.test", "enabled": True, "status": "ok", "synced": True, "host": "192.0.2.10"},
            {"id": 2, "imap_user": "failed@yuond.test", "enabled": True, "status": "error", "synced": True, "host": "mail.example.org"},
            {"id": 4, "imap_user": "unsynced@yuond.test", "enabled": True, "status": "ok", "synced": False, "host": "127.0.0.1"},
            {"id": 5, "imap_user": "disabled@yuond.test", "enabled": False, "status": "ok", "synced": True, "host": "mail.example.org"},
            {"id": 6, "imap_user": "icloud@imap.mail.me.com", "enabled": True, "status": "ok", "synced": True, "host": "imap.mail.me.com"},
        ]
        archived = [
            (1, 42, 5, "stored"),
            (1, 42, 1, "stored"),
            (1, 42, 1, "stored"),
            (1, 43, 7, "stored"),
            (1, 42, 3, "failed"),
            (1, 42, 4, "missing"),
            (2, 42, 9, "stored"),  # failed/unsynced/disabled/remote accounts must never be queried
            (4, 42, 8, "stored"),
            (5, 42, 10, "stored"),
            (6, 42, 11, "stored"),
        ]
        out, err, executed, received = _run_manifest_script(accounts, archived, "postgresql://u:topsecret@/db")
        self.assertEqual(err, "")
        self.assertEqual(received["conninfo"], "postgresql://u:topsecret@/db")
        self.assertNotIn("topsecret", out)
        self.assertEqual(json.loads(out)["passwords"], {})
        self.assertEqual(json.loads(out)["manifest"], {
            "inbox@yuond.test": {"uid_validities": {"42": [1, 5], "43": [7]}, "sync_cursors": {"42": 8}, "unsafe_uids": {"42": [3, 4]}},
            "inbox@demo1.test": {"uid_validities": {}, "sync_cursors": {}, "unsafe_uids": {}},
        })
        self.assertEqual(len(executed), 3)
        accounts_sql, accounts_params = executed[0]
        for needle in (
            "a.enabled = true",
            "a.last_sync_status = 'ok'",
            "a.last_synced_at IS NOT NULL",
            "lower(a.imap_host)",
        ):
            self.assertIn(needle, accounts_sql)
        for host in ("mail.example.org", "192.0.2.10", "127.0.0.1"):
            self.assertIn(host, accounts_params[0])
        archived_sql, archived_params = executed[1]
        self.assertIn("am.content_state", archived_sql)
        self.assertIn("FROM imap_sync_states", executed[2][0])
        self.assertEqual(sorted(executed[2][1][0]), [1, 3])
        self.assertEqual(sorted(archived_params[0]), [1, 3])

    def test_manifest_query_fails_closed_when_postgres_unavailable(self):
        code = _extract_heredocs(RUN_PRUNE_SH)[0]
        fake_db = types.ModuleType("app.db")

        def boom(socket_dir, creds):
            raise RuntimeError("cannot connect PostgreSQL")

        fake_db.discover_pg_conninfo = boom
        fake_app = types.ModuleType("app")
        fake_app.db = fake_db
        fake_psycopg = types.ModuleType("psycopg")
        saved = {name: sys.modules.get(name) for name in ("psycopg", "app", "app.db", "app.crypto")}
        sys.modules["psycopg"] = fake_psycopg
        sys.modules["app"] = fake_app
        sys.modules["app.db"] = fake_db
        sys.modules["app.crypto"] = _mock_crypto()
        out, err = io.StringIO(), io.StringIO()
        try:
            with mock.patch.object(sys, "argv", ["-"]), \
                    contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                with self.assertRaises(SystemExit) as ctx:
                    exec(compile(code, "run-prune-manifest", "exec"), {"__name__": "__main__"})
        finally:
            for name, mod in saved.items():
                if mod is None:
                    sys.modules.pop(name, None)
                else:
                    sys.modules[name] = mod
        self.assertEqual(ctx.exception.code, 2)
        self.assertEqual(out.getvalue().strip(), "")
        self.assertIn("ERROR: cannot build PostgreSQL archive manifest", err.getvalue())

    def test_host_intersection_keeps_only_manifest_mailboxes_and_warns(self):
        code = _extract_heredocs(RUN_PRUNE_SH)[-1]
        manifest = {
            "inbox@yuond.test": {"uid_validities": {"42": [1, 2]}},
        }
        out, err = io.StringIO(), io.StringIO()
        with tempfile.TemporaryDirectory() as tmp:
            manifest_path = Path(tmp) / "manifest.json"
            manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
            with mock.patch.object(
                sys,
                "argv",
                ["-", str(manifest_path), "inbox@yuond.test,inbox@demo1.test,inbox@demo4.test"],
            ), contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                exec(compile(code, "run-prune-filter", "exec"), {"__name__": "__main__"})
        self.assertEqual(out.getvalue().strip(), "inbox@yuond.test")
        warn = err.getvalue()
        self.assertIn("WARNING: skipping unarchived/unhealthy mailbox inbox@demo1.test", warn)
        self.assertIn("WARNING: skipping unarchived/unhealthy mailbox inbox@demo4.test", warn)

    def test_host_intersection_fails_closed_on_missing_manifest(self):
        code = _extract_heredocs(RUN_PRUNE_SH)[-1]
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.object(
            sys, "argv", ["-", "/nonexistent/manifest.json", "inbox@yuond.test"]
        ), contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            with self.assertRaises(FileNotFoundError):
                exec(compile(code, "run-prune-filter", "exec"), {"__name__": "__main__"})
        # The host script owns the non-zero exit and prevents the prune command.
        guard = RUN_PRUNE_SH.read_text(encoding="utf-8").split(code, 1)[1].split("if [ -z", 1)[0]
        self.assertIn(')" || {', guard)
        self.assertIn("skipping prune", guard)
        self.assertIn("exit 1", guard)
        self.assertEqual(out.getvalue().strip(), "")

    def test_script_wires_manifest_uidplus_and_cleanup(self):
        text = RUN_PRUNE_SH.read_text(encoding="utf-8")
        self.assertIn('trap \'rm -f "$MANIFEST" "$PASSWORDS" "$BUNDLE"\' EXIT', text)
        self.assertIn('MANIFEST="/tmp/maddy-archive-manifest.$$.json"', text)
        self.assertIn('--archived-uids-json "$MANIFEST"', text)
        self.assertIn('--passwords-json "$PASSWORDS"', text)
        self.assertIn('--days 3', text)
        self.assertIn('--users "$ACTIVE_USERS"', text)
        self.assertIn("docker exec -i uapi-mail-viewer python3 -", text)
        self.assertNotIn("healthz", text)

    def test_scripts_use_lf_line_endings(self):
        for path in (RUN_PRUNE_SH, ADD_DOMAIN_SH):
            self.assertNotIn(b"\r", path.read_bytes(), str(path))

    def test_add_domain_script_has_required_guards(self):
        text = ADD_DOMAIN_SH.read_text(encoding="utf-8")
        self.assertIn("flock -w 30 200", text)
        self.assertIn('MADDY_IMAGE="${MADDY_IMAGE:-foxcpp/maddy:0.9.8}"', text)
        self.assertIn("verify-config", text)
        self.assertIn("-config \"/data/$(basename \"$TMP_CONF\")\"", text)
        self.assertIn("mv -f", text)
        self.assertIn("grep -F -x -q", text)
        self.assertIn("trap cleanup EXIT", text)
        self.assertNotIn("foxcpp/maddy:latest", text)


if __name__ == "__main__":
    unittest.main()

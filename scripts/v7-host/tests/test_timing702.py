"""Offline receipt measurements using synthetic metadata only."""
from contextlib import closing
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest

BASE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BASE))
import timing702 as timing

MAILBOX = "fixture@example.test"
TICKET = "a" * 32
DATE = 1798648858
ORIGIN = DATE * 1000 + 763


class Timing(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.db = self.root / "imapsql.db"
        with closing(sqlite3.connect(self.db)) as db:
            db.executescript("""
            CREATE TABLE users(id INTEGER, username TEXT, inboxId INTEGER);
            CREATE TABLE mboxes(id INTEGER, uid INTEGER, uidvalidity INTEGER);
            CREATE TABLE msgs(mboxId INTEGER, msgId INTEGER, date INTEGER, extBodyKey TEXT);
            INSERT INTO users VALUES(1,'fixture@example.test',7);
            INSERT INTO mboxes VALUES(7,1,8),(9,1,8);
            INSERT INTO msgs VALUES(7,2,1798648858,'local.key'),(9,2,1798648858,'other');
            """)
        self.file = self.root / "messages" / "local.key"
        self.file.parent.mkdir()
        self.file.touch(mode=0)
        os.utime(self.file, ns=(0, ORIGIN * 1_000_000 + 999_999))
        self.client = dict(id=TICKET, ready_ms=110, render_ms=20, transit_ms=32.11, uncertainty_ms=7.5)
        stream = dict(view="island", id=TICKET, sent_ms=ORIGIN+80,
                      flush_return_ms=ORIGIN+82, client=self.client)
        self.trace = dict(account_id=10, message_id=100, alias_id=6, uid_validity=8, uid=2,
                          internal_unix_s=DATE, imap_observed_ms=ORIGIN+1, imap_fetched_ms=ORIGIN+10,
                          commit_ack_ms=ORIGIN+72, event_start_ms=ORIGIN+71, hub_publish_ms=ORIGIN+73,
                          streams=[stream, dict(view="reader", sent_ms=ORIGIN+88)])
        self.data = {"enabled": True, "traces": [self.trace, dict(self.trace, account_id=11)]}

    def update(self, query, *args):
        with closing(sqlite3.connect(self.db)) as db:
            db.execute(query, args)
            db.commit()

    def read(self, mailbox=MAILBOX):
        rows = timing.analyze(self.data, self.root, 10, mailbox)["traces"]
        self.assertEqual(len(rows), 1)
        return rows[0]

    def test_join_cli(self):
        before = self.db.read_bytes()
        result = subprocess.run([sys.executable, "-B", str(BASE / "timing702.py"), "--maddy-dir",
                                 str(self.root), "--mailbox", MAILBOX.upper(), "--account-id", "10"],
                                text=True, input=json.dumps(self.data), capture_output=True, check=True)
        self.assertEqual(result.stderr, "")
        for private in (MAILBOX, "local.key", TICKET, str(self.root)):
            self.assertNotIn(private, result.stdout.lower())
        row, = json.loads(result.stdout)["traces"]
        self.assertEqual(row["status"], "matched")
        self.assertEqual(row["maddy_mtime_ms"], ORIGIN)
        self.assertEqual(row["elapsed_ms"]["imap_fetched"], 10)
        self.assertEqual(row["elapsed_ms"]["commit_ack"], 72)
        self.assertEqual(row["elapsed_ms"]["event_start"], 71)
        self.assertEqual(row["elapsed_ms"]["hub_publish"], 73)
        self.assertIsNone(row["elapsed_ms"]["idle_batch"])
        island, reader = row["streams"]
        self.assertEqual(island["to_sse_send_ms"], 80)
        self.assertEqual(island["to_visible_estimate_ms"], 222.11)
        self.assertEqual(island["uncertainty_ms"], 7.5)
        self.assertIsNone(reader["to_visible_estimate_ms"])
        self.assertEqual(before, self.db.read_bytes())
        self.assertEqual(list(self.root.glob("imapsql.db*")), [self.db])

    def test_calibration_bound(self):
        del self.client["transit_ms"], self.client["uncertainty_ms"]
        self.client["transit_upper_ms"] = 4.5
        report = self.read()["streams"][0]
        self.assertIsNone(report["to_visible_estimate_ms"])
        self.assertEqual(report["to_visible_upper_ms"], 194.5)

    def test_identity(self):
        self.assertEqual(self.read("other@example.test")["status"], "missing_link")
        for key, value, reason in (("uid", 3, "missing_link"), ("uid_validity", 7, "missing_link"),
                                   ("uid", True, "incomplete_identity"), ("internal_unix_s", DATE+1, "date_mismatch")):
            original = self.trace[key]
            self.trace[key] = value
            self.assertEqual(self.read()["status"], reason)
            self.trace[key] = original
        self.update("UPDATE msgs SET date=?", DATE*1000)
        self.assertEqual(self.read()["status"], "date_mismatch")
        self.update("UPDATE msgs SET date=?", DATE)
        self.update("INSERT INTO msgs VALUES(7,2,?,'duplicate')", DATE+1)
        row = self.read()
        self.assertEqual(row["status"], "ambiguous")
        self.assertIsNone(row["streams"][0]["to_visible_estimate_ms"])
        self.assertTrue(all(v is None for v in row["elapsed_ms"].values()))

    def test_clock_and_client_ticket(self):
        del self.client["uncertainty_ms"]
        report = self.read()["streams"][0]
        self.assertEqual(report["browser_ready_ms"], 110)
        self.assertIsNone(report["to_visible_estimate_ms"])
        self.client.update(uncertainty_ms=4, id="b"*32)
        self.assertIsNone(self.read()["streams"][0]["browser_ready_ms"])
        self.client.update(id=TICKET, render_ms=200)
        self.assertIsNone(self.read()["streams"][0]["browser_ready_ms"])
        os.utime(self.file, (DATE + 60, DATE + 60))
        self.assertEqual(self.read()["status"], "inconsistent_mtime")

    def test_paths_and_read_only(self):
        self.update("UPDATE msgs SET extBodyKey='../local.key'")
        self.assertEqual(self.read()["status"], "invalid_key")
        self.update("UPDATE msgs SET extBodyKey='local.key'")
        self.file.unlink()
        self.assertEqual(self.read()["status"], "missing_file")
        self.file.symlink_to(self.db)
        self.assertEqual(self.read()["status"], "invalid_file")
        alternate = self.root / "alternate"
        self.file.parent.rename(alternate)
        self.file.parent.symlink_to(alternate, target_is_directory=True)
        self.assertEqual(self.read()["status"], "missing_file")
        side = self.root / "imapsql.db-wal"
        side.write_bytes(b"not checkpointed")
        with self.assertRaises(ValueError):
            self.read()
        side.unlink()
        self.db.rename(self.root / "actual.db")
        self.db.symlink_to(self.root / "actual.db")
        with self.assertRaises(OSError):
            self.read()

    def test_invalid_input(self):
        for bad in (None, {"enabled": False, "traces": []}, {"enabled": True, "traces": [self.trace]*513}):
            with self.assertRaises(ValueError):
                timing.analyze(bad, self.root, 10, MAILBOX)
        self.trace["message_id"] = MAILBOX
        with self.assertRaises(ValueError):
            self.read()


if __name__ == "__main__":
    unittest.main()

"""Test guards and redaction without Docker or real mailboxes."""
import importlib.util
import io
import json
from contextlib import redirect_stdout
from pathlib import Path
import sys
import unittest
from unittest.mock import patch
from types import SimpleNamespace

base = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(base))
spec = importlib.util.spec_from_file_location("check_prune", base / "check-prune.py")
check = importlib.util.module_from_spec(spec)
spec.loader.exec_module(check)


class TestRetention(unittest.TestCase):
    def run_sample(self, *, apply=False, phase="active", enable=True, skipped=0, staged=0, unmapped=0, authenticated=1,
                   healthy=True, expect_run=True, expect_success=True, days=3, locked=False):
        state = {"phase": phase, "enable": enable, "dependencies": ["pg", "maddy", "network"]}
        msg = (f"user@example.test\nprotected: retained=7 staged={staged} unmapped={unmapped} authenticated={authenticated}\n"
               f"total: matched=23 deleted={23 if apply else 0} elapsed=0.1s "
               f"skipped={skipped} failed=0 dry-run={str(not apply).lower()}\n")
        c = {"Id": "test"}
        out = io.StringIO()
        args = ["check-prune.py", "--days", str(days)] + (["--apply"] if apply else [])
        with patch.object(sys, "argv", args), patch.object(check.os, "geteuid", return_value=0), \
                patch.dict(check.os.environ, check.m.LOCAL_ENV, clear=True), patch.object(Path, "is_socket", return_value=True), \
                patch.object(check.u, "regular", return_value=json.dumps(state)), patch.object(check.u, "guard"), \
                patch.object(check.u, "inventory", return_value=[c, c]), patch.object(check.m, "healthy", return_value=healthy), \
                patch.object(check.m, "inspect", return_value=[c, c, {"Id": "maddy"}]), patch.object(check.m, "stopped", return_value=True), \
                patch.object(check.os, "open", return_value=1000), patch.object(check.os, "close"), \
                patch.object(check.os, "fstat", return_value=SimpleNamespace(st_uid=0, st_mode=0o700)), \
                patch.object(check.fcntl, "flock", side_effect=BlockingIOError if locked else None) as lock, \
                patch.object(check.m, "docker", return_value="\n".join(f"user{i}@example.test" for i in range(unmapped+authenticated))), redirect_stdout(out), \
                patch.object(check.subprocess, "run", return_value=SimpleNamespace(stdout=msg, returncode=0)) as call:
            if expect_success:
                check.main()
            else:
                with self.assertRaises(BlockingIOError if locked else SystemExit):
                    check.main()
            self.assertNotIn("@", out.getvalue())
            self.assertEqual(call.called, expect_run)
            if expect_run:
                cmd = call.call_args.args[0]
                self.assertIn("--inventory-stdin", cmd)
                self.assertEqual("--dry-run" in cmd, not apply)
                self.assertNotIn("--require-uidplus", cmd)
                self.assertIn("retained=7", out.getvalue())
                self.assertEqual(lock.called, apply)

    def test_preview_is_read_only(self):
        self.run_sample(enable=False)
        self.run_sample(phase="created")

    def test_apply_enabled_after_activation_only(self):
        self.run_sample(apply=True)
        for options in ({"phase": "created"}, {"phase": "restored"}, {"enable": False},
                        {"healthy": False}, {"days": 2}, {"locked": True}):
            self.run_sample(apply=True, expect_success=False, expect_run=False, **options)

    def test_unmapped_mailboxes_are_not_authenticated(self):
        self.run_sample(unmapped=2)
        self.run_sample(unmapped=2, authenticated=0, expect_success=False)
        self.run_sample(unmapped=1, skipped=1, expect_success=False)

    def test_skips_and_outstanding_stages_require_review(self):
        self.run_sample(skipped=1, expect_success=False)
        self.run_sample(staged=1, expect_success=False)


if __name__ == "__main__":
    unittest.main()

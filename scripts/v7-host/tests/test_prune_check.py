"""The host migration distribution must never arm a deletion job."""
import importlib.util
import io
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


class TestReadOnly(unittest.TestCase):
    def run_sample(self, skipped):
        msg = f"user@example.test\ntotal: matched=23 deleted=0 elapsed=0.1s skipped={skipped} failed=0 dry-run=true\n"
        c = {"Id": "test"}
        out = io.StringIO()
        with patch.object(sys, "argv", ["check-prune.py"]), patch.object(check.os, "geteuid", return_value=0), \
                patch.dict(check.os.environ, {}, clear=True), patch.object(Path, "is_socket", return_value=True), \
                patch.object(check.m, "candidate", return_value=c), patch.object(check.m, "healthy", return_value=True), \
                patch.object(check.m, "inspect", return_value=[c, c, c]), patch.object(check.m, "stopped", return_value=True), \
                patch.object(check.m, "docker", return_value="user@example.test"), redirect_stdout(out), \
                patch.object(check.subprocess, "run", return_value=SimpleNamespace(stdout=msg, returncode=0)) as call:
            if skipped:
                with self.assertRaises(SystemExit):
                    check.main()
            else:
                check.main()
            self.assertNotIn("@", out.getvalue())
            self.assertIn("--dry-run", call.call_args.args[0])
            self.assertIn("--require-uidplus", call.call_args.args[0])

    def test_never_deletes(self):
        self.run_sample(0)

    def test_skips_require_review(self):
        self.run_sample(1)


if __name__ == "__main__":
    unittest.main()

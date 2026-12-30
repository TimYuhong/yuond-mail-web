"""No Docker daemon needed. Validate both migration plans with real Compose."""
import argparse
from contextlib import redirect_stdout
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import call, patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import migrate as m

SRC = m.KIT


def compose(*args, source=None, data=None):
    binary = os.environ.get("DOCKER_COMPOSE_BIN")
    cli = [binary] if binary else ["docker", "compose"]
    return subprocess.check_output([*cli, "--env-file", "/dev/null", "-p", "yuond-v7",
                                    "-f", str(source), *args], text=True, input=data,
                                   env={k: os.environ[k] for k in ("HOME", "PATH")})


class TestHandoff(unittest.TestCase):
    def test_real_compose_variants(self):
        with tempfile.TemporaryDirectory() as base:
            kit = Path(base) / "kit"
            # Exercise the immutable v7.0.0 template set, even on a newer checkout.
            templates = Path(base) / "v700"
            templates.mkdir()
            archive = subprocess.check_output(["git","-C",str(SRC),"archive","19528c60277eadc054e959d9228c98c60b4580d8","mail-stack","scripts/console-release.mjs"])
            subprocess.run(["tar","-xf","-","-C",str(templates)],input=archive,check=True)
            subprocess.check_call([sys.executable, str(SRC / "scripts/package-oci7.py"),
                                   "--source", str(templates), "--out", str(kit),
                                   "--api", m.IMAGE + "@sha256:" + "1" * 64,
                                   "--postgres", m.IMAGE.replace("-api", "-postgres") +
                                   "@sha256:" + "2" * 64])
            api = {"HostConfig": {"Dns": ["192.0.2.1"],
                                  "ExtraHosts": ["mail.example.test:host-gateway"]},
                   "Config": {"Env": ["ICLOUD_API_MASTER_KEY=old-key",
                                      "ICLOUD_API_PORT=0", "ICLOUD_API_WEB_ROOT=/app/web",
                                      "ICLOUD_API_TRUSTED_PROXIES=0.0.0.0/0",
                                      "ICLOUD_API_VIEWER_ORIGIN=http://old-viewer"]}}
            viewer = {"Config": {"Env": ["PUBLIC_SHORT_ORIGIN=https://links.example.test",
                                         "MADDY_IMAP_SNI=mail.example.test",
                                         "MADDY_IMAP_HOST=host.docker.internal",
                                         "MADDY_IMAP_PORT=993", "MADDY_IMAP_USER=inbox",
                                         "MADDY_IMAP_PASSWORD=p@$$$HOME#complex",
                                         "UAPI_ADMIN_PASSWORD=unrelated"]}}
            with patch.object(m, "KIT", kit), patch.object(m, "compose", compose):
                for offline in (True, False):
                    body = m.render([api, None, viewer, None], offline)
                    self.assertNotIn("unrelated", body)
                    self.assertNotIn("old-viewer", body)
                    cfg = json.loads(compose("config", "--format", "json", source="-", data=body))
                    self.assertEqual(set(cfg["services"]), {m.NEW})
                    app = cfg["services"][m.NEW]
                    self.assertNotIn("build", app)
                    self.assertNotIn("depends_on", app)
                    self.assertEqual(cfg["networks"]["default"]["name"], "icloud-api_default")
                    self.assertTrue(cfg["networks"]["default"]["external"])
                    self.assertEqual(len(cfg["volumes"]), 6)
                    for name, volume in cfg["volumes"].items():
                        self.assertEqual(volume["name"], "icloud-api_" + name)
                        self.assertTrue(volume["external"])
                    self.assertEqual(app["image"], m.IMAGE + (":v7.0.0" if offline else
                                                             "@sha256:" + "1" * 64))
                    self.assertEqual(set((p["host_ip"], int(p["published"]), int(p["target"]))
                                         for p in app["ports"]), {("127.0.0.1", 20017, 8080),
                                                                   ("127.0.0.1", 21993, 1993)})
                    by_target = {v["target"]: v for v in app["volumes"]}
                    self.assertNotIn("/app/icloud-api", by_target)
                    self.assertTrue(by_target["/run/maddy-admin"]["read_only"])
                    # Compose v2 may omit a false value in rendered JSON.
                    raw_mounts = json.loads(body)["services"][m.NEW]["volumes"]
                    raw = next(v for v in raw_mounts if v["target"] == "/app/viewer")
                    self.assertIs(raw["bind"]["create_host_path"], False)
                    self.assertFalse(by_target["/app/viewer"].get("bind", {}).get("create_host_path", False))
                    self.assertEqual(by_target["/app/viewer"]["source"], str(m.DATA))
                    env = app["environment"]
                    self.assertEqual(env["ICLOUD_API_INIT_EMPTY_STATE"], "false")
                    self.assertEqual(env["ICLOUD_API_MASTER_KEY"], "old-key")
                    self.assertEqual(env["ICLOUD_API_TRUSTED_PROXIES"], "")
                    self.assertEqual(json.loads(body)["services"][m.NEW]["environment"]
                                     ["MADDY_IMAP_PASSWORD"], "p@$$$$$$HOME#complex")
                viewer["Config"]["Env"][0] = "PUBLIC_SHORT_ORIGIN=http://links.example.test"
                with self.assertRaises(SystemExit):
                    m.render([api, None, viewer, None], False)

    def test_stopped_gate(self):
        for status in ("running", "exited"):
            for code in (0, 137):
                item = {"State": {"Status": status, "ExitCode": code, "OOMKilled": False}}
                self.assertEqual(m.stopped(item), status == "exited" and code == 0)

    def test_backup_required_for_rollback(self):
        args = argparse.Namespace(backup=Path("/private/delta"), digest="123")
        with self.assertRaises(SystemExit):
            m.verify_backup(args, True)
        args.digest = "f" * 64
        with patch.object(m, "command") as cmd, patch.object(m, "inspect", return_value=[{}]), \
                patch.object(m, "healthy", return_value=False), self.assertRaises(SystemExit):
            m.verify_backup(args, True)
        self.assertEqual(cmd.call_args.args[0][-2:], ["--candidate", m.NEW])

    def test_stale_files_abort(self):
        with tempfile.TemporaryDirectory() as base:
            root = Path(base).resolve()
            binary, db = root / "api", root / "mail-viewer-reads.db"
            for f in (binary, db, root / "inventory.txt"):
                f.write_bytes(b"before")
            with tarfile.open(root / "host.tar", "w") as out:
                out.add(binary)
                out.add(db)
            args = argparse.Namespace(backup=root, digest="f" * 64)
            with patch.object(m, "command"), patch.object(m, "inspect", return_value=[{"Id": "old"}]), \
                    patch.object(m, "healthy", return_value=True), patch.object(m, "DATA", root), \
                    patch.object(m, "BINARY", binary), patch("recovery.inventory", return_value=b"before"):
                m.verify_backup(args, False)
                db.write_bytes(b"after")
                with self.assertRaises(SystemExit):
                    m.verify_backup(args, False)
                db.write_bytes(b"before")
                (root / "mail-viewer-reads.db-wal").write_bytes(b"new")
                with self.assertRaises(SystemExit):
                    m.verify_backup(args, False)

    def test_rollback_order(self):
        c = {"State": {"Status": "exited", "ExitCode": 0, "OOMKilled": False}}
        old = [{"Id": name} for name in m.OLD]
        with patch.object(m, "candidate", return_value=c), patch.object(m, "verify_backup"), \
                patch.object(m, "inspect", side_effect=[old, [old[0]], [old[2]]]), \
                patch.object(m, "ready_old"), patch.object(m, "layout"), \
                patch.object(m, "healthy", return_value=True), patch.object(m, "docker") as docker, \
                redirect_stdout(io.StringIO()):
            m.rollback(None)
            self.assertEqual(docker.call_args_list, [call("start", m.API), call("start", m.READER)])


if __name__ == "__main__":
    unittest.main()

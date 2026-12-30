#!/usr/bin/env python3
"""Exercise the cold-set protocol without a Docker socket or real service data."""
import contextlib
import io
import json
from pathlib import Path
import sqlite3
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import recovery as r  # noqa: E402


class Fixture(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.out = self.root / "save"
        self.drill = self.root / "new"
        self.vol = {k: self.root / "volumes" / k for k in r.VOLUMES}
        for p in self.vol.values():
            p.mkdir(parents=True)
        pg = self.vol["postgres_data"]
        (pg / "pg_tblspc").mkdir()
        (pg / "PG_VERSION").write_text("17\n")
        for p in (pg / ".icloud-api-database-credentials", self.vol["postgres_config"] / "credentials"):
            p.write_text("test\ntest\nfake\ninstallation\n")
        (self.vol["installation_state"] / "cluster-state").mkdir()
        (self.vol["installation_state"] / "cluster-state/cluster-initialized").write_text("installation\n")
        (self.vol["icloud_api_keys"] / "master.key").write_bytes(b"fake-key")
        (self.vol["icloud_api_mail_archive"] / "sample").write_bytes(b"sample message")
        for name in [r.OLD_BINARY, r.FRONT + "/index.html", "home/web/docker-compose.yml",
                     "home/web/nginx.conf", "opt/icloud-api/compose.yaml",
                     "opt/uapi-mail-viewer/compose.yaml", "opt/maddy/compose.yaml",
                     "opt/maddy/data/credentials.db", "opt/maddy/maddy-admin-helper.py",
                     "etc/systemd/system/maddy-admin-helper.service", "home/web/certs/key.pem"]:
            self.make(name, "example")
        self.make("home/web/conf.d/console.conf", "server 127.0.0.1:20017;\nssl_certificate_key /etc/nginx/certs/key.pem;")
        self.make("home/web/conf.d/links.conf", "proxy_pass http://backend_mail_viewer;")
        self.make("home/web/conf.d/unrelated.conf", "unrelated")
        self.make("etc/crontab", "0 4 * * * root /opt/icloud-api/backup-postgres.sh\n0 0 * * * root unrelated")
        state = self.root / r.STATE
        state.parent.mkdir(exist_ok=True)
        db = sqlite3.connect(state)
        db.executescript("""PRAGMA journal_mode=wal;
            CREATE TABLE meta(k TEXT PRIMARY KEY, v TEXT);
            INSERT INTO meta VALUES ('seeded','1');""")
        # Preserve real WAL/SHM sidecars from a committed transaction.
        wal = {s: Path(str(state) + s).read_bytes() for s in ("", "-wal", "-shm")}
        db.close()
        for suffix, data in wal.items():
            Path(str(state) + suffix).write_bytes(data)
        self.rows = {}
        for i, name in enumerate([r.API, r.DB, r.READER, "maddy", "nginx", r.NEW], 1):
            running = name in (r.DB, "nginx")
            self.rows[name] = {
                "Id": str(i) * 64, "Image": "sha256:" + str(i) * 64, "Name": "/" + name,
                "State": {"Status": "running" if running else "exited", "ExitCode": 0,
                          "Health": {"Status": "healthy"}, "OOMKilled": False},
                "Config": {"Image": name + ":local", "Env": ["HIDDEN=fake-secret"]},
                "Mounts": [], "HostConfig": {}
            }
        for name, bindings in {
            r.API: {"/app/icloud-api": r.OLD_BINARY}, r.NEW: {"/app/viewer": "opt/uapi-mail-viewer/data"},
            r.READER: {"/app/data": "opt/uapi-mail-viewer/data", "/run/maddy-admin": "run/maddy-admin"},
            "nginx": {"/var/www/html": "home/web/html", "/etc/nginx/conf.d": "home/web/conf.d",
                      "/etc/nginx/certs": "home/web/certs"}, "maddy": {"/data": "opt/maddy/data"}
        }.items():
            for mount, local in bindings.items():
                self.rows[name]["Mounts"].append({"Destination": mount, "Type": "bind", "RW": True,
                                                  "Source": str(self.root / local)})
        for name, keys in {
            r.API: set(r.VOLUMES) - {"postgres_data"}, r.NEW: set(r.VOLUMES) - {"postgres_data"},
            r.READER: ["postgres_config", "postgres_socket", "icloud_api_keys", "icloud_api_mail_archive"],
            r.DB: ["postgres_data", "postgres_config", "postgres_socket", "installation_state"],
        }.items():
            for key in keys:
                self.rows[name]["Mounts"].append({"Destination": r.VOLUMES[key], "Type": "volume",
                    "Name": "icloud-api_" + key, "Source": str(self.vol[key]), "RW": True})
        self.helper = b"inactive"
        self.stop_count = 0
        self.bad_dump = False
        self.extra = False
        real_run = r.run

        def mock_run(*args, **kwargs):
            if args[0] == "systemctl":
                return self.helper
            self.assertEqual(args[0], "tar")
            return real_run(*args, **kwargs)

        for key, obj in (("ROOT", self.root), ("docker", self.engine), ("run", mock_run)):
            mock = patch.object(r, key, obj)
            mock.start()
            self.addCleanup(mock.stop)

    def make(self, name, text):
        p = self.root / name
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text)

    def engine(self, *args, src=None, dest=None):
        if args[0] == "inspect":
            if args[3] == "extra-id":
                return json.dumps([{"Id": "extra-id", "Mounts": [{"Source": str(self.vol["postgres_data"]), "RW": True}]}])
            return json.dumps([self.rows[n] for n in args[3:]])
        if args[0] == "volume":
            return json.dumps([{"Name": "icloud-api_" + k, "Driver": "local", "Options": None,
                                "Mountpoint": str(v)} for k, v in self.vol.items()])
        if args[0] == "ps":
            return b"extra-id" if self.extra else b""
        if args[:2] == ("image", "save"):
            with tarfile.open(fileobj=dest, mode="w") as f:
                f.add(self.root / r.OLD_BINARY, arcname="example")
            return
        if args[0] == "exec":
            if "psql" in args:
                return b"1|1|1|1|1\n1|1\n"
            if "backup" in args:
                dest.write(b"PGDMP")
                return
            if "pg_restore" in args:
                self.assertEqual(src.read(), b"PGDMP")
                if self.bad_dump:
                    return b""
                return b"".join(f"TABLE DATA public {t} example\n".encode() for t in r.TABLES)
        if args[0] == "stop":
            self.assertEqual(args[-1], self.rows[r.DB]["Id"])
            self.stop_count += 1
            self.rows[r.DB]["State"]["Status"] = "exited"
            return
        self.fail("unexpected command")

    def backup(self, new=None):
        capture = io.StringIO()
        with contextlib.redirect_stdout(capture):
            r.backup(self.out, new)
        self.assertNotIn("fake-secret", capture.getvalue())
        self.assertEqual(self.stop_count, 1)
        return capture.getvalue().split("manifest-sha256=")[1].strip()

    def test_restore_and_tamper(self):
        digest = self.backup()
        r.verify(self.out, digest, True)
        self.assertEqual((self.out / "runtime.json").stat().st_mode & 0o777, 0o600)
        r.restore(self.out, self.drill, digest)
        self.assertEqual((self.drill / "RESTORED").read_text().strip(), digest)
        self.assertTrue((self.drill / "host" / (r.STATE + "-wal")).is_file())
        self.assertTrue((self.drill / "host" / r.OLD_BINARY).is_file())
        self.assertTrue((self.drill / "tls/home/web/certs/key.pem").is_file())
        self.assertFalse((self.drill / "host/home/web/conf.d/unrelated.conf").exists())
        self.assertNotIn("unrelated", (self.out / "mail-cron.json").read_text())
        self.assertEqual((self.drill / "icloud_api_mail_archive/sample").read_text(), "sample message")
        with self.assertRaises(SystemExit):
            r.restore(self.out, self.drill, digest)
        self.rows[r.DB]["Id"] = "d" * 64
        with self.assertRaises(SystemExit):
            r.verify(self.out, digest, True)
        with self.assertRaises(SystemExit):
            r.verify(self.out, "f" * 64)
        (self.out / "postgres.dump").write_bytes(b"altered")
        with self.assertRaises(SystemExit):
            r.verify(self.out, digest)

    def test_candidate(self):
        self.rows[r.NEW]["State"]["ExitCode"] = 1
        digest = self.backup(r.NEW)
        r.verify(self.out, digest, True, r.NEW)
        with self.assertRaises(SystemExit):
            r.verify(self.out, digest, True)

    def test_other_writer(self):
        self.extra = True
        with self.assertRaises(SystemExit):
            self.backup()
        self.assertEqual(self.stop_count, 0)

    def test_helper_running(self):
        self.helper = b"active"
        with self.assertRaises(SystemExit):
            self.backup()
        self.assertEqual(self.stop_count, 0)

    def test_missing_dump_tables(self):
        self.bad_dump = True
        with self.assertRaises(SystemExit):
            self.backup()
        self.assertFalse((self.out / "SHA256SUMS").exists())
        self.assertEqual(self.stop_count, 0)

    def test_wal_missing(self):
        (self.root / (r.STATE + "-wal")).unlink()
        with self.assertRaises(SystemExit):
            self.backup()
        self.assertEqual(self.stop_count, 0)

    def test_bad_symlink(self):
        (self.root / r.FRONT / "outside").symlink_to("/etc/passwd")
        with self.assertRaises(SystemExit):
            self.backup()
        self.assertEqual(self.stop_count, 0)

    def test_unsafe_tar(self):
        path = self.root / "bad.tar"
        with tarfile.open(path, "w") as f:
            info = tarfile.TarInfo("../outside")
            f.addfile(info)
        with self.assertRaises(SystemExit):
            r.check_tar(path)

    def test_quiescence(self):
        self.rows[r.API]["State"]["Status"] = "running"
        with self.assertRaises(SystemExit):
            self.backup()
        self.rows[r.API]["State"].update(Status="exited", ExitCode=137)
        with self.assertRaises(SystemExit):
            self.backup()
        self.assertEqual(self.stop_count, 0)

    def test_existing_output(self):
        self.out.mkdir()
        with self.assertRaises(SystemExit):
            self.backup()
        self.assertEqual(self.stop_count, 0)


if __name__ == "__main__":
    unittest.main()

"""Daemon-free tests of the exact V7 application exchange and its failure paths."""

from contextlib import ExitStack
from copy import deepcopy
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import upgrade701 as u
from upgrade701 import m

REF = m.IMAGE + "@sha256:" + "a" * 64
REV = "f" * 40
CRON = ("#!/bin/bash\nset -eu\numask 077\nexec /usr/bin/python3 -B "
        "/opt/yuond/v7.0.0/scripts/v7-host/check-prune.py --days 3\n")


def service():
    env = {k: "maddy" for k in m.MADDY_VARS}
    env.update(PUBLIC_SHORT_ORIGIN="https://links.example.test", ICLOUD_API_VIEWER_OWNER="true",
               ICLOUD_API_INIT_EMPTY_STATE="false", ICLOUD_API_ALLOW_WEAK_RECIPIENT_HEADERS="true",
               MADDY_IMAP_PASSWORD="p@$$$HOME#test")
    sources = dict(u.VOLUMES, **{"/app/reader": "/old/dist-reader", "/app/viewer": "/opt/uapi-mail-viewer/data",
                                "/run/maddy-admin": "/run/maddy-admin"})
    mounts = [{"source": src, "target": dst, "type": "volume" if dst in u.VOLUMES else "bind",
               "read_only": dst in u.RO} for dst, src in sources.items()]
    old_ref = m.IMAGE + ":v7.0.0"
    old = {"Config": {"Env": [k + "=" + v for k, v in env.items()], "Image": old_ref},
           "Mounts": [{"Source": v["source"], "Destination": v["target"], "Type": v["type"]} for v in mounts]}
    svc = {"image": old_ref, "deploy": {"replicas": 1}, "container_name": u.NAME, "volumes": mounts,
           "ports": ["127.0.0.1:20017:8080", "127.0.0.1:21993:1993"], "restart": "unless-stopped",
           "read_only": True, "cap_drop": ["ALL"], "environment": {k: v.replace("$", "$$") for k, v in env.items()}}
    spec = {"name": m.PROJECT, "services": {u.NAME: svc},
            "volumes": {v: {"external": True, "name": "icloud-api_" + v} for v in u.VOLUMES.values()},
            "networks": {"default": {"external": True, "name": u.NET}}}
    return old, spec


class Policy(unittest.TestCase):
    def test_release_digest_source(self):
        env = f"API_IMAGE={REF}\nSOURCE={REV}\n"
        self.assertEqual(u.release(env), (REF, REV))
        for bad in (env + env, env.replace(REV, "latest"), env.replace("@sha256:", ":"),
                    env.replace("ghcr.io", "test.example"), env.replace(REF, m.IMAGE + ":latest")):
            with self.assertRaises(SystemExit):
                u.release(bad)
        image = {"Config": {"Labels": {"org.opencontainers.image.version": "v7.0.1",
                                       "org.opencontainers.image.revision": REV}},
                 "Architecture": "amd64", "Os": "linux", "Id": "ok"}
        with patch.object(m, "docker", return_value=json.dumps([image])):
            self.assertEqual(u.image_id(REF, REV), "ok")
            with self.assertRaises(SystemExit):
                u.image_id(REF, "b" * 40)

    def test_keeps_compose_values_and_reader_path(self):
        old, spec = service()
        plan = json.loads(u.render(json.dumps(spec), old, REF, "token"))
        original = spec["services"][u.NAME]
        svc = plan["services"][u.NAME]
        self.assertEqual(plan["name"], u.PROJECT)
        self.assertEqual(svc["image"], REF)
        self.assertEqual(svc["environment"], dict(original["environment"], **u.ROUTING))
        self.assertEqual(svc["volumes"], original["volumes"])
        self.assertEqual(svc["ports"], original["ports"])
        self.assertEqual(svc["environment"]["MADDY_IMAP_PASSWORD"], "p@$$$$$$HOME#test")

    def test_compose_map_order_does_not_change_resolver(self):
        dns = ["192.0.2.1", "192.0.2.2"]
        hosts = ["mx:127.0.0.1", "host.docker.internal:host-gateway", "mx:::1"]
        before = dict(Dns=dns, ExtraHosts=hosts)
        u.check_resolver(before, dict(Dns=dns, ExtraHosts=[
            "host.docker.internal=host-gateway", "mx:127.0.0.1", "mx:::1"]))
        u.check_resolver({}, dict(Dns=[], ExtraHosts=[]))
        for after in (dict(Dns=dns[::-1], ExtraHosts=hosts),
                      dict(Dns=dns, ExtraHosts=hosts[::-1]),
                      dict(Dns=dns, ExtraHosts=hosts[:2]),
                      dict(Dns=dns, ExtraHosts=hosts + [hosts[0]]),
                      dict(Dns=dns, ExtraHosts=hosts[:2] + ["mx:::2"])):
            with self.assertRaises(SystemExit):
                u.check_resolver(before, after)

    def test_compose_null_defaults(self):
        old, spec = service()
        spec["services"][u.NAME].update(entrypoint=None, command=None)
        app = json.loads(u.render(json.dumps(spec), old, REF, "token"))["services"][u.NAME]
        self.assertNotIn("entrypoint", app)
        self.assertNotIn("command", app)

    def test_refuse_changed_site(self):
        old, spec = service()
        for change in (lambda s: s["networks"]["default"].update(external=False),
                       lambda s: s["services"][u.NAME]["environment"].update(MADDY_IMAP_SNI="other"),
                       lambda s: s["services"][u.NAME]["volumes"][0].update(source="/other"),
                       lambda s: s["services"][u.NAME].update(entrypoint=["custom"]),
                       lambda s: s["services"][u.NAME].update(command=[]),
                       lambda s: s["services"][u.NAME].update(ports=["0.0.0.0:20017:8080"])):
            changed = deepcopy(spec)
            change(changed)
            with self.assertRaises(SystemExit):
                u.render(json.dumps(changed), old, REF, "token")

    def test_other_writer_or_readonly_socket(self):
        protected = {"/app/keys": Path("/data/keys"), "/var/run/postgresql": Path("/socket")}
        for source, rw in (("/data", True), ("/data/keys/file", True), ("/socket", False)):
            with self.assertRaises(SystemExit):
                u.writers([{"Mounts": [{"Source": source, "RW": rw}]}], protected)
        u.writers([{"Mounts": [{"Source": "/unrelated", "RW": True}]}], protected)

    def test_does_not_create_absent_cron(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(u, "PRUNE", Path(folder) / "run.sh"), \
                patch.object(u, "regular", lambda path, **kw: path.read_text()):
            self.assertEqual(u.prune_plan(False), {})
            with self.assertRaises(SystemExit):
                u.prune_plan(True)

    @patch.object(sys, "stdout", new_callable=io.StringIO)
    def test_prune_changes_fail_closed_and_restore_without_new_kit(self, output):
        with tempfile.TemporaryDirectory() as folder, patch.object(u, "PRUNE", Path(folder) / "run.sh"), \
                patch.object(u, "STATE", Path(folder) / "state.json"), \
                patch.object(u, "regular", lambda path, **kw: path.read_text()):
            u.PRUNE.write_text(CRON)
            state = {"prune": u.prune_plan(False), "enable": False}
            u.prune_switch(state)
            u.save(state, "active")
            with patch.object(m, "command", side_effect=SystemExit):
                with self.assertRaises(SystemExit):
                    u.toggle(state, True)
            self.assertFalse(json.loads(u.STATE.read_text())["enable"])
            self.assertNotIn("--apply", u.PRUNE.read_text())
            with patch.object(m, "command"):
                u.toggle(state, True)
            self.assertTrue(json.loads(u.STATE.read_text())["enable"])
            self.assertIn("--apply", u.PRUNE.read_text())
            with patch.object(u, "prune_switch", side_effect=OSError):
                with self.assertRaises(OSError):
                    u.toggle(state, False)
            self.assertFalse(json.loads(u.STATE.read_text())["enable"])
            u.toggle(state, False)
            self.assertNotIn("--apply", u.PRUNE.read_text())
            with patch.object(u, "CHECK", Path(folder) / "missing.py"):
                u.prune_switch(state, reverse=True)
            self.assertEqual(u.PRUNE.read_text(), CRON)

    def test_safe_cron_handoff(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(u, "PRUNE", Path(folder) / "run.sh"), \
                patch.object(u, "regular", lambda path, **kw: path.read_text()):
            u.PRUNE.write_text(CRON)
            state = {"prune": u.prune_plan(True), "enable": True}
            with patch.object(m, "command", side_effect=SystemExit("dry run failed")):
                with self.assertRaises(SystemExit):
                    u.prune_switch(state)
            self.assertEqual(u.PRUNE.read_text(), CRON)
            with patch.object(m, "command") as run:
                u.prune_switch(state)
                self.assertNotIn("--apply", run.call_args.args[0])
            self.assertIn("--days 3 --apply", u.PRUNE.read_text())
            u.prune_switch(state, reverse=True)
            self.assertEqual(u.PRUNE.read_text(), CRON)
            u.PRUNE.write_text("custom")
            with self.assertRaises(SystemExit):
                u.prune_plan(True)


class Exchange(unittest.TestCase):
    """Use real inventory, journaling, ID checks, transitions and rollback against a fake daemon."""

    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        root = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        self.old = self.row("original", "img0", m.SOURCE)
        self.new = None
        self.log = []
        self.state = {"old": "original", "image": "img0", "target": "img1",
                      "dependencies": ["pg", "smtp", "net"], "prune": {}, "run": "local"}
        self.set_status(self.old, "running")
        self.check = stack.enter_context(patch.object(u, "mail_check"))
        stack.enter_context(patch.object(u, "STATE", root / "state.json"))
        stack.enter_context(patch.object(u, "owners", lambda project: self.old if project == m.PROJECT else self.new))
        stack.enter_context(patch.object(u, "regular", return_value=json.dumps(
            {"services": {u.NAME: {"environment": {}}}})))
        stack.enter_context(patch.object(u, "guard"))
        stack.enter_context(patch.object(u, "layout", return_value={}))
        stack.enter_context(patch.object(u, "wait"))
        stack.enter_context(patch.object(u, "compose", self.compose))
        stack.enter_context(patch.object(m, "docker", self.docker))
        stack.enter_context(patch.object(m, "inspect", lambda cid: [self.old if cid == "original" else self.new]))
        stack.enter_context(patch.object(sys, "stdout", io.StringIO()))

    @staticmethod
    def row(cid, img, revision):
        return {"Id": cid, "Image": img, "Name": "/" + u.NAME, "HostConfig": {},
                "Config": {"Env": [], "Labels": {"org.opencontainers.image.revision": revision,
                                                 u.RUN_KEY: "local"}}}

    @staticmethod
    def set_status(row, status):
        row["State"] = {"Status": status, "Running": status == "running",
                        "ExitCode": 0, "OOMKilled": False, "Health": {"Status": "healthy"}}

    def compose(self, *args, **kw):
        self.assertEqual(args[0], "create")
        self.assertIn("--no-recreate", args)
        self.assertEqual(self.old["Name"], "/" + u.STANDBY)
        self.assertFalse(self.old["State"]["Running"])
        self.new = self.row("target", "img1", REV)
        self.set_status(self.new, "created")

    def docker(self, action, *args):
        if action == "ps":
            return "original\ntarget" if self.new else "original"
        self.log.append((action, *args))
        if action == "rename":
            self.assertEqual(args[0], "original")
            self.old["Name"] = "/" + args[1]
        elif action == "stop":
            self.set_status(self.old if args[-1] == "original" else self.new, "exited")
        elif action == "start":
            self.assertFalse(self.old["State"]["Running"] or (self.new and self.new["State"]["Running"]))
            self.set_status(self.old if args[0] == "original" else self.new, "running")
        elif action == "rm":
            self.assertEqual(args, ("target",))
            self.assertFalse(self.new["State"]["Running"])
            self.new = None
        else:
            self.fail(action)

    def test_unhealthy_or_missing_does_not_block_rollback(self):
        for failure in ("unhealthy", "removed", "killed", "restarting"):
            u.handoff(self.state)
            self.assertEqual(json.loads(u.STATE.read_text())["phase"], "active")
            if failure == "removed":
                self.new = None
            elif failure == "killed":
                self.set_status(self.new, "exited")
                self.new["State"].update(OOMKilled=True, ExitCode=137)
            elif failure == "restarting":
                self.new["State"].update(Restarting=True)
            else:
                self.new["State"]["Health"]["Status"] = "unhealthy"
            u.rollback(self.state)
            self.assertTrue(m.healthy(self.old))
            self.assertEqual(self.old["Name"], "/" + u.NAME)
            self.assertEqual(json.loads(u.STATE.read_text())["phase"], "restored")
            u.rollback(self.state)
            self.assertIsNone(self.new)

    def test_failed_new_gate_restores_same_container(self):
        self.check.side_effect = SystemExit("invalid archive")
        with self.assertRaisesRegex(SystemExit, "自动回退"):
            u.handoff(self.state)
        self.assertTrue(m.healthy(self.old))
        self.assertIn(("start", "original"), self.log)
        self.assertIsNone(self.new)

    def test_failed_create_still_restores(self):
        with patch.object(u, "compose", side_effect=SystemExit("failed")):
            with self.assertRaisesRegex(SystemExit, "自动回退"):
                u.handoff(self.state)
        self.assertTrue(m.healthy(self.old))

    def test_foreign_container_is_never_stopped(self):
        u.handoff(self.state)
        self.new["Config"]["Labels"][u.RUN_KEY] = "someone-else"
        self.log.clear()
        with self.assertRaises(SystemExit):
            u.rollback(self.state)
        self.assertEqual(self.log, [])


if __name__ == "__main__":
    unittest.main()

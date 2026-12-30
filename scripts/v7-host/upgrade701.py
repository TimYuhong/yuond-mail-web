#!/usr/bin/env python3
"""Replace only the V7 API in the existing V7.0.0 host project.

The old Compose file, exact container, mounts, site files and image survive
the exchange. A separate project prevents Compose from replacing the old
container. Rollback uses the same volumes, never a historical data snapshot.
"""
import argparse
import fcntl
import http.client
import json
import os
from pathlib import Path
import re
import secrets
import signal
import sys
import tempfile
import time

import migrate as m
from migrate import require

NAME = m.NEW
PROJECT = "yuond-v701"
STANDBY = "yuond-v700-standby"
NET = "icloud-api_default"
RUN_KEY = "com.yuond.mail.701"
ROOT = m.PRIVATE / "v7.0.1"
STATE = ROOT / "state.json"
PLAN = ROOT / "compose.json"
PRUNE = Path("/opt/maddy/run-prune.sh")
CHECK = m.HERE / "check-prune.py"
VOLUMES = {path: key for path, key in m.VOLUMES.items() if path != "/var/lib/postgresql/data"}
RO = {"/app/legacy", "/var/run/postgresql", "/run/icloud-api-database", "/app/reader", "/run/maddy-admin"}
ROUTING = {"ICLOUD_API_MADDY_CATCHALL": "true", "ICLOUD_API_ALLOW_WEAK_RECIPIENT_HEADERS": "false"}
PIN = re.escape(m.IMAGE) + r"@sha256:[0-9a-f]{64}"


def regular(path, private=True):
    st = path.lstat()
    require(path.resolve() == path and path.is_file() and st.st_uid == 0 and st.st_nlink == 1
            and not st.st_mode & (0o077 if private else 0o022), "文件类型、权限或路径异常，停止操作")
    return path.read_text()


def replace(path, text, mode=0o600):
    with tempfile.NamedTemporaryFile("w", dir=path.parent, delete=False) as out:
        tmp = Path(out.name)
        try:
            os.fchmod(out.fileno(), mode)
            out.write(text)
            out.flush()
            os.fsync(out.fileno())
            tmp.replace(path)
        finally:
            tmp.unlink(missing_ok=True)
    fd = os.open(path.parent, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def save(state, phase):
    state["phase"] = phase
    replace(STATE, json.dumps(state, sort_keys=True) + "\n")


def release(text):
    # This file is data. Never source it as a shell program.
    values = {}
    for line in text.splitlines():
        key, _, value = line.partition("=")
        if key in ("API_IMAGE", "SOURCE"):
            require(key not in values, "发行参数重复")
            values[key] = value
    require(re.fullmatch(PIN, values.get("API_IMAGE", "")) and
            re.fullmatch(r"[0-9a-f]{40}", values.get("SOURCE", "")), "需要发布包的固定 API 摘要及源码提交")
    return values["API_IMAGE"], values["SOURCE"]


def image_id(ref, revision):
    try:
        raw = m.docker("image", "inspect", ref)
    except SystemExit:
        m.docker("pull", ref)
        raw = m.docker("image", "inspect", ref)
    img, = json.loads(raw)
    labels = img["Config"].get("Labels") or {}
    require(img["Os"] == "linux" and img["Architecture"] == "amd64"
            and labels.get("org.opencontainers.image.version") == "v7.0.1"
            and labels.get("org.opencontainers.image.revision") == revision,
            "镜像版本、平台或源码提交与发布包不符")
    return img["Id"]


def owners(project):
    ids = m.docker("ps", "-aq", "--no-trunc", "--filter",
                   "label=com.docker.compose.project=" + project).split()
    require(len(ids) <= 1, "发现同项目的其他容器，拒绝替换或清理孤儿")
    if not ids:
        return None
    row, = m.inspect(ids[0])
    require(row["Config"]["Labels"]["com.docker.compose.service"] == NAME, "同名项目出现非目标服务")
    return row


def inventory(state=None):
    old, new = owners(m.PROJECT), owners(PROJECT)
    require(old and old["Config"]["Labels"].get("org.opencontainers.image.revision") == m.SOURCE
            and old["Name"] in ("/" + NAME, "/" + STANDBY), "无法确认 V7.0.0 原容器身份")
    if state:
        require(old["Id"] == state["old"] and old["Image"] == state["image"], "原容器已经变化")
    if new:
        require(state and old["Name"] == "/" + STANDBY and new["Name"] == "/" + NAME
                and new["Config"]["Labels"].get(RUN_KEY) == state["run"]
                and new["Image"] == state["target"] and new["Id"] == state.get("new", new["Id"]),
                "候选实例与切换记录不符，不会操作此容器")
    reserved = set(m.docker("ps", "-aq", "--no-trunc", "--filter",
                            "name=^/(" + NAME + "|" + STANDBY + ")$").split())
    require(reserved == {c["Id"] for c in (old, new) if c}, "容器名冲突，拒绝覆盖")
    return old, new


def layout(row):
    host = row["HostConfig"]
    require(host["NetworkMode"] == NET and host["RestartPolicy"]["Name"] == "unless-stopped"
            and not host["Privileged"] and host["ReadonlyRootfs"]
            and set(host["PortBindings"]) == set(m.PORTS), "网络、容器保护或端口发生变化")
    m.check_ports(row)
    mounts = m.mounts(row)
    require(set(mounts) == set(VOLUMES) | {"/app/reader", "/app/viewer", "/run/maddy-admin"}
            and all(x["RW"] == (dst not in RO) for dst, x in mounts.items()), "容器挂载或读写权限不符")
    for dst in VOLUMES:
        m.volume_path(row, dst)
    m.check_bind(row, "/app/viewer", m.DATA)
    m.check_bind(row, "/run/maddy-admin", m.SOCKET.parent)
    reader = Path(mounts["/app/reader"]["Source"])
    m.check_bind(row, "/app/reader", reader)
    require((reader / "index.html").is_file() and (m.DATA / "mail-viewer-reads.db").is_file(),
            "原读信入口或数据库缺失")
    return {dst: x["Source"] for dst, x in mounts.items()}


def writers(rows, protected):
    for row in rows:
        for item in row["Mounts"]:
            if not item.get("Source"):
                continue
            path = Path(item["Source"]).resolve()
            for key, other in protected.items():
                # Even a read-only mount of a Unix socket can open a DB session.
                if item["RW"] or key in ("/var/run/postgresql", "/run/maddy-admin"):
                    require(not (other.is_relative_to(path) or path.is_relative_to(other)),
                            "发现其他实例可访问写入路径或数据库套接字")


def guard(old, new=None, known=None, *, recovery=False):
    sources = layout(old)
    pg, maddy = m.inspect(m.PG, m.MADDY)
    net, = json.loads(m.docker("network", "inspect", NET))
    identities = [pg["Id"], maddy["Id"], net["Id"]]
    require((not known or identities == known) and net["Driver"] == "bridge"
            and pg["HostConfig"]["NetworkMode"] == "none" and m.healthy(pg),
            "原网络、数据库或邮件依赖已变化")
    require(recovery or m.healthy(maddy), "邮件服务未就绪")
    targets = {k: Path(v) for k, v in sources.items()}
    writers([maddy], targets)
    targets["maddy"] = Path("/opt/maddy/data")
    m.check_bind(maddy, "/data", targets["maddy"])
    targets["pg"] = m.volume_path(pg, "/var/lib/postgresql/data")
    require((targets["pg"] / "PG_VERSION").read_text().strip() == "17"
            and all(m.volume_path(pg, k) == targets[k] for k in VOLUMES if k.startswith(("/run/", "/var/"))),
            "PostgreSQL 17 绑定与应用不匹配")
    require(all(p.resolve() == p and p.is_dir() for p in targets.values()), "原挂载目录不可用")
    exclude = {pg["Id"], maddy["Id"], old["Id"]}
    if new:
        exclude.add(new["Id"])
    live = set(m.docker("ps", "-q", "--no-trunc").split()) - exclude
    if live:
        writers(m.inspect(*sorted(live)), targets)
    return identities


def render(raw, old, ref, run):
    spec = json.loads(raw)
    require(set(spec) == {"services", "volumes", "networks", "name"} and spec["name"] == m.PROJECT
            and set(spec["services"]) == {NAME} and spec["networks"] == {
                "default": {"external": True, "name": NET}}
            and spec["volumes"] == {v: {"external": True, "name": "icloud-api_" + v}
                                    for v in VOLUMES.values()}, "原项目、网络或外部卷已变化")
    svc = spec["services"][NAME]
    # Compose config JSON can retain null defaults. Only null is equivalent
    # to inheriting the image defaults. Empty lists also override the image.
    for key in ("entrypoint", "command"):
        if svc.get(key) is None:
            svc.pop(key, None)
    allowed = set(("container_name image restart environment cap_drop deploy dns extra_hosts healthcheck "
                   "logging mem_limit memswap_limit networks ports read_only security_opt stop_grace_period "
                   "tmpfs volumes").split())
    require(set(svc) <= allowed and svc["container_name"] == NAME and svc["deploy"] == {"replicas": 1}
            and svc["image"] == old["Config"]["Image"] and svc["restart"] == "unless-stopped"
            and svc["read_only"] and svc["cap_drop"] == ["ALL"]
            and set(svc["ports"]) == {"127.0.0.1:20017:8080", "127.0.0.1:21993:1993"},
            "私有 Compose 包含不兼容改动")
    env, actual = svc["environment"], m.environment(old)
    require(all(isinstance(v, str) and v == actual[k].replace("$", "$$") for k, v in env.items())
            and all(env.get(k) for k in m.MADDY_VARS + ["PUBLIC_SHORT_ORIGIN"])
            and env.get("ICLOUD_API_VIEWER_OWNER") == "true"
            and env.get("ICLOUD_API_INIT_EMPTY_STATE") == "false", "旧容器与私有 Compose 设置不一致")
    destinations = {v["target"] for v in svc["volumes"]}
    require(destinations == set(m.mounts(old)) and len(destinations) == len(svc["volumes"]),
            "私有 Compose 挂载范围不符")
    for v in svc["volumes"]:
        dst = v["target"]
        expected = VOLUMES.get(dst, m.mounts(old)[dst]["Source"])
        require(v["source"] == expected and v["type"] == m.mounts(old)[dst]["Type"]
                and bool(v.get("read_only")) == (dst in RO), "私有 Compose 挂载配置不符")
    env.update(ROUTING)
    spec["name"] = PROJECT
    svc.update(image=ref, labels={RUN_KEY: run})
    return json.dumps(spec, indent=2, sort_keys=True) + "\n"


def compose(*args, data=None):
    return m.command(["docker", "compose", "--env-file", "/dev/null", "-p", PROJECT,
                      "-f", "-" if data else str(PLAN), *args], data=data)


def wait(cid):
    for _ in range(100):
        c, = m.inspect(cid)
        if m.healthy(c):
            m.http_check()
            conn = http.client.HTTPConnection("127.0.0.1", 20017, timeout=6)
            try:
                conn.request("GET", "/html")
                response = conn.getresponse()
                require(response.status == 200 and b'data-yuond-reader="ready"' in response.read(),
                        "原公开读信入口验证失败")
            finally:
                conn.close()
            return
        require(c["State"]["Status"] in ("running", "restarting"), "应用未能启动")
        time.sleep(1)
    raise SystemExit("等待应用就绪超时")


def mail_check(cid):
    require(json.loads(m.docker("exec", cid, "/app/mail-check", "--timeout=30s"))["ok"],
            "读信及归档校验失败")


def prune_plan(enable):
    if not os.path.lexists(PRUNE):
        require(not enable, "本机没有既有 Maddy 清理入口，不能直接启用")
        return {}
    before = regular(PRUNE, private=False)
    # Only replace the deployed, read-only v7.0.0 wrapper. Do not consume or
    # save arbitrary scripts that could contain implementation-specific secrets.
    require(re.fullmatch(r"#!/bin/bash\nset -eu\numask 077\nexec /usr/bin/python3 -B "
                         r"/opt/yuond/v7\.0\.0/scripts/v7-host/check-prune\.py --days 3\n?", before),
            "现有清理脚本并非 V7.0.0 只读入口，请人工核对")
    require(CHECK.is_file() and CHECK.resolve() == CHECK and re.fullmatch(r"/[a-zA-Z0-9_./-]+", str(CHECK)),
            "清理入口路径不安全")
    preview = before.replace("/opt/yuond/v7.0.0/scripts/v7-host/check-prune.py", str(CHECK))
    return {"before": before, "preview": preview.rstrip() + "\n",
            "mode": PRUNE.stat().st_mode & 0o777}


def prune_switch(state, reverse=False):
    plan = state["prune"]
    if not plan:
        return
    preview = plan["preview"]
    apply = preview.rstrip() + " --apply\n"
    desired = plan["before"] if reverse else (apply if state["enable"] else preview)
    if not reverse:
        require(preview.endswith(f"exec /usr/bin/python3 -B {CHECK} --days 3\n")
                and CHECK.is_file() and CHECK.resolve() == CHECK, "请使用原安装目录内的清理工具")
        if state["enable"]:
            try:
                m.command(["/usr/bin/python3", "-B", str(CHECK), "--days", "3"])
            except SystemExit:
                raise SystemExit("三天清理只读验收失败，请单独运行 check-prune.py --days 3 核对") from None
    actual = regular(PRUNE, private=False)
    require(actual in (plan["before"], preview, apply), "清理入口另有改动，未覆盖")
    if actual != desired:
        replace(PRUNE, desired, plan["mode"])


def toggle(state, enable):
    require(state and state["phase"] == "active" and state["prune"], "需要升级时已接管的三天清理入口")
    # The job shares our lock, and --apply also requires enabled state. An
    # interrupted change therefore never authorizes deletion on its own.
    state["enable"] = enable
    if not enable:
        save(state, "active")
    prune_switch(state)
    if enable:
        save(state, "active")
    print("三天清理已启用。" if enable else "已关闭实际清理，保留只读检查。")


def stop(row):
    if row["State"].get("Paused"):
        m.docker("unpause", row["Id"])
    if row["State"]["Running"] or row["State"].get("Restarting"):
        m.docker("stop", "-t", "60", row["Id"])
    current, = m.inspect(row["Id"])
    require(not current["State"]["Running"] and current["State"]["Status"] in ("exited", "created", "dead"),
            "仍有应用运行，禁止启动第二实例")


def rollback(state):
    # Accept an unhealthy, OOM-killed, restarting or already removed target.
    # Neither a pull nor Compose nor a healthy target is required here.
    old, new = inventory(state)
    guard(old, new, state["dependencies"], recovery=True)
    save(state, "restoring")
    if new:
        stop(new)
        m.docker("rm", new["Id"])  # Never remove volumes or the original container.
    old, current = inventory(state)
    require(not current, "候选容器仍存在")
    if old["Name"] == "/" + STANDBY:
        m.docker("rename", old["Id"], NAME)
    guard(old, known=state["dependencies"], recovery=True)
    if not old["State"]["Running"]:
        m.docker("start", old["Id"])
    wait(old["Id"])
    prune_switch(state, reverse=True)
    save(state, "restored")
    print("V7.0.0 原容器已恢复，共用卷中的新数据保留。")


def host_entries(values):
    # Compose emits a map of host names in arbitrary order. Preserve address
    # preference and duplicates for each name, including IPv6 and host-gateway.
    entries = {}
    for entry in values or []:
        name, sep, address = entry.replace("=", ":", 1).partition(":")
        require(name and sep and address, "主机映射格式异常")
        entries.setdefault(name, []).append(address)
    return entries


def check_resolver(before, after):
    require((before.get("Dns") or []) == (after.get("Dns") or []), "DNS 地址或顺序发生变化")
    require(host_entries(before.get("ExtraHosts")) == host_entries(after.get("ExtraHosts")),
            "额外主机地址或同一主机的映射顺序发生变化")


def handoff(state):
    old, new = inventory(state)
    require(not new and m.healthy(old), "原服务状态在准备期间发生变化")
    guard(old, known=state["dependencies"])
    save(state, "switching")
    try:
        stop(old)
        now, = m.inspect(old["Id"])
        require(m.stopped(now), "原服务非正常停止")
        m.docker("rename", old["Id"], STANDBY)
        compose("create", "--no-build", "--pull", "never", "--no-recreate", NAME)
        old, new = inventory(state)
        require(new and new["State"]["Status"] == "created" and m.stopped(old), "创建候选应用失败")
        state["new"] = new["Id"]
        save(state, "created")
        require(layout(old) == layout(new), "候选挂载路径不一致")
        check_resolver(old["HostConfig"], new["HostConfig"])
        settings = json.loads(regular(PLAN))["services"][NAME]["environment"]
        env = m.environment(new)
        require(all(env.get(k) == v.replace("$$", "$") for k, v in settings.items()),
                "候选容器有效环境与原设置不符")
        guard(old, new, state["dependencies"])
        m.docker("start", new["Id"])
        wait(new["Id"])
        mail_check(new["Id"])
        old, new = inventory(state)
        require(m.stopped(old) and new and m.healthy(new), "候选验收期间容器状态发生变化")
        guard(old, new, state["dependencies"])
        prune_switch(state)
        save(state, "active")
    except BaseException as error:
        # Only SystemExit messages from local guards or m.command are safe.
        reason = str(error) if isinstance(error, SystemExit) else type(error).__name__
        try:
            rollback(state)
        except BaseException:
            raise SystemExit("切换失败且未能确认完整回退，请保持隔离，运行 status 后复核 rollback --maintenance") from None
        raise SystemExit("候选验收未通过，已自动回退至 V7.0.0（" + reason + "）") from None
    print("V7.0.1 通过健康、公开入口、数据库和读信检查。已保留原 V7.0.0 容器。")


def run(args):
    state = json.loads(regular(STATE)) if os.path.lexists(STATE) else None
    if args.action == "rollback":
        require(state, "没有本脚本生成的切换记录，拒绝盲目回退")
        rollback(state)
        return
    if args.action == "disable-prune":
        toggle(state, False)
        return
    old, new = inventory(state)
    if args.action == "status":
        print("phase", state["phase"] if state else "original")
        if state and state["phase"] == "active":
            print("prune", ("enabled" if state["enable"] else "preview") if state["prune"] else "unmanaged")
        for c in (old, new):
            if c:
                print(c["Name"], c["State"]["Status"], c["State"].get("Health", {}).get("Status", "-"))
        return
    ref, rev = release((m.KIT / "release.env").read_text())
    if state and state["phase"] == "active":
        require(new and m.healthy(new) and m.stopped(old) and state["ref"] == ref and state["revision"] == rev,
                "已切换，但状态或版本不同，请使用故障回滚")
        guard(old, new, state["dependencies"])
        if args.action == "enable-prune":
            toggle(state, True)
            return
        require(not args.enable_prune or state["enable"], "已完成升级，请改用 enable-prune")
        print("V7.0.1 已运行，无需重复切换。")
        return
    require(args.action != "enable-prune", "请先完成升级")
    require(not new and old["Name"] == "/" + NAME and m.healthy(old)
            and (not state or state["phase"] == "restored"), "切换中断或状态异常，请先执行 rollback --maintenance")
    deps = guard(old)
    m.check_helper()
    m.http_check()
    mail_check(old["Id"])
    state = {"old": old["Id"], "image": old["Image"], "dependencies": deps,
             "ref": ref, "revision": rev, "run": secrets.token_hex(16),
             "enable": args.enable_prune, "prune": prune_plan(args.enable_prune)}
    source = regular(m.PLAN)
    data = render(source, old, ref, state["run"])
    compose("config", "-q", data=data)
    if args.action == "check":
        print("原实例、原卷、兼容设置和 Compose 预检通过，未拉取镜像或停服。")
        return
    state["target"] = image_id(ref, rev)
    require(regular(m.PLAN) == source, "拉取时原配置发生变化")
    ROOT.mkdir(mode=0o700, exist_ok=True)
    replace(PLAN, data)
    handoff(state)


def main():
    ap = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    ap.add_argument("action", choices=("check", "status", "upgrade", "rollback", "enable-prune", "disable-prune"))
    ap.add_argument("--maintenance", action="store_true", help="已进入维护窗口，已隔离外部访问和其他写入者")
    ap.add_argument("--enable-prune", action="store_true", help="现有三天清理任务通过只读验收后启用实际清理")
    args = ap.parse_args()
    require(args.action not in ("upgrade", "rollback") or args.maintenance, "需确认维护窗口 --maintenance")
    require(not args.enable_prune or args.action in ("check", "upgrade"), "清理参数仅用于预检和升级")
    require(os.geteuid() == 0 and Path("/var/run/docker.sock").is_socket() and not os.getenv("DOCKER_CONTEXT")
            and os.getenv("DOCKER_HOST", "") in ("", m.LOCAL_ENV["DOCKER_HOST"]), "需要本机 root 与 Docker")
    os.umask(0o077)
    for d in (m.PRIVATE, ROOT):
        if d == ROOT and not os.path.lexists(d):
            continue
        require(d.resolve() == d and d.is_dir() and d.stat().st_uid == 0 and not d.stat().st_mode & 0o077,
                "需要 root 专用的配置目录")
    fd = os.open(m.PRIVATE, os.O_DIRECTORY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        run(args)
    finally:
        os.close(fd)


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    signal.signal(signal.SIGHUP, signal.default_int_handler)
    try:
        main()
    except (ValueError, TypeError, OSError, KeyError, IndexError, http.client.HTTPException) as e:
        sys.exit("升级工具已停止，请检查本机状态和私有计划（" + type(e).__name__ + "）")

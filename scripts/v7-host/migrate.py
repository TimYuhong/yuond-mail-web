#!/usr/bin/env python3
"""Same-host cutover. No service is stopped on preflight, prepare or pull."""
import argparse
import fcntl
import http.client
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import sys
import time
import tarfile
from urllib.parse import urlsplit

HERE = Path(__file__).resolve().parent
KIT = HERE.parents[1]
PRIVATE = Path("/etc/yuond/v7-host")
PLAN = PRIVATE / "compose.json"
API, PG, READER, MADDY = "icloud-api", "icloud-api-postgres-1", "uapi-mail-viewer", "maddy"
OLD = [API, PG, READER, MADDY]
PROJECT, NEW = "yuond-v7", "yuond-v7-api"
DATA = Path("/opt/uapi-mail-viewer/data")
BINARY = Path("/opt/icloud-api/runtime/adaptive-1221/icloud-api")
SOCKET = Path("/run/maddy-admin/admin.sock")
IMAGE = "ghcr.io/timyuhong/yuond-mail-api"
SOURCE = "19528c60277eadc054e959d9228c98c60b4580d8"
VOLUMES = {
    "/app/legacy": "icloud_api_data",
    "/app/keys": "icloud_api_keys",
    "/app/mail-archive": "icloud_api_mail_archive",
    "/var/run/postgresql": "postgres_socket",
    "/run/icloud-api-database": "postgres_config",
    "/run/icloud-api-installation": "installation_state",
    "/var/lib/postgresql/data": "postgres_data",
}
MADDY_VARS = ["MADDY_IMAP_" + x for x in ("HOST", "SNI", "PORT", "USER", "PASSWORD")]
LOCAL_ENV = {"PATH": "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
             "HOME": "/root", "DOCKER_HOST": "unix:///var/run/docker.sock"}
PORTS = {"8080/tcp": "20017", "1993/tcp": "21993"}


def require(test, why):
    if not test:
        raise SystemExit(why)


def command(args, *, env=LOCAL_ENV, data=None):
    # Docker errors can include expanded credentials. Do not emit raw diagnostics.
    r = subprocess.run(args, input=data, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                       text=True, env=env)
    require(r.returncode == 0, f"命令失败 ({' '.join(args[:2])})。保持维护模式，核对当前阶段。")
    return r.stdout.strip()


def docker(*args):
    return command(["docker", *args])


def compose(*args, source=PLAN, data=None):
    return command(["docker", "compose", "--env-file", "/dev/null", "-p", PROJECT,
                    "-f", str(source), *args], data=data)


def inspect(*names):
    return json.loads(docker("container", "inspect", *names))


def candidate():
    ids = docker("ps", "-aq", "--filter", f"name=^/{NEW}$")
    if not ids:
        return None
    c, = inspect(NEW)
    labels = c["Config"]["Labels"] or {}
    require(c["Name"] == "/" + NEW and labels.get("com.docker.compose.project") == PROJECT
            and labels.get("com.docker.compose.service") == NEW
            and labels.get("org.opencontainers.image.revision") == SOURCE,
            "同名容器身份不符，拒绝操作")
    return c


def environment(c):
    return dict(x.split("=", 1) for x in c["Config"]["Env"] if "=" in x)


def mounts(c):
    return {m["Destination"]: m for m in c["Mounts"] if m["Type"] in ("volume", "bind")}


def volume_path(c, target):
    m = mounts(c)[target]
    require(m["Type"] == "volume" and m["Name"] == "icloud-api_" + VOLUMES[target]
            and m.get("Driver") == "local", "卷或驱动与盘点不一致 " + target)
    return Path(m["Source"])


def check_bind(c, target, source):
    m = mounts(c)[target]
    require(m["Type"] == "bind" and Path(m["Source"]) == source and source.resolve() == source,
            "绑定不一致 " + target)


def healthy(c):
    return c["State"]["Status"] == "running" and c["State"].get("Health", {}).get("Status") == "healthy"


def stopped(c):
    return c["State"]["Status"] == "exited" and c["State"]["ExitCode"] in (0, 143) and not c["State"]["OOMKilled"]


def stopped_candidate(c):
    state = c["State"]
    return state["Status"] == "created" or (state["Status"] == "exited" and
           state["ExitCode"] in (0, 1, 2, 143) and not state["OOMKilled"])


def check_ports(c):
    ports = c["HostConfig"]["PortBindings"]
    for k, p in PORTS.items():
        require(ports.get(k) == [{"HostIp": "127.0.0.1", "HostPort": p}], "端口或绑定地址变化 " + k)


def layout(containers):
    api, pg, reader, maddy = containers
    for c, name in zip(containers, OLD):
        require(c["Name"] == "/" + name, "容器名称已变化")
    for c, name in ((api, API), (pg, "postgres")):
        labels = c["Config"]["Labels"]
        require(labels["com.docker.compose.project"] == API and
                labels["com.docker.compose.service"] == name, "旧项目身份不符")
    for c in (api, reader):
        require(c["HostConfig"]["RestartPolicy"]["Name"] in ("unless-stopped", "no"),
                "旧应用自动启动策略不安全")
    check_ports(api)
    require(api["HostConfig"]["NetworkMode"] == "icloud-api_default", "旧 API 网络不匹配")
    require(pg["HostConfig"]["NetworkMode"] == "none", "PostgreSQL 网络不匹配")
    check_bind(api, "/app/icloud-api", BINARY)
    require(BINARY.is_file() and not mounts(api)["/app/icloud-api"]["RW"], "旧程序挂载不符")
    require(set(mounts(api)) == (set(VOLUMES) - {"/var/lib/postgresql/data"}) | {"/app/icloud-api"},
            "存在未审阅的额外挂载，请先适配")
    check_bind(reader, "/app/data", DATA)
    check_bind(reader, "/run/maddy-admin", SOCKET.parent)
    check_bind(maddy, "/data", Path("/opt/maddy/data"))
    for target in VOLUMES:
        if target != "/var/lib/postgresql/data":
            volume_path(api, target)
        if target in ("/var/run/postgresql", "/run/icloud-api-database", "/run/icloud-api-installation"):
            volume_path(pg, target)
        if target in ("/var/run/postgresql", "/run/icloud-api-database", "/app/keys", "/app/mail-archive"):
            volume_path(reader, target)
    require((volume_path(pg, "/var/lib/postgresql/data") / "PG_VERSION").read_text().strip() == "17",
            "需匹配原 PostgreSQL 17")
    keys = volume_path(api, "/app/keys")
    require((keys / "admin-path").stat().st_size and (environment(api).get("ICLOUD_API_MASTER_KEY") or
            (keys / "master.key").stat().st_size), "缺少主密钥或管理路径")
    credentials = (volume_path(pg, "/run/icloud-api-database") / "credentials").read_text().splitlines()
    initialized = volume_path(pg, "/run/icloud-api-installation") / "app-state/key-initialized"
    require(len(credentials) == 4 and credentials[3] and initialized.read_text().strip() == credentials[3],
            "安装身份与凭据不匹配")
    db = DATA / "mail-viewer-reads.db"
    require(db.is_file() and not db.is_symlink() and db.stat().st_size > 0, "缺少原始读信状态")
    for path in (DATA, db):
        s = path.stat()
        require((s.st_uid == 10001 and s.st_mode & 0o200) or
                (s.st_gid == 10001 and s.st_mode & 0o020), "原读信目录或文件对 UID 10001 不可写")
    require(not Path(str(db) + "-journal").exists(), "请先核验 SQLite 回滚日志")


def render(old, offline):
    source = KIT / "mail-stack/icloud-api" / ("compose.offline.yaml" if offline else "compose.yaml")
    model = json.loads(compose("config", "--format", "json", source=source))
    app = model["services"][API]
    require("build" not in app and re.fullmatch(re.escape(IMAGE) +
            (r":v7\.0\.0" if offline else r"@sha256:[0-9a-f]{64}"), app["image"]),
            "必须使用正式免编译部署包")
    api, _, viewer, _ = old
    values, previous, public = app["environment"], environment(api), environment(viewer)
    # Transfer existing effective settings, never eval or source an old .env.
    for name in ("MASTER_KEY", "MAIL_CONTENT_LIMIT_BYTES", "PUBLIC_IMAP_SERVER_NAME",
                 "PUBLIC_IMAP_TLS_CERT_FILE", "PUBLIC_IMAP_TLS_KEY_FILE", "ADMIN_USER",
                 "ADMIN_PASSWORD", "OAUTH_TOKEN", "SESSION_TTL", "POLL_INTERVAL", "IMAP_TIMEOUT",
                 "SYNC_TIMEOUT", "SYNC_CONCURRENCY", "SHUTDOWN_TIMEOUT", "MAX_MESSAGE_BYTES",
                 "MAX_BODY_BYTES"):
        key = "ICLOUD_API_" + name
        if key in previous:
            values[key] = previous[key]
    values["TZ"] = previous.get("TZ", values["TZ"])
    for key in [*MADDY_VARS, "PUBLIC_SHORT_ORIGIN"]:
        require(public.get(key), "缺少旧读信参数 " + key)
        values[key] = public[key]
    origin = urlsplit(values["PUBLIC_SHORT_ORIGIN"])
    require(origin.scheme == "https" and origin.hostname and not origin.username and
            not origin.query and not origin.fragment and origin.path in ("", "/"), "旧短链来源应为 HTTPS 站点")
    values.update(ICLOUD_API_COOKIE_SECURE="true", ICLOUD_API_INIT_EMPTY_STATE="false",
                  ICLOUD_API_TRUSTED_PROXIES="", ICLOUD_API_ALLOW_WEAK_RECIPIENT_HEADERS="false")
    # Compose interpolates all scalar values, including passwords containing $.
    app["environment"] = {k: v.replace("$", "$$") for k, v in values.items()}
    app.pop("depends_on")
    app["deploy"] = {"replicas": 1}
    app.update(container_name=NEW, mem_limit="768m", memswap_limit="1536m")
    app["ports"] = [f"127.0.0.1:{host}:{inside.split('/')[0]}" for inside, host in PORTS.items()]
    # Preserve the existing DNS overrides including any host-gateway mapping
    # required by the Maddy TLS name. Keep Docker's generic gateway alias.
    app["dns"] = api["HostConfig"].get("Dns") or app["dns"]
    hosts = list(api["HostConfig"].get("ExtraHosts") or [])
    if not any(x.startswith(("host.docker.internal:", "host.docker.internal=")) for x in hosts):
        hosts.append("host.docker.internal=host-gateway")
    app["extra_hosts"] = hosts
    app["volumes"] = [v for v in app["volumes"] if v["type"] == "volume" and v["target"] != "/app/viewer"]
    for target, path, ro in (("/app/viewer", DATA, False), ("/app/reader", KIT / "dist-reader", True),
                             ("/run/maddy-admin", SOCKET.parent, True)):
        app["volumes"].append({"type": "bind", "source": str(path), "target": target, "read_only": ro,
                               "bind": {"create_host_path": False}})
    volumes = {volume: {"external": True, "name": API + "_" + volume}
               for target, volume in VOLUMES.items() if target != "/var/lib/postgresql/data"}
    require({m["source"] for m in app["volumes"] if m["type"] == "volume"} == set(volumes),
            "外部卷未完整匹配")
    spec = {"name": PROJECT, "services": {NEW: app}, "volumes": volumes,
            "networks": {"default": {"external": True, "name": "icloud-api_default"}}}
    result = json.dumps(spec, indent=2, sort_keys=True) + "\n"
    compose("config", "-q", source="-", data=result)
    return result


def stage(old, offline):
    require(all(healthy(c) for c in old), "准备前请确认旧系统全部健康")
    require(not candidate(), "候选实例已存在")
    require((KIT / "dist-reader/index.html").is_file() and (KIT / "dist/index.html").is_file(),
            "缺少发行包前端")
    spec = render(old, offline)
    PRIVATE.mkdir(parents=True, mode=0o700, exist_ok=True)
    require(PRIVATE.resolve() == PRIVATE and PRIVATE.stat().st_uid == 0 and
            not PRIVATE.stat().st_mode & 0o077, "配置目录需为 root 私有")
    with PLAN.open("x") as file:
        file.write(spec)
    print("已写入仅含 V7 API 的私有 Compose。禁止粘贴配置及其展开结果。")


def checked_plan(old):
    require(PLAN.resolve() == PLAN and PLAN.is_file() and PLAN.stat().st_uid == 0 and
            not PLAN.stat().st_mode & 0o077, "请检查私有配置的路径、属主和权限")
    content = PLAN.read_text()
    ref = json.loads(content)["services"][NEW]["image"]
    require(content == render(old, ref.endswith(":v7.0.0")), "旧环境或配置已变化，请重新核对和准备")
    return ref


def ensure_candidate_image(ref):
    image, = json.loads(docker("image", "inspect", ref))
    require(image["Os"] == "linux" and image["Architecture"] == "amd64" and
            image["Config"]["Labels"].get("org.opencontainers.image.revision") == SOURCE,
            "镜像架构或发行提交不符合要求")
    return image["Id"]


def verify_backup(args, rollback):
    require(args.backup and args.backup.is_absolute() and re.fullmatch("[a-f0-9]{64}", args.digest or ""),
            "需要绝对备份路径和本次备份的独立可信 SHA256SUMS 摘要")
    opts = [sys.executable, str(HERE / "recovery.py"), "verify", str(args.backup),
            "--host", "--digest", args.digest]
    if rollback:
        opts.extend(["--candidate", NEW])
    command(opts)
    # Verify against the still-live PG after the cold backup has been restarted.
    sys.dont_write_bytecode = True
    import recovery
    pg, = inspect(PG)
    require(healthy(pg) and recovery.inventory(pg["Id"]) == (args.backup / "inventory.txt").read_bytes(),
            "PG 未就绪或计数及 UID 已变化，重新停写并建立本次恢复点")
    # The archived binary is a bind mount, its content cannot be inferred from
    # the old image ID. Compare it and the SQLite files before enabling a writer.
    members = [BINARY, DATA / "mail-viewer-reads.db"]
    with tarfile.open(args.backup / "host.tar", mode="r|") as archive:
        found = set()
        for member in archive:
            path = Path("/") / member.name
            if path not in members and str(path) not in (str(members[1]) + "-wal", str(members[1]) + "-shm"):
                continue
            require(member.isfile() and path.is_file() and path.resolve() == path,
                    "旧程序或读信库文件缺失")
            with archive.extractfile(member) as saved, path.open("rb") as live:
                for block in iter(lambda: saved.read(1024 * 1024), b""):
                    require(live.read(len(block)) == block, "旧程序或读信库与本次备份不一致")
                require(not live.read(1), "备份后又有新数据")
            found.add(path)
    for suffix in ("-wal", "-shm"):
        sidecar = Path(str(members[1]) + suffix)
        if sidecar.exists():
            members.append(sidecar)
    require(found == set(members), "读信库、侧文件或运行程序与备份不一致")


def stop(c):
    if c["State"]["Running"] or c["State"]["Restarting"]:
        docker("stop", "-t", "90", c["Id"])
    c, = inspect(c["Id"])
    require(stopped_candidate(c), "候选实例退出异常，请保持维护状态")


def check_helper():
    # The original Python helper and its Go replacement implement the same
    # read-only request. A stale socket file alone does not indicate readiness.
    for _ in range(10):
        try:
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
                client.settimeout(3)
                client.connect(str(SOCKET))
                client.sendall(b'{"action":"list_domains"}\n')
                with client.makefile("rb") as f:
                    response = json.loads(f.readline(1024 * 1024))
                require(isinstance(response, dict) and response.get("ok") is True,
                        "Maddy 管理助手只读请求失败")
                return
        except (OSError, ValueError):
            time.sleep(1)
    raise SystemExit("Maddy 管理助手未就绪，请检查服务与套接字")


def ready_old(old):
    api, pg, viewer, maddy = old
    require(healthy(pg) and healthy(maddy), "等待原 PG 和 Maddy 就绪")
    check_helper()
    require(stopped(api) and stopped(viewer), "旧 API 与读信服务须先正常停写")
    # Reject any extra running writer sharing the same persistent volumes.
    watch = {"icloud-api_" + v for v in VOLUMES.values()}
    protected = [DATA, Path("/opt/maddy/data")]
    for c in old:
        protected.extend(Path(m["Source"]) for m in c["Mounts"] if m.get("Name") in watch)
    others = set(docker("ps", "-q", "--no-trunc").split()) - {pg["Id"], maddy["Id"]}
    for cid in others:
        for m in json.loads(docker("inspect", "--type", "container", "-f", "{{json .Mounts}}", cid)) or []:
            if m["RW"] and m.get("Source"):
                src = Path(m["Source"]).resolve()
                require(m.get("Name") not in watch and not any(
                    src.is_relative_to(p) or p.is_relative_to(src) for p in protected),
                    "还有运行中容器可写入原数据")


def http_check():
    for path in ("/livez", "/readyz", "/healthz"):
        conn = http.client.HTTPConnection("127.0.0.1", 20017, timeout=10)
        try:
            conn.request("GET", path)
            response = conn.getresponse()
            require(response.status == 200, "健康检查返回异常")
            if path == "/healthz":
                status = json.loads(response.read())
                require(status["db"] and status["mail_events"], "数据库或事件服务未就绪")
        finally:
            conn.close()


def upgrade(args, old):
    ref = checked_plan(old)
    expected = ensure_candidate_image(ref)
    verify_backup(args, False)
    old = inspect(*OLD)
    ready_old(old)
    require(not candidate() and not docker("ps", "-aq", "--filter",
            "label=com.docker.compose.project=" + PROJECT), "V7 项目已存在，不覆盖")
    db = str(DATA / "mail-viewer-reads.db")
    require(Path(db + "-wal").is_file() == Path(db + "-shm").is_file(),
            "发现不成对的 SQLite 侧文件，请先在副本核查")
    # Verify the exact existing identities after the extended archive check.
    layout(old)
    require(checked_plan(old) == ref, "配置已改变")
    try:
        compose("up", "-d", "--no-deps", "--no-build", "--pull", "never",
                "--wait", "--wait-timeout", "180", NEW)
        c = candidate()
        require(c and healthy(c) and c["Image"] == expected, "候选版本不匹配或尚未健康")
        check_ports(c)
        check_bind(c, "/app/viewer", DATA)
        check_bind(c, "/app/reader", KIT / "dist-reader")
        require("/app/icloud-api" not in mounts(c), "新程序不能由原挂载覆盖")
        for target in VOLUMES:
            if target != "/var/lib/postgresql/data":
                volume_path(c, target)
        now = inspect(*OLD)
        require([o["Id"] for o in old] == [n["Id"] for n in now] and
                stopped(now[0]) and stopped(now[2]) and healthy(now[1]) and healthy(now[3]),
                "旧容器状态已变化")
        http_check()
        result = json.loads(docker("exec", c["Id"], "/app/mail-check", "--timeout=30s"))
        require(result["ok"], "mail-check 未通过")
    except BaseException:
        c = candidate()
        if c and c["Image"] == expected:
            stop(c)
        print("升级检查失败。核实候选实例停写后备份增量，禁止直接重启旧版。", file=sys.stderr)
        raise
    print("V7 API 已通过健康门槛。入口仍需维护，先验收数据和两个站点。")


def rollback(args):
    c = candidate()
    require(c and stopped_candidate(c), "候选实例须先停写")
    verify_backup(args, True)
    old = inspect(*OLD)
    layout(old)
    ready_old(old)
    started = []
    try:
        for c in (old[0], old[2]):
            started.append(c["Id"])
            docker("start", c["Id"])
            for _ in range(120):
                current, = inspect(c["Id"])
                if healthy(current):
                    break
                time.sleep(1)
            else:
                raise SystemExit("旧版应用健康检查超时")
    except BaseException:
        docker("stop", "-t", "90", *reversed(started))
        raise
    print("原 API 和 Python 读信实例已启动，保留最新数据。请核对增量并恢复旧站点。")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["preflight", "prepare", "pull", "upgrade",
                                             "stop", "rollback", "status"])
    parser.add_argument("--offline", action="store_true", help="prepare 时使用离线镜像标签")
    parser.add_argument("--backup", type=Path)
    parser.add_argument("--digest")
    parser.add_argument("--maintenance", action="store_true",
                        help="确认已隔离外部访问及其他写入者，并完成恢复演练")
    args = parser.parse_args()
    os.umask(0o077)
    require(os.geteuid() == 0 and Path("/var/run/docker.sock").is_socket() and
            not os.getenv("DOCKER_CONTEXT") and os.getenv("DOCKER_HOST", "") in
            ("", LOCAL_ENV["DOCKER_HOST"]), "仅支持本机 root Docker")
    require(not args.offline or args.action == "prepare", "--offline 仅用于 prepare")
    if args.action in ("upgrade", "stop", "rollback"):
        require(args.maintenance, "缺少维护窗口确认 --maintenance")
    # A read-only lock also works during preflight, without creating a file.
    with (HERE / "recovery.py").open("rb") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if args.action == "stop":
            c = candidate()
            require(c is not None, "未找到 V7 实例")
            stop(c)
            print("V7 已停止。继续保持维护，记录并备份增量。")
            return
        old = inspect(*OLD)
        if args.action == "status":
            for c in [*old, candidate()]:
                if c:
                    print(c["Name"], c["State"]["Status"],
                          c["State"].get("Health", {}).get("Status", "-"))
            return
        if args.action == "rollback":
            rollback(args)
            return
        layout(old)
        if args.action == "preflight":
            require(all(healthy(c) for c in old), "存在未就绪的旧容器")
            check_helper()
            render(old, False)
            print("旧部署、原卷、PG17、读信目录、21993 及免编译 Compose 已核对。未写入配置。")
        elif args.action == "prepare":
            stage(old, args.offline)
        elif args.action == "pull":
            ref = checked_plan(old)
            if "@sha256:" in ref:
                compose("pull", NEW)
            ensure_candidate_image(ref)
            print("V7 API 镜像已就绪，未启动。")
        elif args.action == "upgrade":
            upgrade(args, old)


if __name__ == "__main__":
    try:
        main()
    except (KeyError, TypeError, ValueError, OSError, IndexError, http.client.HTTPException,
            tarfile.TarError) as error:
        # File contents, env values, HTTP errors and JSON can all contain secrets.
        sys.exit("本机检查失败，请核对权限、实际部署与候选实例状态 (" + type(error).__name__ + ")")

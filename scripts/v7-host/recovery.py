#!/usr/bin/env python3
"""为已核实的四个 Compose 项目创建停写恢复集。还原始终写入新目录。"""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import sqlite3
import stat
import subprocess
import sys
import tarfile
import tempfile

ROOT = Path("/")
API = "icloud-api"
DB = "icloud-api-postgres-1"
READER = "uapi-mail-viewer"
NEW = "yuond-v7-api"
ENTRY = "/usr/local/bin/icloud-api-postgres-entrypoint"
APP = "opt/icloud-api"
OLD_BINARY = f"{APP}/runtime/adaptive-1221/icloud-api"
STATE = "opt/uapi-mail-viewer/data/mail-viewer-reads.db"
WEB = "home/web"
FRONT = f"{WEB}/html/yuond-mail-web"
VOLUMES = {
    "postgres_data": "/var/lib/postgresql/data",
    "postgres_config": "/run/icloud-api-database",
    "installation_state": "/run/icloud-api-installation",
    "postgres_socket": "/var/run/postgresql",
    "icloud_api_keys": "/app/keys",
    "icloud_api_mail_archive": "/app/mail-archive",
    "icloud_api_data": "/app/legacy",
}
PERSIST = set(VOLUMES) - {"postgres_socket"}
COLD_FILES = {"host.tar", "tls.tar", *(key + ".tar" for key in PERSIST)}
FILES = COLD_FILES | {"identity.json", "images.tar", "postgres.dump", "inventory.txt",
                      "mail-cron.json", "runtime.json"}
TAR = ("tar", "--numeric-owner", "--acls", "--xattrs")
TABLES = ("accounts", "aliases", "archived_messages", "alias_messages", "imap_sync_states")
SQL = "BEGIN READ ONLY; SELECT " + ", ".join(
    "(SELECT count(*) FROM " + table + ")" for table in TABLES
) + "; SELECT account_id,last_uid FROM imap_sync_states ORDER BY account_id; COMMIT;"


def check(ok, message):
    if not ok:
        raise SystemExit("已停止，" + message)


def run(*cmd, src=None, dest=None):
    # Do not print command arguments, SQL errors or file names from private inputs.
    result = subprocess.run(cmd, stdin=src or subprocess.DEVNULL,
                            stdout=dest or subprocess.PIPE, stderr=subprocess.DEVNULL,
                            env={"PATH": "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
                                 "HOME": "/root", "LC_ALL": "C.UTF-8"})
    check(result.returncode == 0, "命令失败，请在受控终端核对 " + cmd[0] + " 的权限、空间及服务状态")
    return result.stdout


def docker(*args, **kwargs):
    return run("docker", "--host", "unix:///var/run/docker.sock", *args, **kwargs)


def sha(path):
    h = hashlib.sha256()
    with path.open("rb") as f:
        for block in iter(lambda: f.read(1024 * 1024), b""):
            h.update(block)
    return h.hexdigest()


def private_dir(path):
    check(path.is_dir() and path.resolve() == path and path.stat().st_uid == os.geteuid()
          and not path.stat().st_mode & 0o077, "请使用绝对路径、当前用户独占的 0700 目录，不能用软链接")


def fresh(path):
    private_dir(path.parent)
    for live in (APP, "opt/uapi-mail-viewer", "opt/maddy", "var/lib/docker",
                 "home/web", "etc", "run", "proc", "sys", "dev"):
        check(not path.is_relative_to(ROOT / live), "输出必须与服务目录、Docker 数据及系统配置隔离")
    check(path.is_absolute() and path.resolve() == path and not os.path.lexists(path),
          "输出目录须为受控父目录下尚不存在的新路径")
    path.mkdir(mode=0o700)


def require_file(path):
    check(path.resolve() == path and path.is_file() and path.stat().st_size > 0,
          "必要文件缺失、内容为空或路径包含软链接，请核对 " + path.name)


def store(path, data):
    path.write_text(json.dumps(data, indent=2, sort_keys=True) + "\n")


def inspect(names):
    data = json.loads(docker("inspect", "--type", "container", *names))
    rows = {r["Name"].lstrip("/"): r for r in data}
    check(set(rows) == set(names), "未找到指定的原容器")
    return rows


def identify(candidate):
    names = [API, DB, READER, "maddy", "nginx"] + ([NEW] if candidate else [])
    rows = inspect(names)
    identity = {}
    for name, row in rows.items():
        check(re.fullmatch("[0-9a-f]{64}", row["Id"]) and
              re.fullmatch("sha256:[0-9a-f]{64}", row["Image"]), "无法确认容器身份")
        mounts = {x["Destination"]: [x["Type"], x.get("Name"), x["Source"], x["RW"]]
                  for x in row["Mounts"] if x["Type"] in ("bind", "volume")}
        identity[name] = {"id": row["Id"], "image": row["Image"], "tag": row["Config"]["Image"],
                          "mounts": mounts}
    return rows, identity


def validate_layout(identity):
    named = {
        DB: ["postgres_data", "postgres_config", "postgres_socket", "installation_state"],
        API: sorted(set(VOLUMES) - {"postgres_data"}),
        READER: ["postgres_config", "postgres_socket", "icloud_api_keys", "icloud_api_mail_archive"],
    }
    binds = {
        API: {"/app/icloud-api": OLD_BINARY},
        READER: {"/app/data": "opt/uapi-mail-viewer/data", "/run/maddy-admin": "run/maddy-admin"},
        "maddy": {"/data": "opt/maddy/data"},
        "nginx": {"/var/www/html": f"{WEB}/html", "/etc/nginx/conf.d": f"{WEB}/conf.d",
                  "/etc/nginx/certs": f"{WEB}/certs"},
    }
    if NEW in identity:
        named[NEW] = named[API]
        binds[NEW] = {"/app/viewer": "opt/uapi-mail-viewer/data"}
    paths = {}
    for service, metadata in identity.items():
        mounts = metadata["mounts"]
        for dest, relative in binds.get(service, {}).items():
            expected = str(ROOT / relative)
            check(dest in mounts and mounts[dest][0] == "bind" and mounts[dest][2] == expected,
                  f"{service} 绑定目录不符 {dest}")
        for key in named.get(service, []):
            dest = VOLUMES[key]
            check(dest in mounts and mounts[dest][:2] == ["volume", "icloud-api_" + key],
                  f"{service} 数据卷不符 {dest}")
            p = Path(mounts[dest][2])
            check(paths.setdefault(key, p) == p and p.is_absolute() and p.resolve() == p and p.is_dir(),
                  "卷必须为同一台主机的本地真实目录")
        if service not in ("nginx", NEW):
            expected = set(binds.get(service, {})) | {VOLUMES[k] for k in named.get(service, [])}
            check(set(mounts) == expected, f"{service} 出现额外挂载，请先补充备份范围")
    vols = json.loads(docker("volume", "inspect", *["icloud-api_" + k for k in VOLUMES]))
    check(len(set(paths.values())) == len(vols) == len(VOLUMES), "数据卷数量不匹配")
    for vol in vols:
        key = vol["Name"].removeprefix("icloud-api_")
        check(vol["Driver"] == "local" and not vol.get("Options")
              and paths[key] == Path(vol["Mountpoint"]), "拒绝外部存储驱动或转挂载卷")
    return paths


def quiet(rows, paths, cold=False):
    for name, row in rows.items():
        if name == "nginx":
            continue
        s = row["State"]
        if name == DB and not cold:
            check(s["Status"] == "running" and s.get("Health", {}).get("Status") == "healthy",
                  "备份开始前请保持原 PostgreSQL 健康运行")
            continue
        if name == NEW and s["Status"] == "created" and not s["OOMKilled"]:
            continue
        # A V7 candidate that failed its own startup can exit nonzero.
        allowed = {DB: (0,), NEW: (0, 1, 2, 143)}.get(name, (0, 143))
        check(s["Status"] == "exited" and not s["OOMKilled"] and s["ExitCode"] in allowed,
              f"{name} 必须已正常停止，强杀或异常退出须先检查")
    helper = run("systemctl", "show", "maddy-admin-helper.service", "-p", "ActiveState", "--value")
    check(helper.strip() == b"inactive", "请先正常停止 maddy-admin-helper")
    # Reject other containers with writable aliases into the same data trees.
    active = docker("ps", "-q", "--no-trunc").decode().split()
    if active:
        protected = [
            *paths.values(), ROOT / "opt/maddy/data", (ROOT / STATE).parent]
        for other in json.loads(docker("inspect", "--type", "container", *active)):
            if not cold and other["Id"] == rows[DB]["Id"]:
                continue
            for m in other["Mounts"]:
                if m["RW"] and m.get("Source"):
                    p = Path(m["Source"]).resolve()
                    check(not any(p.is_relative_to(q) or q.is_relative_to(p) for q in protected),
                          "存在其他容器可写入原数据")


def host_files(candidate):
    roots = [APP, "opt/uapi-mail-viewer", "opt/maddy", FRONT, f"{WEB}/docker-compose.yml",
             f"{WEB}/nginx.conf"]
    for f in (OLD_BINARY, STATE, f"{FRONT}/index.html", *roots[4:],
              *(d + "/compose.yaml" for d in roots[:3])):
        require_file(ROOT / f)
    check(os.path.lexists(ROOT / (STATE + "-wal")) == os.path.lexists(ROOT / (STATE + "-shm"))
          and not os.path.lexists(ROOT / (STATE + "-journal")), "读信状态日志不完整")
    optional = ["etc/systemd/system/maddy-admin-helper.service",
                "etc/systemd/system/maddy-admin-helper.service.d", "etc/yuond",
                f"{WEB}/.env", f"{WEB}/conf.d/waf"]
    if candidate:
        optional += ["opt/yuond/v7.0.0"]
    roots += [d for d in optional if (ROOT / d).exists()]
    tls = set()
    count = 0
    for folder in ("conf.d", "stream.d"):
        for conf in sorted((ROOT / WEB / folder).glob("*.conf")):
            body = re.sub(r"(?m)#.*$", "", conf.read_text())
            if not re.search(r"backend_(?:icloud_api|mail_viewer)|yuond-mail-web|/viewer-assets/|:(?:20017|20019|21993)\b", body):
                continue
            require_file(conf)
            roots.append(str(conf.relative_to(ROOT)))
            if folder == "conf.d":
                count += 1
            for raw in re.findall(r"(?m)^\s*ssl_(?:certificate(?:_key)?|trusted_certificate)\s+([^;]+);", body):
                value = raw.strip().strip("\"'")
                check(value.startswith("/etc/nginx/certs/") and ".." not in Path(value).parts,
                      "发现外部证书或变量，须单独处理")
                item = f"{WEB}/certs/" + value.removeprefix("/etc/nginx/certs/")
                resolved = (ROOT / item).resolve()
                check(resolved.is_relative_to(ROOT / WEB / "certs") or
                      resolved.is_relative_to(ROOT / "etc/letsencrypt"), "证书链接指向范围外")
                require_file(resolved)
                tls.add(item)
    check(count >= 2, "未匹配到管理站和短链两个站点")
    check(all((ROOT / item).resolve() == ROOT / item for item in roots), "配置目录包含外部链接")
    return roots, sorted(tls)


def cron_lines():
    # Keep mail jobs only. Never reinstall another site's crontab.
    files = [ROOT / "etc/crontab", ROOT / "var/spool/cron/crontabs/root",
             *(ROOT / "etc/cron.d").glob("*")]
    out = {}
    for p in files:
        if not p.is_file() or p.is_symlink():
            continue
        lines = [s for s in p.read_text().splitlines() if re.search(
            r"maddy|icloud-api|yuond|uapi-mail-viewer|backup-postgres", s, re.I)]
        if lines:
            out[str(p.relative_to(ROOT))] = lines
    return out


def check_tar(path):
    with tarfile.open(path, mode="r|") as archive:
        for m in archive:
            name = PurePosixPath(m.name)
            check(not name.is_absolute() and ".." not in name.parts and
                  (m.isfile() or m.isdir() or m.issym() or m.islnk()), "归档含不安全条目")
            if m.issym() or m.islnk():
                link = PurePosixPath(m.linkname)
                level = len(name.parent.parts) if m.issym() else 0
                check(not link.is_absolute(), "归档含绝对符号链接，须单独处理")
                for part in link.parts:
                    level += -1 if part == ".." else 1
                    check(level >= 0, "归档含越界链接")


def pack(out, base, names, dereference=False):
    flags = ["--dereference", "--no-recursion"] if dereference else []
    if not names:
        flags += ["--files-from=/dev/null"]
    run(*TAR, "-cf", str(out), "-C", str(base), *flags, "--", *names)
    check_tar(out)


def state_check(file, scratch):
    # Use a scratch copy even when verifying. SQLite may replay WAL.
    with tempfile.TemporaryDirectory(dir=scratch) as tmp:
        copy = Path(tmp) / file.name
        for suffix in ("", "-wal", "-shm"):
            source = file.with_name(file.name + suffix)
            if os.path.lexists(source):
                require_file(source)
                shutil.copyfile(source, copy.with_name(file.name + suffix))
        db = sqlite3.connect(copy)
        try:
            check(db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
                  and db.execute("PRAGMA journal_mode").fetchone() == ("wal",)
                  and db.execute("SELECT v FROM meta WHERE k='seeded'").fetchone() in (("1",), (1,)),
                  "读信库未初始化或完整性检查未通过")
        finally:
            db.close()


def pg_check(data, config, install):
    for p in (data / "PG_VERSION", config / "credentials", data / ".icloud-api-database-credentials",
              install / "cluster-state/cluster-initialized"):
        require_file(p)
    check((data / "PG_VERSION").read_text().strip() == "17" and
          not any((data / "pg_tblspc").iterdir()) and not (data / "pg_wal").is_symlink(),
          "仅支持 PostgreSQL 17 本地数据卷，外部表空间或 WAL 需另做快照")
    shared = (config / "credentials").read_bytes()
    check(shared == (data / ".icloud-api-database-credentials").read_bytes()
          and len(shared.splitlines()) == 4 and shared.splitlines()[-1]
          == (install / "cluster-state/cluster-initialized").read_bytes().strip(),
          "PG 物理卷与凭据、安装标记不匹配")


def inventory(cid):
    return docker("exec", cid, ENTRY, "psql", "-XAtq", "-v", "ON_ERROR_STOP=1", "-c", SQL)


def capture_pg(out, cid):
    before = inventory(cid)
    check(re.fullmatch(rb"\d+(?:\|\d+){4}", before.split(b"\n", 1)[0]), "数据库计数无效")
    (out / "inventory.txt").write_bytes(before)
    with (out / "postgres.dump").open("xb") as dest:
        docker("exec", cid, ENTRY, "backup", dest=dest)
    with (out / "postgres.dump").open("rb") as src:
        listing = docker("exec", "-i", cid, "pg_restore", "--list", src=src)
    check(all(f"TABLE DATA public {t} ".encode() in listing for t in TABLES)
          and before == inventory(cid), "缺少必要表或停写期间数据库记录变化")


def seal(out):
    data = "".join(f"{sha(out / name)}  {name}\n" for name in sorted(FILES))
    for name in FILES:
        path = out / name
        path.chmod(0o600)
        with path.open("rb") as f:
            os.fsync(f.fileno())
    tmp = out / "INCOMPLETE"
    with tmp.open("x") as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
    tmp.chmod(0o600)
    tmp.rename(out / "SHA256SUMS")
    fd = os.open(out, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)
    return sha(out / "SHA256SUMS")


def backup(out, candidate):
    rows, identity = identify(candidate)
    paths = validate_layout(identity)
    quiet(rows, paths)
    roots, certs = host_files(candidate)
    for src in [*paths.values(), *(ROOT / p for p in roots + certs)]:
        check(not out.is_relative_to(src), "备份目录与输入重叠")
    fresh(out)
    store(out / "identity.json", identity)
    store(out / "runtime.json", {
        k: {"env": row["Config"].get("Env", []), "hosts": row["HostConfig"].get("ExtraHosts"),
            "ports": row["HostConfig"].get("PortBindings")}
        for k, row in rows.items() if k != "nginx"
    })
    cron = cron_lines()
    store(out / "mail-cron.json", cron)
    pg_check(paths["postgres_data"], paths["postgres_config"], paths["installation_state"])
    state_check(ROOT / STATE, out)
    print("正在保存实际使用的镜像和停写的主机目录。", flush=True)
    images = sorted({v["image"] for v in identity.values()})
    with (out / "images.tar").open("xb") as dest:
        docker("image", "save", *images, dest=dest)
    run("tar", "-tf", str(out / "images.tar"), dest=subprocess.DEVNULL)
    pack(out / "host.tar", ROOT, roots)
    pack(out / "tls.tar", ROOT, certs, dereference=True)
    cid = identity[DB]["id"]
    capture_pg(out, cid)
    current, found = identify(candidate)
    check(identity == found, "导出期间容器发生变化")
    quiet(current, paths)
    print("逻辑导出通过。现在停止经核验的原 PG 容器。结束或失败后请按维护方案确认服务状态。", flush=True)
    docker("stop", "--time", "120", cid)
    current, found = identify(candidate)
    check(identity == found, "原容器发生变化")
    quiet(current, paths, cold=True)
    check(not os.path.lexists(paths["postgres_data"] / "postmaster.pid"), "PG 未干净关机")
    pg_check(paths["postgres_data"], paths["postgres_config"], paths["installation_state"])
    for key in sorted(PERSIST):
        pack(out / (key + ".tar"), paths[key], ["."])
    current, found = identify(candidate)
    check(identity == found, "归档期间容器发生变化")
    quiet(current, paths, cold=True)
    # Detect edits made while the database volumes were captured, e.g. a
    # scheduler rewriting host configuration after the first tar pass.
    for name, base in [("host", ROOT), *((k, paths[k]) for k in sorted(PERSIST))]:
        run(*TAR, "-df", str(out / (name + ".tar")), "-C", str(base), dest=subprocess.DEVNULL)
    if certs:
        run(*TAR, "--dereference", "-df", str(out / "tls.tar"), "-C", str(ROOT), dest=subprocess.DEVNULL)
    check(cron == cron_lines(), "邮局定时任务在备份期间发生变化")
    digest = seal(out)
    print("完整恢复集已创建。数据库仍处于停止状态。请将下列摘要另存于可信介质。")
    print(f"manifest-sha256={digest}")


def verify(path, digest=None, host=False, candidate=None):
    private_dir(path)
    manifest = path / "SHA256SUMS"
    check({f.name for f in path.iterdir()} == FILES | {manifest.name}, "恢复集不完整或存在额外文件")
    for p in path.iterdir():
        info = p.lstat()
        check(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size > 0
              and not info.st_mode & 0o077 and info.st_uid == os.geteuid(), "恢复集文件权限或类型异常")
    if digest is not None:
        check(sha(manifest) == digest, "清单与外部留存的摘要不同")
    expected = "".join(f"{sha(path / name)}  {name}\n" for name in sorted(FILES))
    check(expected.encode() == manifest.read_bytes(), "恢复集摘要不符")
    identity = json.loads((path / "identity.json").read_text())
    if host:
        _, current = identify(candidate)
        check(current == identity, "容器、绑定或镜像 ID 与备份不符，请核实恢复点和主机")
    return identity


def restore(path, target, digest):
    verify(path, digest)
    check(not target.is_relative_to(path), "不能解包到备份内")
    for name in sorted(COLD_FILES):
        check_tar(path / name)
    fresh(target)
    for name in sorted(COLD_FILES):
        # TLS extracted separately so a link from host.tar can never redirect it.
        directory = target / name.removesuffix(".tar")
        directory.mkdir()
        run(*TAR, "-xf", str(path / name), "-C", str(directory), "--same-permissions")
    state_check(target / "host" / STATE, target)
    pg_check(target / "postgres_data", target / "postgres_config", target / "installation_state")
    (target / "RESTORED").write_text(digest + "\n")
    print("已解包到独立目录，SQLite 及 PG 绑定检查通过。尚未加载镜像、启动服务或覆盖任何原数据。")


def main():
    os.umask(0o077)
    p = argparse.ArgumentParser(description=__doc__)
    actions = p.add_subparsers(dest="action", required=True)
    b = actions.add_parser("backup", help="停写后执行，停止原 PG，不自动启动")
    b.add_argument("--maintenance", action="store_true", required=True,
                   help="确认访问已隔离，计划任务、上游投递、助手和所有应用写入者已停，可停 PG")
    v = actions.add_parser("verify", help="只读核对指定恢复集")
    v.add_argument("--host", action="store_true", help="额外匹配本机保留的容器与挂载")
    r = actions.add_parser("restore", help="仅解包到不存在的目录")
    for cmd in [b, v, r]:
        cmd.add_argument("path", type=Path)
    for cmd in [b, v]:
        cmd.add_argument("--candidate", choices=(NEW,), help="回退前额外包含 V7 容器")
    v.add_argument("--digest")
    r.add_argument("target", type=Path)
    r.add_argument("--digest", required=True, help="创建备份时单独留存的 SHA256SUMS 摘要")
    args = p.parse_args()
    check(os.geteuid() == 0, "需要宿主机本地 root 权限")
    if args.action == "backup":
        check(Path("/var/run/docker.sock").is_socket() and not os.getenv("DOCKER_CONTEXT")
              and os.getenv("DOCKER_HOST", "") in ("", "unix:///var/run/docker.sock"),
              "仅支持宿主机本地 Docker")
        with Path(__file__).open("rb") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            backup(args.path, args.candidate)
    elif args.action == "restore":
        restore(args.path, args.target, args.digest)
    else:
        verify(args.path, args.digest, args.host, args.candidate)
        print("本机身份与校验清单匹配。" if args.host else "校验清单匹配。")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, sqlite3.Error, tarfile.TarError) as exc:
        sys.exit(f"恢复操作中止（{type(exc).__name__}），请确认服务状态，勿使用未完成的输出。")

#!/usr/bin/env python3
"""Stage, install or reverse the two Yuond v7 host-network Nginx sites."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import tempfile

ROOT = Path(__file__).resolve().parents[2]
NAMES = ("console.conf", "links.conf", "index.html")
VIEWER = "backend_mail_viewer"
UPSTREAM = re.compile(r"(?ms)^[ \t]*upstream[ \t]+([\w-]+)\s*\{([^{}]+)\}")
LOCATION = re.compile(r"(?ms)^(?P<indent>[ \t]*)location[ \t]+(?P<key>[^\n]+?)\s*\{[ \t]*\n.*?^(?P=indent)\}")
OLD_STATIC = "9840b8c268e3a957ee0a3fce901be62a8edebb46f50c3d6c5ca77c2842c98d76"


def check(ok, message):
    if not ok:
        raise SystemExit(message)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def file(path):
    check(path.is_file() and path.resolve() == path and path.stat().st_nlink == 1,
          "需要独立普通文件，不允许软链接或硬链接。")
    return path.read_bytes()


def directory(path):
    path = path.absolute()
    check(path.is_dir() and path.resolve() == path, "目录不存在或经过软链接。")
    return path


def discover(conf):
    sites = []
    for p in sorted(conf.glob("*.conf")):
        check(p.is_file(), "conf.d 存在无法检查的站点。")
        if VIEWER.encode() in p.read_bytes():
            sites.append((p, file(p).decode()))
    check(len(sites) == 2, "需要恰好两个使用旧读信上游的站点。")
    sites.sort(key=lambda site: "yuond-mail-web/assets/" not in site[1])
    return [p for p, _ in sites]


def section(data, start, end):
    check(data.count(start) == data.count(end) == 1 and data.index(start) < data.index(end),
          "模板布局有差异，请在副本中复核对应的 location。")
    return data[data.index(start):data.index(end)]


def normalized(data):
    return " ".join(re.sub(r"(?m)#.*$", "", data).split())


def render(console, links, admin=None):
    # Reuse the actual hostnames, certificates, WAF, access controls, headers
    # and global upgrade map. Never regenerate the whole vhost from an example.
    upstreams = list(UPSTREAM.finditer(console))
    go = [m for m in upstreams if re.search(r"\bserver\s+127\.0\.0\.1:20017\s*;", m[2])]
    old = [m for m in upstreams if m[1] == VIEWER and re.search(r"\bserver\s+127\.0\.0\.1:20019\s*;", m[2])]
    check(len(go) == len(old) == 1 and go[0][1] != VIEWER, "请核对 20017 和 20019 的上游定义。")
    api = go[0][1]
    check(all(len(re.findall(r"\bserver\s+", normalized(m[2]))) == 1 for m in [go[0], old[0]]),
          "不支持多节点上游。")
    console = console.replace(old[0][0], "", 1)
    prefixes = set(re.findall(r"/([0-9a-f]{32})/admin\b", normalized(console)))
    check(len(prefixes) == 1, "无法唯一确定旧管理入口。")
    prefix = prefixes.pop()
    if admin is not None:
        check(admin.strip().rstrip("/") == "/" + prefix + "/admin", "密钥卷中的入口与代理入口不同。")
    base = ROOT / "mail-stack/nginx"
    tpl = (base / "console.conf.example").read_text().replace("backend_icloud_api", api)
    links_tpl = (base / "links.conf.example").read_text().replace("backend_icloud_api", api)
    for source in (console, links):
        check("/viewer-assets/" not in normalized(source), "发现已有新读信路径，请先核对。")
    check(re.search(r"location\s+/\s*\{\s*return\s+404\s*;\s*\}", normalized(links)),
          "短链站点必须保留默认拒绝。")
    check("/admin" not in normalized(links) and "yuond-mail-web" not in normalized(links)
          and len(re.findall(r"\bproxy_pass\s", normalized(links))) == 5,
          "短链站点含额外路由，已停止。")

    def update(site, public):
        keys = []

        def revise(match):
            block = match[0]
            if VIEWER not in normalized(block):
                return block
            key = normalized(match["key"])
            keys.append(key)
            block, n = re.subn(r"(?m)^([ \t]*proxy_pass\s+http://)backend_mail_viewer\s*;",
                               r"\g<1>" + api + ";", block)
            check(n == 1, "不支持带路径改写的旧代理。")
            if key == "^~ /api/v1/view":
                block = block.replace(match["key"], '~ "^/api/v1/view(/|$)"', 1)
            if "events" in key:
                check("proxy_buffering off;" in normalized(block) and "gzip off;" in normalized(block)
                      and "proxy_read_timeout 300s;" in normalized(block), "SSE 代理配置不符合旧版要求。")
            if public or "/api/v1/view" in key:
                check("access_log off;" in normalized(block), "公开读信请求必须禁用访问日志。")
            if public:
                check(not re.search(r"(?i)\bproxy_set_header (cookie|authorization) ", normalized(block)),
                      "请核对已有凭据头处理。")
                insert = match["indent"] + '    proxy_set_header '
                block = block[:block.rindex("\n")] + "\n" + insert + 'Cookie "";\n' + insert + 'Authorization "";\n' + match["indent"] + "}"
            return block

        result = LOCATION.sub(revise, site)
        required = ["^~ /api/v1/view", "= /api/v1/view/events"]
        if public:
            required += ["= /", '~ "^/html/[A-Za-z0-9]{8,16}/events$"', '~ "^/(html|json)(/|$)"']
        else:
            path = f"/{prefix}/admin/api/v1/"
            required += ["= " + path + "mail-box/events", "^~ " + path + "mail-box/", "= " + path + "aliases",
                         '~ "^' + path + 'aliases/[0-9]+(/(rotate-credentials|rotate-key))?$"',
                         '~ "^' + path + 'accounts/[0-9]+$"']
        check(sorted(keys) == sorted(required) and VIEWER not in normalized(result)
              and ":20019" not in normalized(result), "旧代理路径与归档不一致，未修改站点。")
        return result

    console = update(console, False)
    links = update(links, True)
    asset = "location ^~ /__ADMIN_PATH__/admin/assets/"
    login = "location = /__ADMIN_PATH__/admin/login"
    current = section(console, asset.replace("__ADMIN_PATH__", prefix), login.replace("__ADMIN_PATH__", prefix))
    new = section(tpl, asset, login)
    signature = normalized(current.replace(prefix, "__ADMIN_PATH__"))
    check(signature == normalized(new) or digest(signature.encode()) == OLD_STATIC,
          "旧 React 路由有定制内容，无法安全自动替换。")
    insert = section(tpl, "location ^~ /viewer-assets/", "    # Legacy token view routes")
    console = console.replace(current, insert + "    " + new.replace("__ADMIN_PATH__", prefix), 1)
    marker = re.search(r"(?m)^[ \t]*location\s+/\s*\{\s*return\s+404\s*;", links)
    check(marker, "无法定位短链站点默认拒绝规则。")
    insert = section(links_tpl, "    location ^~ /viewer-assets/", "    # Block everything else")
    links = links[:marker.start()] + insert + links[marker.start():]
    return console.encode(), links.encode()


def bundle(dist):
    directory(dist)
    spec = json.loads(file(dist / "console-release.json"))
    index = file(dist / "index.html")
    check(spec["version"] == 1 and digest(index) == spec["index"] and spec["assets"]
          and b'src="./assets/' in index, "静态入口校验失败。")
    data = {}
    for name, want in spec["assets"].items():
        check(re.fullmatch(r"assets/[\w.-]+-[\w-]{8}\.[\w.]+", name), "静态文件不是预期的指纹资源。")
        data[name] = file(dist / name)
        check(digest(data[name]) == want, "静态文件校验失败。")
    return index, data


def replace(target, data, create=False):
    # No clobbering on asset collision. Each file changes by a same-dir rename.
    info = target.parent.stat() if create else target.stat()
    with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as f:
        temp = Path(f.name)
        try:
            f.write(data)
            f.flush()
            if os.geteuid() == 0:
                os.fchown(f.fileno(), info.st_uid, info.st_gid)
            os.fchmod(f.fileno(), 0o644 if create else stat.S_IMODE(info.st_mode))
            os.fsync(f.fileno())
            if create:
                os.link(temp, target)
            else:
                temp.replace(target)
        finally:
            temp.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("stage", "install", "rollback"))
    parser.add_argument("--plan", type=Path, required=True)
    parser.add_argument("--conf-dir", type=Path, default=Path("/home/web/conf.d"))
    parser.add_argument("--web-root", type=Path, default=Path("/home/web/html/yuond-mail-web"))
    parser.add_argument("--dist", type=Path, default=ROOT / "dist")
    parser.add_argument("--admin-file", type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    conf, web = directory(args.conf_dir), directory(args.web_root)
    directory(web / "assets")
    plan = args.plan.absolute()
    check(plan == plan.resolve() and not any(plan.is_relative_to(p) for p in (conf, web.parent)),
          "计划目录不能位于站点、配置目录内或经过链接。")
    if args.mode == "stage":
        sites = discover(conf)
        old = [file(p) for p in [*sites, web / "index.html"]]
        admin = file(args.admin_file.absolute()).decode() if args.admin_file else None
        new = [*render(old[0].decode(), old[1].decode(), admin), bundle(args.dist.absolute())[0]]
        plan.mkdir(mode=0o700)
        meta = {"sites": [p.name for p in sites], "conf": str(conf), "web": str(web)}
        for sub, files in (("before", old), ("after", new)):
            (plan / sub).mkdir()
            for key, data in zip(NAMES, files):
                (plan / sub / key).write_bytes(data)
            meta[sub] = [digest(data) for data in files]
        (plan / "plan.json").write_text(json.dumps(meta))
        print("已生成两站点及 React 入口的私有副本，线上文件未变。")
        return

    check(directory(plan).stat().st_mode & 0o077 == 0 and plan.stat().st_uid == os.geteuid(),
          "计划目录必须由当前用户持有且仅本人可访问。")
    meta = json.loads(file(plan / "plan.json"))
    check(meta["web"] == str(web) and meta["conf"] == str(conf) and len(set(meta["sites"])) == 2
          and len(meta["sites"]) == 2 and all(Path(s).name == s and s.endswith(".conf") for s in meta["sites"]),
          "目标位置与计划不符。")
    targets = [*(conf / s for s in meta["sites"]), web / "index.html"]
    before, after = [[file(plan / sub / name) for name in NAMES] for sub in ("before", "after")]
    check(list(map(digest, before)) == meta["before"] and list(map(digest, after)) == meta["after"],
          "计划文件已变化，请复核。")
    actual = [file(p) for p in targets]
    check(all(a in (b, c) for a, b, c in zip(actual, before, after)), "现场文件已变化，不能覆盖。")
    if args.mode == "install":
        index, assets = bundle(args.dist.absolute())
        check(after == [*render(before[0].decode(), before[1].decode()), index], "候选配置或前端与计划不同。")
        for name, data in assets.items():
            target = web / name
            if target.exists():
                check(file(target) == data, "已有同名不同内容的静态资源。")
            else:
                replace(target, data, True)
        desired = after
    else:
        desired = before
    changed = []
    try:
        for target, previous, data in zip(targets, actual, desired):
            if data != previous:
                check(file(target) == previous, "检测到并发修改。")
                replace(target, data)
                changed.append((target, previous, data))
    except BaseException:
        for target, previous, data in reversed(changed):
            if file(target) == data:
                replace(target, previous)
        raise
    print("文件切换完成。尚未重载，请先在原 nginx 容器内运行 nginx -t。")


if __name__ == "__main__":
    try:
        main()
    except (OSError, UnicodeError, KeyError, ValueError) as exc:
        raise SystemExit("站点文件或静态包检查失败，请在私有终端检查权限及格式。错误类型 " + type(exc).__name__) from None

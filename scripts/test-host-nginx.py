#!/usr/bin/env python3
"""Use the archived two-site configuration and a loopback-only Nginx fixture."""
import argparse
import contextlib
import hashlib
import http.client
import io
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
PREFIX = "013579abcdef2468" * 2
ADMIN = "/" + PREFIX + "/admin"
ENTRY = b'<script src="./assets/bundle-01234567.js"></script>'
ASSET = "assets/bundle-01234567.js"


def output(*args, **opts):
    return subprocess.check_output(args, cwd=ROOT, **opts)


def port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@contextlib.contextmanager
def fixture(tmp, docker):
    # Leave the production location blocks intact. Remove TLS, WAF and QUIC
    # listeners only in the loopback HTTP fixture, keeping the real route order.
    folder = "/fixture" if docker else str(tmp)
    scratch = "/tmp" if docker else folder
    listen, api = (18080, 20017) if docker else (port(), port())
    while listen == api:
        api = port()
    public = f"127.0.0.1:{listen}"
    nginx = f"""
worker_processes 1;
error_log stderr crit;
pid {"/tmp/nginx.pid" if docker else folder + "/nginx.pid"};
events {{}}
http {{
    access_log off;
    client_body_temp_path {scratch}/body;
    proxy_temp_path {scratch}/proxy;
    fastcgi_temp_path {scratch}/fastcgi;
    scgi_temp_path {scratch}/scgi;
    uwsgi_temp_path {scratch}/uwsgi;
    map $http_upgrade $connection_upgrade {{ default upgrade; '' ''; }}
    server {{
        listen 127.0.0.1:{api};
        location / {{ return 200 "go:$uri|$http_cookie|$http_authorization"; }}
    }}
"""
    for name in ("console", "links"):
        site = (tmp / f"conf/{name}.conf").read_text()
        pre, _, tls = site.split("server {")
        tls = re.sub(r"(?m)^\s*(?:listen|ssl_certificate(?:_key)?|include|add_header_inherit)\s+[^;]+;", "", tls)
        nginx += pre + "server {\n    listen " + public + ";\n" + tls
    nginx = nginx.replace("127.0.0.1:20017;", f"127.0.0.1:{api};").replace("/var/www/html", folder + "/html")
    (tmp / "http.conf").write_text(nginx + "}\n")
    cmd = ["-p", folder, "-e", "stderr", "-c", folder + "/http.conf"]
    if docker:
        # Unprivileged nginx workers need traversal to the synthetic HTML.
        tmp.chmod(0o711)
        for parent in (tmp / "html", tmp / "html/yuond-mail-web", tmp / "html/yuond-mail-web/assets"):
            parent.chmod(0o755)
        (tmp / "html/yuond-mail-web/index.html").chmod(0o644)
        run = ["docker", "run", "--network", "none", "--rm",
               "-v", f"{tmp}:/fixture:ro", "--entrypoint", "nginx"]
        output(*run, "nginx:alpine", *cmd, "-t")
        cid = output(*run, "-d", "nginx:alpine", *cmd, "-g", "daemon off;").decode().strip()
    else:
        binary = os.environ.get("NGINX_BIN", "nginx")
        output(binary, *cmd, "-t")
        proc = subprocess.Popen([binary, *cmd, "-g", "daemon off;"])

    class Stream:
        def __init__(self, data):
            self.data = data

        def makefile(self, *args):
            return io.BytesIO(self.data)

    def request(host, path):
        req = (f"GET {path} HTTP/1.1\r\nHost: {host}.example.org\r\n"
               "Cookie: sid=test\r\nAuthorization: Bearer test\r\nConnection: close\r\n\r\n").encode()
        if docker:
            stream = Stream(output("docker", "exec", "-i", cid, "/bin/busybox", "nc", "-w", "5",
                                   "127.0.0.1", str(listen), input=req, timeout=10))
        else:
            stream = socket.create_connection(("127.0.0.1", listen), timeout=3)
            stream.sendall(req)
        try:
            with http.client.HTTPResponse(stream) as response:
                response.begin()
                return response.status, response.headers, response.read()
        finally:
            if not docker:
                stream.close()

    try:
        for _ in range(30):
            try:
                request("links", "/")
                break
            except (OSError, subprocess.CalledProcessError):
                time.sleep(0.1)
        yield request
    finally:
        if docker:
            subprocess.run(["docker", "rm", "-f", cid], check=True, stdout=subprocess.DEVNULL)
        else:
            proc.terminate()
            proc.wait(timeout=5)



def check_tls(tmp):
    # Optional full-template syntax check on a native HTTP/3-capable Nginx >=1.29.3.
    output("openssl", "req", "-nodes", "-x509", "-newkey", "rsa:2048",
           "-keyout", tmp / "fixture_key.pem", "-out", tmp / "fixture_cert.pem",
           "-days", "1", "-subj", "/CN=example.org", stderr=subprocess.DEVNULL)
    (tmp / "waf").mkdir(exist_ok=True)
    (tmp / "waf/server-default-local.inc").write_text("add_header X-Test allow;")
    source = f"error_log stderr warn; pid {tmp}/nginx.pid; events {{}} http {{ access_log off;\n"
    source += "map $http_upgrade $connection_upgrade {default upgrade; '' '';}\n"
    for name in ("client_body", "proxy", "uwsgi", "fastcgi", "scgi"):
        source += f"{name}_temp_path {tmp}/{name};\n"
    for label in ("console", "links"):
        content = (tmp / f"conf/{label}.conf").read_text()
        source += content.replace("/etc/nginx/private-certs/" + label + ".example.org_", str(tmp / "fixture_")).replace(
            "/etc/nginx/conf.d/waf/", str(tmp / "waf") + "/")
    source = re.sub(r"(?m)^\s*listen \[::\][^;]*;", "", source)
    for original in ("80", "443"):
        source = source.replace("listen " + original, f"listen 127.0.0.1:{port()}")
    (tmp / "tls.conf").write_text(source + "}\n")
    output(os.environ.get("NGINX_BIN", "nginx"), "-e", "stderr", "-t", "-p", tmp, "-c", tmp / "tls.conf")


def exercise(tmp, tag, docker, tls):
    web, dist, conf = tmp / "html/yuond-mail-web", tmp / "dist", tmp / "conf"
    plan = tmp / "plan"
    for d in (web / "assets", dist / "assets", conf):
        d.mkdir(parents=True, exist_ok=True)
    (tmp / "admin").write_text(ADMIN + "/\n")
    (web / "index.html").write_text("legacy")
    (web / "assets/old.js").write_text("old")
    (dist / "index.html").write_bytes(ENTRY)
    (dist / ASSET).write_bytes(b"js")
    (dist / "console-release.json").write_text(json.dumps({
        "version": 1, "index": hashlib.sha256(ENTRY).hexdigest(), "assets": {ASSET: hashlib.sha256(b"js").hexdigest()}
    }))
    (tmp / "html/another-site").write_bytes(b"untouched")
    (conf / "unrelated.conf").write_text("server { return 403; }\n")
    for name in ("console", "links"):
        template = output("git", "show", f"{tag}:mail-stack/nginx/{name}.conf.example").decode()
        (conf / (name + ".conf")).write_text(template.replace("__ADMIN_PATH__", PREFIX)
            .replace("backend_icloud_api", "go_site_api").replace("certs/", "private-certs/"))

    def snapshot():
        return {p: p.read_bytes() for p in [*conf.iterdir(), web / "index.html", web / "assets/old.js",
                                          tmp / "html/another-site"]}

    def script(mode, ok=True):
        proc = subprocess.run([sys.executable, ROOT / "scripts/v7-host/nginx.py", mode, "--plan", plan,
                               "--dist", dist, "--conf-dir", conf, "--web-root", web, "--admin-file", tmp / "admin"],
                              capture_output=True)
        assert (proc.returncode == 0) == ok and PREFIX.encode() not in proc.stdout + proc.stderr, proc.stderr

    original = snapshot()
    (conf / "duplicate.conf").write_bytes(original[conf / "links.conf"])
    script("stage", False)
    (conf / "duplicate.conf").unlink()
    script("stage")
    assert snapshot() == original and not (web / ASSET).exists()
    (conf / "links.conf").write_text("# changed")
    script("install", False)
    assert (conf / "console.conf").read_bytes() == original[conf / "console.conf"]
    (conf / "links.conf").write_bytes(original[conf / "links.conf"])
    (web / ASSET).write_bytes(b"collision")
    script("install", False)
    (web / ASSET).unlink()
    script("install")
    for p, data in snapshot().items():
        if p.name in ("links.conf", "console.conf"):
            assert b"backend_mail_viewer" not in data and b":20019" not in data and b"http://go_site_api;" in data
            assert b"private-certs/" in data and b"waf/" in data and b"quic;" in data
            assert data.count(b"proxy_buffering    off;") == (3 if p.name == "console.conf" else 2)
        elif p.name != "index.html":
            assert data == original[p]
    if tls:
        check_tls(tmp)
    with fixture(tmp, docker) as get:
        status, headers, body = get("console", ADMIN + "/")
        assert status == 200 and body == ENTRY and headers["Cache-Control"] == "no-store"
        status, headers, body = get("console", ADMIN + "/" + ASSET)
        assert status == 200 and body == b"js" and "immutable" in headers["Cache-Control"]
        assert headers["Content-Type"] == "application/javascript"
        status, headers, _ = get("console", ADMIN + "/assets/missing.js")
        assert status == 404 and headers["Cache-Control"] == "no-store"
        for path in (ADMIN + "/", ADMIN + "/api/v1/mail-box/inbox", "/api/v1/viewer", "/other"):
            assert get("links", path)[0] == 404
        for path in ("/", "/html/12345678", "/json/12345678", "/html/12345678/events",
                     "/api/v1/view/events", "/api/v1/view", "/viewer-assets/reader.js"):
            assert get("links", path)[2] == ("go:" + path + "||").encode()
        assert get("console", "/html/12345678/events")[2] == b"go:/html/12345678/events||"
        for suffix in ("mail-box/inbox", "mail-box/events", "accounts/1", "aliases"):
            path = ADMIN + "/api/v1/" + suffix
            assert get("console", path)[2] == ("go:" + path + "|sid=test|Bearer test").encode()
    script("rollback")
    assert snapshot() == original
    if tls:
        check_tls(tmp)
    print(f"{tag}: verified two sites, real Nginx with loopback backend, client assets, isolation and rollback")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--docker", action="store_true")
    parser.add_argument("--tls", action="store_true", help="also test full templates with local Nginx >=1.29.3 and OpenSSL")
    args = parser.parse_args()
    for revision in ("archive/pre-ui", "v6.6.0"):
        with tempfile.TemporaryDirectory() as d:
            exercise(Path(d).resolve(), revision, args.docker, args.tls)

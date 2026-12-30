"""Optional loopback integration check after npm run build.

    NGINX_BIN=/path/to/nginx python3 tests/console-nginx.py [dist]

Uses only the static locations in the repository template, with a temporary
prefix and web root. No installed configuration, TLS, API or live host is used.
"""
import argparse
from contextlib import contextmanager
from email.utils import formatdate
from http.client import HTTPConnection
import os
from pathlib import Path
import re
import shutil
import socket
import subprocess
import tempfile
import time
from urllib.parse import urlsplit

REPO = Path(__file__).resolve().parents[1]
ADMIN = "/0123456789abcdef0123456789abcdef/admin"
HOST = "127.0.0.1"


@contextmanager
def server(binary, work):
    template = (REPO / "mail-stack/nginx/console.conf.example").read_text(encoding="utf-8")
    start = template.index("    location ^~ /__ADMIN_PATH__/admin/assets/")
    static = template[start:template.index("    location / {", start)]
    static = static.replace("/__ADMIN_PATH__/admin", ADMIN).replace("/var/www/html/yuond-mail-web", "web")
    with socket.socket() as sock:
        sock.bind((HOST, 0))
        port = sock.getsockname()[1]
    # Deliberately omit the system mime.types to catch missing local MIME mappings.
    config = f"""
        daemon off;
        master_process off;
        error_log stderr crit;
        pid test.pid;
        events {{}}
        http {{
            access_log off;
            default_type application/octet-stream;
            # Simulate a host caching both file handles and failed lookups.
            open_file_cache max=512 inactive=1m;
            open_file_cache_errors on;
            open_file_cache_valid 1m;
            client_body_temp_path client_temp;
            proxy_temp_path proxy_temp;
            fastcgi_temp_path fastcgi_temp;
            uwsgi_temp_path uwsgi_temp;
            scgi_temp_path scgi_temp;
            server {{
                listen {HOST}:{port};
                # A site-wide SPA fallback must never turn a missing chunk
                # into a successful response containing the index.
                error_page 404 =200 /fallback.html;
                location = /fallback.html {{ default_type text/html; return 200 "<html>fallback</html>"; }}
                {static}
                location / {{ return 404; }}
            }}
        }}
    """
    with local_server(binary, work, port, config):
        yield port


@contextmanager
def inbox_proxy(binary, python_port, go_port, *, pilot=None):
    """Both real upstreams, only their test-only admin prefixes differ."""
    templates = REPO / "tests/.v76-reference/mail-stack/nginx"
    template = (templates / "console.conf.example").read_text(encoding="utf-8")
    start = template.index("    location ^~ /__ADMIN_PATH__/admin/api/v1/mail-box/ {")
    viewer = template[start:template.index("\n    }", start) + 6].replace("__ADMIN_PATH__", "console-test")
    history = (templates / "inbox-go.location.example").read_text(encoding="utf-8")
    history = history.replace("/__ADMIN_PATH__/admin", "/admin")
    if pilot is not None:
        # Same public path on the two independent V7.2 listeners.
        history = ""
        viewer_template = (templates / "viewer-go.location.example").read_text(encoding="utf-8")
        viewer = (viewer_template.replace("/__ADMIN_PATH__/admin", "/admin") if pilot
                  else viewer.replace("/console-test/admin", "/admin"))
    if pilot == "owner":
        active = (REPO / "mail-stack/nginx/console.conf.example").read_text(encoding="utf-8")
        start = active.index("    location ^~ /__ADMIN_PATH__/admin/api/v1/mail-box/ {")
        viewer = active[start:active.index("\n    }", start) + 6].replace("/__ADMIN_PATH__/admin", "/admin")
    with socket.socket() as sock:
        sock.bind((HOST, 0))
        port = sock.getsockname()[1]
    config = f"""
        daemon off;
        master_process off;
        error_log stderr crit;
        pid test.pid;
        events {{ worker_connections 1024; }}
        http {{
            access_log off;
            client_body_temp_path client_temp;
            proxy_temp_path proxy_temp;
            fastcgi_temp_path fastcgi_temp;
            uwsgi_temp_path uwsgi_temp;
            scgi_temp_path scgi_temp;
            upstream backend_mail_viewer {{ server {HOST}:{int(python_port)}; keepalive 32; }}
            upstream backend_icloud_api {{ server {HOST}:{int(go_port)}; keepalive 64; }}
            server {{
                listen {HOST}:{port};
                {viewer}
                {history}
                location / {{ return 404; }}
            }}
        }}
    """
    with tempfile.TemporaryDirectory(prefix="yuond-pg-edge-") as temp:
        with local_server(binary, Path(temp), port, config):
            yield f"http://{HOST}:{port}"


@contextmanager
def local_server(binary, work, port, config):
    (work / "test.conf").write_text(config, encoding="utf-8")
    command = [binary, "-e", "stderr", "-p", str(work) + "/", "-c", "test.conf"]
    with subprocess.Popen(command) as process:
        try:
            deadline = time.monotonic() + 5
            while process.poll() is None and time.monotonic() < deadline:
                try:
                    with socket.create_connection((HOST, port), timeout=0.2):
                        break
                except OSError:
                    time.sleep(0.025)
            else:
                raise RuntimeError("Test Nginx failed to start")
            yield port
        finally:
            process.terminate()
            try:
                process.wait(timeout=3)
            except subprocess.TimeoutExpired:
                process.kill()


def check(port, web):
    def get(path, expected=200, headers=None):
        conn = HTTPConnection(HOST, port, timeout=4)
        try:
            conn.request("GET", ADMIN + path, headers=headers or {})
            response = conn.getresponse()
            body = response.read()
            assert response.status == expected, f"{path}: HTTP {response.status}, expected {expected}"
            cache = response.getheader("Cache-Control", "").lower()
            return response.headers, cache, body
        finally:
            conn.close()

    def missing(path):
        headers, cache, body = get(path, 404)
        assert "no-store" in cache and "immutable" not in cache, (path, cache)
        assert headers.get_content_type() != "text/html" and b"<html" not in body.lower(), path

    def asset(file, query=""):
        path = "/" + file.relative_to(web).as_posix() + query
        headers, cache, body = get(path)
        mime = headers.get_content_type()
        allowed = ("text/javascript", "application/javascript") if file.suffix == ".js" else ("text/css",)
        assert mime in allowed, (path, mime)
        assert "immutable" in cache and "no-store" not in cache, (path, cache)
        assert body == file.read_bytes(), path

    for query in ("", "?v=2&x=1"):
        headers, _, _ = get(query, 301)
        redirect = urlsplit(headers["Location"])
        assert redirect.path == ADMIN + "/" and redirect.query == query.lstrip("?")
    files = sorted(f for f in (web / "assets").iterdir() if f.suffix in (".js", ".css"))
    for file in files:
        asset(file)
        asset(file, "?retry=1")

    index = web / "index.html"
    html = index.read_bytes()
    entry = re.search(rb'src="\./assets/([^"]+\.js)"', html)
    assert entry and web.joinpath("assets", entry[1].decode()).is_file()
    stamp = int(index.stat().st_mtime)
    # A previously cached entry can carry Nginx's old mtime/size validators.
    validators = {"If-Modified-Since": formatdate(stamp, usegmt=True),
                  "If-None-Match": f'"{stamp:x}-{len(html):x}"'}
    other = b"0" if entry[1][:1] != b"0" else b"1"
    next_name = other + entry[1][1:]
    shutil.copyfile(web / "assets" / entry[1].decode(), web / "assets" / next_name.decode())
    for version in (html, html.replace(entry[1], next_name)):
        staged = web / "index.next"
        staged.write_bytes(version)
        os.utime(staged, (stamp, stamp))
        staged.replace(index)
        for path in ("/", "/index.html"):
            for request in ({}, validators, {"If-Modified-Since": validators["If-Modified-Since"]}):
                headers, cache, body = get(path, headers=request)
                assert headers.get_content_type() == "text/html" and body == version, path
                assert "no-store" in cache, (path, cache)

    for suffix in (".js", ".css"):
        file = next(f for f in files if f.suffix == suffix and b"./assets/" + f.name.encode() not in html)
        pending = file.with_name("pending-" + file.name)
        missing("/assets/" + pending.name)
        shutil.copyfile(file, pending)
        asset(pending)
    index.unlink()
    missing("/")
    missing("/index.html")
    print(f"PASS Nginx: {len(files)} JS/CSS, redirect, HTML revalidation, uncached 404s and recovery")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("dist", type=Path, default=REPO / "dist", nargs="?")
    args = parser.parse_args()
    binary = os.environ.get("NGINX_BIN") or shutil.which("nginx")
    if not binary:
        raise SystemExit("Set NGINX_BIN or install nginx to run this optional check.")
    with tempfile.TemporaryDirectory(prefix="yuond-static-") as temp:
        work = Path(temp)
        web = work / "web"
        sealed = (args.dist / "console-release.json").is_file()
        if sealed:
            web.mkdir()
            (web / "index.html").write_text("<html>old entry</html>", encoding="utf-8")
        else:
            shutil.copytree(args.dist, web)
        with server(binary, work) as port:
            if sealed:
                subprocess.run([
                    "node", REPO / "scripts/console-release.mjs", "publish", args.dist, web,
                    "--verify-base", f"http://{HOST}:{port}{ADMIN}/",
                ], check=True)
                assert (web / "index.html").read_bytes() == (args.dist / "index.html").read_bytes()
            check(port, web)

"""Isolated real login for the console load tests. Run with Go and httpx.

    python tests/console-auth.py
    python tests/console-auth.py --viewer  # with mail viewer dependencies

The Go dependencies in mail-stack/icloud-api must already be available.
The child exposes only test-loopback auth routes by default, using disposable
SQLite. console-pg.py can provision a new PostgreSQL test database and enable
one inbox route for comparison. No external host or DSN is accepted.
"""
from contextlib import ExitStack, closing, contextmanager
import json
import os
from pathlib import Path
import secrets
from subprocess import PIPE, Popen, TimeoutExpired, run
from tempfile import TemporaryDirectory

import httpx


@contextmanager
def go_login(*, check_viewer=False, pg=None, sessions=1, comparison=None):
    """Yield (session verification URL, Cookie headers) for a disposable user."""
    if not 1 <= sessions <= 8:
        raise ValueError("expected 1–8 local sessions")
    module = Path(__file__).resolve().parents[1] / "mail-stack/icloud-api"
    with TemporaryDirectory(prefix="yuond-console-auth-") as temp, ExitStack() as resources:
        binary = Path(temp) / "auth.test"
        env = {k: v for k, v in os.environ.items() if not k.upper().startswith("PG")}
        env.update(GOPROXY="off", GOTOOLCHAIN="local", GOMAXPROCS="3")
        run(["go", "test", "-mod=readonly", "-c", "-o", str(binary), "./internal/httpserver"],
            cwd=module, env=env, check=True, timeout=300)
        env = dict(YUOND_CONSOLE_AUTH_TEST="1", GIN_MODE="release", TMPDIR=temp, HOME=temp,
                   GOMAXPROCS="3", LANG="C")
        credentials = {"username": "test-" + secrets.token_hex(12), "password": secrets.token_urlsafe(36)}
        bootstrap = credentials.copy()
        if pg is not None:
            port, password = pg
            if (type(port) is not int or not 1024 <= port <= 65535 or
                    not isinstance(password, str) or len(password) < 32):
                raise ValueError("invalid temporary database configuration")
            # Keep the database secret in the private stdin pipe, never login JSON.
            bootstrap.update(PGPort=port, PGPassword=password)
        if comparison is not None:
            if pg is None:
                raise ValueError("the inbox comparison requires a disposable PostgreSQL cluster")
            from app.db import ReadStateStore
            comparison.reads = resources.enter_context(closing(ReadStateStore(str(Path(temp) / "reads.db"))))
            comparison.reads.seed_old_reads([])
            bootstrap["Inbox"] = True
            if getattr(comparison, "owner", False):
                # Python prepares the historical WAL and relinquishes it before
                # Go starts. The reference service gets its own, separate copy.
                comparison.state = Path(temp) / "reads.db"
                if hasattr(comparison, "prepare"):
                    comparison.prepare(comparison.reads)
                comparison.reads.close()
                comparison.reads = resources.enter_context(closing(ReadStateStore(str(Path(temp) / "reference.db"))))
                comparison.reads.seed_old_reads([])
                comparison.archive = Path(temp) / "archive"
                comparison.archive.mkdir()
                bootstrap["Owner"] = True
                comparison.test_key = secrets.token_hex(16)
                bootstrap["OwnerKey"] = comparison.test_key
                if hasattr(comparison, "before_events"):
                    env["ICLOUD_API_EVENTS_ENABLED"] = "true"
                env.update(ICLOUD_API_PUBLIC_DIR=str(module.parents[1] / "dist-reader"),
                           ICLOUD_API_SWAGGER_DIR=str(module.parent / "uapi-mail-viewer/app/static/swagger-ui"),
                           SSE_AUTH_RECHECK_S="0.25", SSE_HEARTBEAT_S="0.1")
            elif getattr(comparison, "viewer_port", None):
                comparison.archive = Path(temp) / "archive"
                comparison.archive.mkdir()
                bootstrap["ViewerPort"] = comparison.viewer_port
        with Popen([str(binary), "-test.run=^TestConsoleAuthLoopback$", "-test.timeout=30m"],
                   cwd=temp, env=env, stdin=PIPE, stdout=PIPE, text=True) as service:
            try:
                service.stdin.write(json.dumps(bootstrap) + "\n")
                service.stdin.flush()
                port = service.stdout.readline().strip()
                if port == "pre-events" and getattr(comparison, "before_events", None):
                    comparison.before_events()
                    service.stdin.write("ready\n")
                    service.stdin.flush()
                    port = service.stdout.readline().strip()
                if not port.isdecimal() or not 1 <= int(port) <= 65535:
                    raise RuntimeError("temporary Go auth server failed to start")
                origin = "http://127.0.0.1:" + port
                auth = origin + "/admin/api/v1/auth/"
                if comparison is not None:
                    def counts():
                        service.stdin.write("counts\n")
                        service.stdin.flush()
                        checks, pages = map(int, service.stdout.readline().split())
                        return checks, pages

                    comparison.counts = counts
                    with _session(origin, credentials, check_viewer) as expired:
                        comparison.revoked = expired
                with ExitStack() as stack:
                    cookies = [stack.enter_context(_session(origin, credentials, check_viewer))
                               for _ in range(sessions)]
                    if len(set(cookies)) != sessions:
                        raise RuntimeError("expected distinct test sessions")
                    yield auth + "session", cookies
            finally:
                service.stdin.close()
                try:
                    service.wait(timeout=10)
                except TimeoutExpired:
                    service.kill()
                    service.wait()
                    raise
            if service.returncode:
                raise RuntimeError("Go auth server failed during the test")
            if getattr(comparison, "after_stop", None):
                comparison.after_stop()


@contextmanager
def _session(origin, credentials, check_viewer):
    auth = origin + "/admin/api/v1/auth/"
    with httpx.Client(trust_env=False, timeout=10) as client:
        if client.get(auth + "session").status_code != 401:
            raise RuntimeError("anonymous session unexpectedly accepted")
        csrf = client.get(auth + "csrf").raise_for_status().json()["data"]["csrf_token"]
        result = client.post(auth + "login", json=credentials,
                             headers={"Origin": origin, "X-CSRF-Token": csrf}).raise_for_status()
        login = result.json()["data"]
        session = client.get(auth + "session").raise_for_status()
        user = session.json()["data"]
        if not login["csrf_token"] or user["csrf_token"] != login["csrf_token"] or (
                user["admin"]["username"] != credentials["username"]):
            raise RuntimeError("test account session mismatch")
        cookie = session.request.headers["cookie"]
        if check_viewer:
            _check_viewer(auth + "session", cookie, expected=200)
        try:
            yield cookie
        finally:
            client.post(auth + "logout", headers={
                "Origin": origin, "X-CSRF-Token": login["csrf_token"],
            }).raise_for_status()
            if client.get(auth + "session", headers={"Cookie": cookie}).status_code != 401:
                raise RuntimeError("signed-out session still accepted")
            if check_viewer:
                _check_viewer(auth + "session", cookie, expected=401)


def _check_viewer(session_url, cookie, expected):
    """Exercise the real viewer dependency without starting its mail watchers."""
    import asyncio
    import sys
    from unittest.mock import patch
    from fastapi import Depends, FastAPI

    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "mail-stack/uapi-mail-viewer"))
    try:
        from app import main
    finally:
        sys.path.pop(0)

    app = FastAPI()

    @app.get("/check", dependencies=[Depends(main.require_admin_write)])
    async def protected():
        return {"ok": True}

    async def verify():
        async with (
            httpx.AsyncClient(trust_env=False, cookies=main._NoOpCookieJar()) as proxy,
            httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1",
                              trust_env=False) as client,
        ):
            app.state.proxy_http_client = proxy
            if (await client.get("/check")).status_code != 401:
                raise RuntimeError("anonymous viewer request accepted")
            status = (await client.get("/check", headers={"Cookie": cookie})).status_code
            if status != expected:
                raise RuntimeError(f"unexpected viewer status {status}, wanted {expected}")

    # Preserve the same viewer auth cache across login and logout. An already
    # cached session must still be rechecked on every protected inbox request.
    with patch.object(main, "UAPI_SESSION_URL", session_url):
        asyncio.run(verify())


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--viewer", action="store_true", help="also exercise FastAPI require_admin_write")
    args = parser.parse_args()
    with go_login(check_viewer=args.viewer):
        pass
    print("PASS Go auth: anonymous 401, CSRF, login, session, logout, revoked 401")
    if args.viewer:
        print("PASS FastAPI require_admin_write: no cookie 401, active session 200, revoked session 401")

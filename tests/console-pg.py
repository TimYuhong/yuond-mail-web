"""Isolated PostgreSQL inbox benchmark. No existing database or server accepted.

Requires Python 3.12, mail-viewer requirements, initdb and pg_ctl on PATH (tested
with PostgreSQL 17 + citext), and the console-auth.py prerequisites. Run as non-root.
Pass --driver node to move the load generator off the FastAPI event loop (Node 20+).
--runtime standard uses the Linux image's uvloop, httptools, forwarded headers
and database pool sizes. It still binds only to loopback, without nginx/TLS.
--diagnostics correlates Node waves with event-loop stalls, GC and page reads.
"""
import argparse
import asyncio
from collections import defaultdict
from contextlib import AsyncExitStack, closing, contextmanager
import gc
import hashlib
import json
import math
import os
from pathlib import Path
import runpy
import secrets
import socket
import subprocess
import tempfile
from time import perf_counter, process_time_ns, time_ns
from types import SimpleNamespace
from unittest.mock import patch
from urllib.parse import urlencode, urlsplit

import httpx
import psycopg

# The synthetic service has a fixed path, regardless of deployment configuration.
os.environ["ADMIN_PREFIX"] = "/console-test/admin"
TESTS = Path(__file__).resolve().parent
shared = runpy.run_path(str(TESTS / "console-load.py"))
inbox, main, route = (shared[key] for key in ("inbox", "main", "ROUTE"))
from app.db import ReadStateStore, create_pg_pool  # noqa: E402
from app import recent_arrivals  # noqa: E402


@contextmanager
def database():
    # Never use a caller's database name, login, socket, credentials or DSN.
    env = {k: v for k, v in os.environ.items() if not k.startswith("PG")}
    with tempfile.TemporaryDirectory(prefix="console-pg-") as tmp:
        directory = Path(tmp)
        secret = secrets.token_urlsafe(32)
        password = directory / "pw"
        password.write_text(secret + "\n")
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]

        def pg(*args):
            subprocess.run(args, check=True, cwd=directory, env=env, stdout=subprocess.DEVNULL)

        pg("initdb", "-D", "data", "-U", "synthetic", "-E", "UTF8", "--no-locale",
           "-A", "scram-sha-256", "--pwfile=pw")
        password.unlink()
        (directory / "data/postgresql.auto.conf").write_text(
            f"listen_addresses = '127.0.0.1'\nport = {port}\nunix_socket_directories = ''\n"
            "shared_buffers = '64MB'\nmax_connections = 32\n")
        (directory / "data/pg_hba.conf").write_text("host all all 127.0.0.1/32 scram-sha-256\n")
        pg("pg_ctl", "-D", "data", "-l", "server.log", "-w", "start")
        try:
            dsn = psycopg.conninfo.make_conninfo(
                host="127.0.0.1", hostaddr="127.0.0.1", port=port, user="synthetic", dbname="postgres",
                password=secret, connect_timeout=3, sslmode="disable", gssencmode="disable",
            )
            with psycopg.connect(dsn, autocommit=True) as conn:
                conn.execute("CREATE DATABASE yuond_console_test")
            yield psycopg.conninfo.make_conninfo(dsn, dbname="yuond_console_test"), (port, secret)
        finally:
            pg("pg_ctl", "-D", "data", "-m", "fast", "-w", "stop")


def seed(dsn, reads, sessions):
    # Go has already migrated the same fresh database and logged in.
    with psycopg.connect(dsn, autocommit=True) as conn:
        assert conn.execute("SELECT count(*) FROM admin_sessions").fetchone()[0] == sessions
        assert conn.execute("SELECT count(*) FROM accounts").fetchone()[0] == 0
        conn.execute("""
            INSERT INTO accounts (id, name, email, imap_host, imap_port, imap_username,
                                  password_ciphertext, created_at, updated_at)
                SELECT i, 'Synthetic '||i, 'test'||i||'@example.invalid', 'mail.invalid',
                       993, 'disabled', 'unused', 1, 1 FROM generate_series(1, 6) i;
            INSERT INTO aliases (id, account_id, address, api_key_hash, api_key_prefix,
                                 mailbox_uid_next, created_at, updated_at)
                SELECT i, 1+(i-1)%6, 'box'||i||'@example.test', int8send(i::bigint),
                       'unused', 251, 1, 1 FROM generate_series(1, 240) i;
            INSERT INTO archived_messages (id, account_id, uid_validity, upstream_uid,
                                           created_at, internal_date, subject, from_json, synced_at)
                SELECT i, 1+(i-1)%6, 1, i,
                       1800000000000000000 + i/3, 1800000000000000000 + i,
                       '通知 '||i, '[{"name":"Studio","email":"team@example.test"}]',
                       1800000000000000000 + i/3 FROM generate_series(1, 60000) i;
            INSERT INTO alias_messages (alias_id, message_id, mailbox_uid, created_at)
                SELECT 1+(id-1)%240, id, 1+(id-1)/240, created_at FROM archived_messages;
        """)
        ddl = TESTS.parent / "mail-stack/uapi-mail-viewer/migrations/002_inbox_indexes.sql"
        # Concurrent index statements need separate autocommit transactions.
        for statement in ddl.read_text().split(";"):
            if statement.strip():
                conn.execute(statement)
        conn.execute("ANALYZE")
        print(json.dumps({"server": conn.info.server_version, "deliveries": 60000}), flush=True)
    for aid in range(5, 241, 5):
        reads.add_vault_alias(aid, f"box{aid}@example.test", 1 + (aid - 1) % 6, "private")
    # Only 152 widely separated messages are marked read across all six accounts.
    pairs = defaultdict(list)
    for mid in range(17, 60001, 397):
        pairs[1 + (mid - 1) % 240].append(mid)
    for aid, mids in pairs.items():
        reads.mark_read(aid, mids)


def metrics(values):
    values = sorted(values)
    return {f"p{p}_ms": round(values[math.ceil(len(values) * p / 100) - 1], 2)
            for p in (50, 95, 99)}


async def diagnostics(pool, reads):
    request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(pg_pool=pool, reads=reads)))
    for case in ({}, {"state": "read"}, {"state": "read", "scope": "vault"},
                 {"scope": "vault"}, {"state": "read", "account_id": 3}):
        times = []
        for _ in range(12):
            start = perf_counter()
            result = await inbox.page(request, **case)
            times.append((perf_counter() - start) * 1000)
        print(json.dumps({"case": case, "returned": len(result["items"]), **metrics(times)}), flush=True)


async def check_vault_head(pool):
    # Independent SQL oracle after timing. Cover a full recent window, too
    # few recipients, a lone older alias, and an empty result. The baseline
    # can run this same harness without implementing the new fast path.
    if not hasattr(inbox, "_vault_head"):
        return
    dense = tuple(range(5, 241, 5))
    async with pool.connection() as conn:
        async with conn.cursor() as cur:
            for ids, size in ((dense, 31), (dense, 101), ((5,), 31), ((9999,), 31)):
                await cur.execute(*inbox._vault_head(ids, size))
                actual = await cur.fetchall()
                await cur.execute(inbox._SELECT + " AND am.alias_id = ANY(%s)" + inbox._ORDER,
                                  (list(ids), size))
                assert actual == await cur.fetchall(), (len(ids), size)
    print(json.dumps({"vault_sql_checks": 4}), flush=True)


@contextmanager
def wave_diagnostics(enabled):
    """Correlate stalls to the independent driver's wave start times."""
    if not enabled:
        yield None
        return

    # Date.now and time_ns use the same host clock. Only attribute the
    # start times of operations and the end of each CPU sample. Overlapping
    # timings are not additive.
    def clock():
        return time_ns() // 1_000_000

    pauses, collections, pages, sessions, ticks = [], [], [], [], []
    loop = asyncio.get_running_loop()
    last = clock()
    cpu = process_time_ns()
    timer = None

    def sample():
        nonlocal timer, last, cpu
        current, used = clock(), process_time_ns()
        busy = (used - cpu) / 1_000_000
        if current - last > 25:
            pauses.append((last, current - last, round(busy, 1)))
        ticks.append((current, busy))
        last, cpu = current, used
        timer = loop.call_later(.008, sample)

    collected = 0

    def observe_gc(phase, _info):
        nonlocal collected
        if phase == "start":
            collected = clock()
        elif collected and (elapsed := clock() - collected) > 5:
            collections.append((collected, elapsed))

    def timed(fn, events):
        async def call(*args, **kwargs):
            begin = clock()
            result = await fn(*args, **kwargs)
            events.append((begin, clock() - begin))
            return result
        return call

    def report(data):
        for i, times in enumerate(data["reports"], 1):
            start, end = data["markers"][i:i+2]

            def values(events):
                return [dt for ts, dt in events if start <= ts < end]

            print(json.dumps({
                "wave": i, **metrics(times),
                "page_reads": len(values(pages)), "api_cpu_ms": round(sum(values(ticks)), 1),
                "max_page_ms": max(values(pages), default=0),
                "max_session_ms": max(values(sessions), default=0),
                "max_driver_gap_gt25_ms": max(values(data["gaps"]), default=0),
                "api_gaps_gt25_wall_cpu_ms": [pair[1:] for pair in pauses if start <= pair[0] < end],
                "gc_gt5_ms": values(collections),
            }))

    with (patch.object(inbox, "_page", timed(inbox._page, pages)),
          patch.object(main, "_verify_admin_session", timed(main._verify_admin_session, sessions))):
        sample()
        gc.callbacks.append(observe_gc)
        try:
            yield report
        finally:
            timer.cancel()
            gc.callbacks.remove(observe_gc)


async def node_waves(base, cookies, cases, expected, bursts, headers, client_cpu, trace):
    # Only loopback addresses generated by the current fixture are accepted.
    # The private pipe carries ephemeral test cookies. Never log them or put
    # them in process arguments. No response bodies are sent to the driver.
    payload = {
        "url": base, "cookies": cookies, "bursts": bursts, "headers": headers, "trace": trace,
        "paths": [route + "?" + urlencode(case) for case in cases],
        "expected": [hashlib.sha256(body).hexdigest() for body in expected],
    }
    prefix = ("taskset", "-c", str(client_cpu)) if client_cpu is not None else ()
    process = await asyncio.create_subprocess_exec(
        *prefix, "node", str(TESTS / "console-pg-client.mjs"), stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE, env={key: os.environ[key] for key in ("PATH", "HOME") if key in os.environ},
    )
    try:
        stdout, _ = await asyncio.wait_for(
            process.communicate(json.dumps(payload).encode()), timeout=15 * (bursts + 1),
        )
        if process.returncode != 0:
            raise RuntimeError("independent inbox driver failed")
        return json.loads(stdout)
    finally:
        if process.returncode is None:
            process.kill()
            await process.wait()


async def http_bursts(pool, reads, session_url, cookies, args, standard):
    bursts, driver = args.bursts, args.driver
    origin = urlsplit(session_url)
    if origin.scheme != "http" or origin.hostname != "127.0.0.1" or not origin.port:
        raise RuntimeError("expected a temporary local Go session server")
    width = 128
    checks = 0
    session_times = []
    original = main._verify_admin_session

    async def verify(client, header):
        nonlocal checks
        checks += 1
        start = perf_counter()
        result = await original(client, header)
        session_times.append(1000 * (perf_counter() - start))
        return result

    async with AsyncExitStack() as stack:
        proxy = await stack.enter_async_context(httpx.AsyncClient(
            timeout=main.PROXY_TIMEOUT,
            limits=httpx.Limits(max_connections=60, max_keepalive_connections=24),
            cookies=main._NoOpCookieJar(), trust_env=False,
        ))
        for name, value in (("pg_pool", pool), ("reads", reads), ("proxy_http_client", proxy)):
            stack.enter_context(patch.object(main.app.state, name, value, create=True))
        stack.enter_context(patch.object(main, "UAPI_SESSION_URL", session_url))
        stack.enter_context(patch.object(main, "_verify_admin_session", verify))
        options = await stack.enter_async_context(shared["endpoint"](True, standard=standard))
        headers = {"X-Forwarded-For": "127.0.0.1", "X-Real-IP": "127.0.0.1",
                   "X-Forwarded-Proto": "https"} if standard else {}
        workers = [await stack.enter_async_context(httpx.AsyncClient(
            **options, headers={**headers, "cookie": cookies[i % len(cookies)]}, trust_env=False, timeout=15,
        )) for i in range(width)]
        client = workers[0]
        denied = await client.get(route, headers={"cookie": "invalid=test"})
        assert denied.status_code == 401
        warmup = await asyncio.gather(*(worker.get(route) for worker in workers))
        assert all(r.status_code == 200 for r in warmup)
        cursor = warmup[0].json()["next_cursor"]
        # Equal share of first page, pagination, scope, read status and account.
        cases = [{}, {"cursor": cursor}, {"scope": "external"}, {"scope": "vault"},
                 {"state": "unread"}, {"state": "read"}, {"account_id": 3, "state": "read"},
                 {"scope": "vault", "state": "read"}]
        expected = []
        for case in cases:
            res = await client.get(route, params=case)
            assert res.status_code == 200 and res.json()["items"]
            expected.append(res.content)

        async def one(i, start, batch):
            index = (i + batch) % len(cases)
            reply = await workers[i].get(route, params=cases[index])
            latency = 1000 * (perf_counter() - start)
            assert reply.status_code == 200 and reply.headers["cache-control"] == "no-store"
            assert reply.content == expected[index]
            return latency

        checks = 0
        session_times.clear()
        times = []
        waves = []
        if driver == "node":
            with wave_diagnostics(args.diagnostics) as report:
                data = await node_waves(options["base_url"], cookies, cases, expected,
                                        bursts, headers, args.client_cpu, args.diagnostics)
            if report:
                report(data)
            samples = data["reports"]
            assert len(samples) == bursts and all(len(wave) == width for wave in samples)
            # The independent sockets have an extra warm-up wave. Exclude
            # these requests from both client and authentication statistics.
            assert len(session_times) == checks
            del session_times[:width]
            checks -= width
            times = [value for wave in samples for value in wave]
            waves = [metrics(wave)["p99_ms"] for wave in samples]
            elapsed = sum(max(wave) for wave in samples) / 1000
            assert not recent_arrivals._inflight.get(asyncio.get_running_loop())
        else:
            started = perf_counter()
            for batch in range(bursts):
                barrier = perf_counter()
                times.extend(await asyncio.gather(*(one(i, barrier, batch) for i in range(width))))
                waves.append(metrics(times[-width:])["p99_ms"])
                await asyncio.sleep(0)
                assert not recent_arrivals._inflight.get(asyncio.get_running_loop())
            elapsed = perf_counter() - started
        assert checks == len(times) == width * bursts
        print(json.dumps({
            "driver": driver, "runtime": "standard" if standard else "h11",
            "go_request_only": metrics(session_times), "go_session_checks": checks,
            "responses": len(times), "concurrency": width, "sessions": len(cookies), "wave_p99_ms": waves,
            "expected_sha256": hashlib.sha256(b"".join(expected)).hexdigest(),
            "rps": round(len(times) / elapsed, 1), **metrics(times),
        }), flush=True)


async def bench(dsn, reads, auth, args):
    standard = args.runtime == "standard"
    low, high = (2, 16) if standard else (4, 4)
    pool = create_pg_pool(dsn, min_size=low, max_size=high)
    await pool.open(wait=True)
    try:
        await diagnostics(pool, reads)
        if args.bursts:
            await http_bursts(pool, reads, *auth, args, standard)
        await check_vault_head(pool)
    finally:
        await pool.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--runtime", choices=("h11", "standard"), default="h11")
    parser.add_argument("--diagnostics", action="store_true")
    parser.add_argument("--client-cpu", type=int, help="pin the node driver using Linux taskset")
    parser.add_argument("--driver", choices=("httpx", "node"), default="httpx")
    parser.add_argument("--sessions", type=int, default=4, choices=range(1, 9))
    parser.add_argument("--bursts", type=int, default=8, help="waves of 128 requests, 0 for SQL only")
    args = parser.parse_args()
    if args.diagnostics and args.driver != "node":
        parser.error("--diagnostics requires --driver node")
    if args.client_cpu is not None and (args.client_cpu < 0 or args.driver != "node"):
        parser.error("--client-cpu requires a non-negative CPU index and --driver node")
    # PGHOSTADDR and PGSERVICE must not override the generated DSN.
    for key in list(os.environ):
        if key.startswith("PG"):
            del os.environ[key]
    if args.bursts < 0 or not __debug__:
        parser.error("use non-negative bursts and enable assertions")
    go_login = runpy.run_path(str(TESTS / "console-auth.py"))["go_login"]
    with database() as (dsn, pg), closing(ReadStateStore(":memory:")) as reads:
        with go_login(pg=pg, check_viewer=True, sessions=args.sessions) as credentials:
            seed(dsn, reads, args.sessions)
            run = asyncio.run
            if args.runtime == "standard":
                import uvloop
                run = uvloop.run
            run(bench(dsn, reads, credentials, args))

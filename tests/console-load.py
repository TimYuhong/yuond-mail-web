"""Repeatable inbox burst test. No external endpoint, mail, or on-disk database.

Run with the mail viewer requirements: python tests/console-load.py
Use the same script on both revisions. ASGITransport exercises the real FastAPI
route without running app lifespan or opening sockets. Add --loopback to run
the same route over HTTP/1.1 on a temporary 127.0.0.1 port instead.
"""
import argparse
import asyncio
from contextlib import AsyncExitStack, asynccontextmanager
import json
import math
from pathlib import Path
import socket
from statistics import median
import sys
from time import perf_counter, process_time
from unittest.mock import patch

import httpx
from fastapi.responses import JSONResponse

ROOT = Path(__file__).resolve().parents[1] / "mail-stack/uapi-mail-viewer"
sys.path[:0] = [str(ROOT), str(ROOT / "tests")]
from test_recent_arrivals import Archive, NOW  # noqa: E402
from app import inbox, main  # noqa: E402
from app.db import ReadStateStore  # noqa: E402

CONCURRENCY = 128
BURSTS = 8
ROUTE = main.API_PREFIX + "/inbox"


def fixture():
    archive = Archive()
    reads = ReadStateStore(":memory:")
    for mid in range(1, 12001):
        archive.add(mid, archived=NOW + mid, aid=2 if mid % 5 == 0 else 1)
    archive.db.executescript("""
        CREATE INDEX archive_idx ON archived_messages(created_at DESC, id DESC);
        CREATE INDEX recipient_idx ON alias_messages(message_id, alias_id DESC);
        UPDATE archived_messages SET from_json='[{"name":"通知", "email":"team@example.test"}]';
    """)
    reads.add_vault_alias(2, "personal", 11, "private")
    reads.mark_read(1, [n for n in range(2, 12001, 2) if n % 5])
    return archive, reads


class Counters:
    active = peak = queries = renders = checks = 0


async def measure(client, archive, cases, workers):
    # Verify every response byte against the same request without contention.
    expected = []
    for params in cases:
        res = await client.get(ROUTE, params=params)
        assert res.status_code == 200 and res.json()["items"]
        expected.append(res.content)

    counts = Counters()
    render = JSONResponse.render
    page = inbox._page

    def counted_render(self, value):
        counts.renders += 1
        return render(self, value)

    async def counted_page(*args):
        counts.queries += 1
        counts.active += 1
        counts.peak = max(counts.active, counts.peak)
        try:
            return await page(*args)
        finally:
            counts.active -= 1

    async def verify(_client, cookie):
        counts.checks += 1
        return cookie == "sid=synthetic"

    async def one(i, start):
        index = i % len(cases)
        response = await workers[i].get(ROUTE, params=cases[index])
        elapsed = (perf_counter() - start) * 1000
        assert response.status_code == 200 and response.content == expected[index]
        assert response.headers["cache-control"] == "no-store"
        return elapsed

    timings = []
    archive.calls.clear()
    with (patch.object(JSONResponse, "render", counted_render),
          patch.object(inbox, "_page", counted_page),
          patch.object(main, "_verify_admin_session", verify)):
        cpu_start = process_time()
        start = perf_counter()
        for _ in range(BURSTS):
            barrier = perf_counter()
            timings.extend(await asyncio.gather(*(one(i, barrier) for i in range(CONCURRENCY))))
        duration = perf_counter() - start
        cpu = process_time() - cpu_start
    timings.sort()
    assert len(timings) == counts.checks == CONCURRENCY * BURSTS
    assert counts.peak <= 4 and counts.active == 0
    return {
        "responses": len(timings), "auth_checks": counts.checks, "page_runs": counts.queries,
        "peak_page_runs": counts.peak, "sql": len(archive.calls), "json_encodes": counts.renders,
        "sql_limit_sum": sum(params[-1] for _, params in archive.calls),
        "p50_ms": round(median(timings), 2),
        "p95_ms": round(timings[math.ceil(len(timings) * .95) - 1], 2),
        "p99_ms": round(timings[math.ceil(len(timings) * .99) - 1], 2),
        "req_s": round(len(timings) / duration, 1),
        "cpu_ms": round(cpu * 1000, 1),
    }


@asynccontextmanager
async def endpoint(loopback):
    if not loopback:
        yield {"transport": httpx.ASGITransport(app=main.app), "base_url": "https://inbox.test"}
        return

    import uvicorn

    async def only_inbox(scope, receive, send):
        if scope["type"] == "http" and scope["path"] == ROUTE and scope["method"] == "GET":
            await main.app(scope, receive, send)
        else:
            await JSONResponse({}, status_code=404)(scope, receive, send)

    if not ROUTE.startswith("/") or ROUTE.startswith("//") or "://" in ROUTE:
        raise ValueError("expected a local API path")
    server = uvicorn.Server(uvicorn.Config(
        only_inbox, lifespan="off", http="h11", ws="none", proxy_headers=False,
        access_log=False, log_level="warning",
    ))
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
        task = asyncio.create_task(server.serve(sockets=[listener]))
        try:
            async with asyncio.timeout(5):
                while not server.started:
                    if task.done():
                        raise RuntimeError("loopback server did not start") from task.exception()
                    await asyncio.sleep(.01)
            yield {"base_url": f"http://127.0.0.1:{port}"}
        finally:
            server.should_exit = True
            await asyncio.wait_for(task, 10)


async def run(loopback):
    archive, reads = fixture()

    async def verify(_client, cookie):
        return cookie == "sid=synthetic"

    try:
        with (patch.object(main.app.state, "pg_pool", archive, create=True),
              patch.object(main.app.state, "reads", reads, create=True),
              patch.object(main, "_verify_admin_session", verify)):
            async with endpoint(loopback) as options, AsyncExitStack() as stack:
                # Use a warm connection per HTTP client. A shared HTTPX pool
                # otherwise serializes bursts while searching idle sockets.
                clients = [await stack.enter_async_context(httpx.AsyncClient(
                    **options, cookies={"sid": "synthetic"}, trust_env=False,
                )) for _ in range(CONCURRENCY if loopback else 1)]
                client = clients[0]
                workers = clients if loopback else [client] * CONCURRENCY
                if loopback:
                    warmup = await asyncio.gather(*(c.get(ROUTE) for c in clients))
                    assert all(response.status_code == 200 for response in warmup)
                first = await client.get(ROUTE)
                cursor = first.json()["next_cursor"]
                cases = [{}, {"cursor": cursor}, {"scope": "external"}, {"scope": "vault"},
                         {"state": "read"}, {"state": "unread"}, {"account_id": 11},
                         {"account_id": 11, "scope": "external", "state": "unread"}]
                for name, queries in [("mixed30", cases), ("same30", [{}]), ("same100", [{"limit": 100}])]:
                    print(json.dumps({name: await measure(client, archive, queries, workers)}), flush=True)
    finally:
        archive.db.close()
        reads.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--loopback", action="store_true")
    asyncio.run(run(parser.parse_args().loopback))

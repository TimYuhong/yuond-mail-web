"""Offline FastAPI adapter for console-v7-contract.mjs. No lifespan or external clients."""
import asyncio
from contextlib import closing
import json
from pathlib import Path
import sqlite3
import sys
from tempfile import TemporaryDirectory

import httpx

VIEWER = Path(__file__).resolve().parents[1] / "tests/.v76-reference/mail-stack/uapi-mail-viewer"
sys.path[:0] = [str(VIEWER), str(VIEWER / "tests")]
from app.main import API_PREFIX, app  # noqa: E402
from app.db import ReadStateStore  # noqa: E402
from test_recent_arrivals import Archive, NOW  # noqa: E402


def snapshot(work):
    """Keep the original writer open so the test covers committed WAL data."""
    path, backup = work / "reads.db", work / "copy.db"
    with closing(ReadStateStore(str(path))) as store:
        store.seed_old_reads([(1, 7)])
        store.add_vault_alias(2, "personal", 11, "私用")
        code = store.get_or_create_short_code(1, b"synthetic")
        relay = store.save_staged_maddy_relay(11, "test@example.test", "imap.test", 993, "v1.fixture")
        with closing(sqlite3.connect(path)) as src, closing(sqlite3.connect(backup)) as dst:
            src.backup(dst)
            assert dst.execute("PRAGMA integrity_check").fetchone() == ("ok",)
        store.mark_read(2, [7])
    with closing(ReadStateStore(str(backup))) as restored:
        assert restored.is_seeded() and restored.get_read_set() == {(1, 7)}
        assert restored.get_vault_alias(2)["note"] == "私用"
        assert restored.get_short_link(code)["alias_id"] == 1
        assert restored.get_staged_maddy_relay(11) == relay
    return str(backup)


async def run(samples):
    routes = [
        [method, route.path, [dep.call.__name__ for dep in route.dependant.dependencies]]
        for route in app.routes for method in route.methods
    ]
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://offline.test", trust_env=False) as client:
        anonymous = []
        for method, path in samples["paths"]:
            response = await client.request(method, path)
            anonymous.append(response.status_code)
        assert (await client.get("/api/v1/view?token=invalid")).status_code == 401

        # Exercise the unmodified route with the original in-memory archive
        # fixture and a restored SQLite database. Real login runs separately.
        archive = Archive()
        archive.add(7)
        archive.db.execute("INSERT INTO alias_messages VALUES (2, 7, '', ?)", (NOW,))
        archive.add(6, archived=NOW - 1)
        archive.db.execute("UPDATE archived_messages SET subject='中文 100%_!' WHERE id=7")
        pages = []
        mock = httpx.MockTransport(lambda request: httpx.Response(200))
        async with httpx.AsyncClient(transport=mock, trust_env=False) as session:
            with TemporaryDirectory() as temp, closing(archive.db), closing(ReadStateStore(snapshot(Path(temp)))) as reads:
                app.state.pg_pool = archive
                app.state.reads = reads
                app.state.proxy_http_client = session
                for query in samples["queries"]:
                    response = await client.get(API_PREFIX + "/inbox?" + query, headers={"Cookie": "test=offline"})
                    assert response.status_code == 200, response.text
                    assert response.headers["Cache-Control"] == "no-store"
                    pages.append(response.json())
                assert reads.get_read_set() == {(1, 7)}
    return dict(routes=routes, anonymous=anonymous, pages=pages)


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("This fixture requires Python assertions")
    print(json.dumps(asyncio.run(run(json.load(sys.stdin)))))

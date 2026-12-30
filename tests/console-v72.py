"""Go/Python differential tests on two loopback listeners and a disposable PostgreSQL.

Uses the V7.1 credentials pipe, migration, SQLite WAL and independent Node driver.
Only generated messages and temporary ports. Never start external IMAP or SSE workers.
"""

import argparse
from contextlib import AsyncExitStack
from email.message import EmailMessage
from email.policy import SMTP
import json
import os
from pathlib import Path
import runpy
import sqlite3
from contextlib import closing
import time
from types import SimpleNamespace
from unittest.mock import patch
from urllib.parse import urlsplit

import httpx
import psycopg

TESTS = Path(__file__).resolve().parent
lab = runpy.run_path(str(TESTS / "console-pg.py"), init_globals={"VIEWER_BENCH": True})
login = runpy.run_path(str(TESTS / "console-auth.py"))["go_login"]
main = lab["main"]
prefix = main.API_PREFIX
assert prefix == "/admin/api/v1/mail-box"
address = "box239@example.test"
other = "box233@example.test"
detail = "/messages/59999?address=" + address
html = "/messages/59999/html?address=" + address
paths = {
    "list": "/messages?limit=20&address=" + address,
    "preview": detail + "&preview=1",
    "text": "/messages/59998?address=box238@example.test&preview=yes",
    "detail": detail,
    "html": html,
    "unread": "/unread?",
    "trend": "/arrival-trend?",
    "recent": "/recent-arrivals?",
}
volatile = {"trend": "as_of", "recent": "server_ms"}


def fixtures(dsn, root, size, multipart_count):
    msg = EmailMessage(policy=SMTP)
    msg.set_content("登录验证码 582174，五分钟内有效。")
    msg.add_alternative(
        '<html><body><p style="color:blue" onclick="void 0">登录验证码 <b>582174</b></p>'
        '<script>notVisible()</script><a href="https://example.invalid/">确认</a></body></html>',
        subtype="html",
    )
    msg.add_attachment(b"sample", maintype="application", subtype="octet-stream", filename="附件.bin")
    (root / "alt.eml").write_bytes(msg.as_bytes())
    plain = EmailMessage(policy=SMTP)
    plain.set_content("仅纯文本 <test> & 登录验证码 235716", charset="utf-8", cte="base64")
    (root / "plain.eml").write_bytes(plain.as_bytes())
    cn = EmailMessage(policy=SMTP)
    cn.set_content("您的驗證碼為 436218", charset="gb18030", cte="base64")
    (root / "cn.eml").write_bytes(cn.as_bytes())
    (root / "basic.eml").write_bytes(b"Content-Type: text/plain; charset=utf-8\r\n\r\nHello team.")
    now = time.time_ns()
    with psycopg.connect(dsn, autocommit=True) as db:
        if size > 60000:
            # Additional archives predate all 60k primary test fixtures.
            db.execute(
                """INSERT INTO archived_messages
                (id,account_id,uid_validity,upstream_uid,created_at,internal_date,subject,from_json,synced_at)
                SELECT i,1+mod(i-1,6),1,i,1,1,'通知','[]',1 FROM generate_series(60001,%s) i""",
                (size,),
            )
            db.execute("""INSERT INTO alias_messages(alias_id,message_id,mailbox_uid,created_at)
                SELECT 1+(id-1)%240,id,1+(id-1)/240,1 FROM archived_messages WHERE id>60000""")
        db.execute(
            """UPDATE archived_messages SET
            internal_date=%s::bigint - CASE WHEN id<=60000 THEN 60000-id ELSE id-1 END*%s::bigint,
            created_at=%s::bigint - abs(60000-id)*1000000000,
            content_state='available', content_path=CASE id
                WHEN 59999 THEN 'alt.eml' WHEN 59998 THEN 'plain.eml' WHEN 59997 THEN 'cn.eml'
                WHEN 59996 THEN 'missing.eml' ELSE 'basic.eml' END""",
            (now, 600000000000000 // size, now),
        )
        db.execute("UPDATE archived_messages SET subject='登录验证码' WHERE id BETWEEN 59997 AND 59999")
        db.execute("UPDATE alias_messages SET otp='235716' WHERE message_id=59998")
        db.execute("UPDATE alias_messages SET otp='582174' WHERE message_id=59999")
        db.execute(
            "INSERT INTO alias_messages(alias_id,message_id,mailbox_uid,created_at,otp) "
            "VALUES (233,59999,%s,%s,'582174')",
            (size // 240 + 1, now),
        )
        if multipart_count:
            # Separate paths, different headers and a working set larger than
            # the MIME LRU. Leave the four special differential cases intact.
            payload = (root / "alt.eml").read_bytes()
            for mid in range(59990, 59990 - multipart_count, -1):
                (root / f"mail-{mid}.eml").write_bytes(f"X-Fixture-Id: {mid}\r\n".encode() + payload)
            db.execute(
                """UPDATE archived_messages SET content_path='mail-'||id||'.eml',subject='登录验证码'
                          WHERE id > %s AND id <= 59990""",
                (59990 - multipart_count,),
            )
            db.execute(
                """UPDATE alias_messages SET otp='582174'
                          WHERE message_id > %s AND message_id <= 59990""",
                (59990 - multipart_count,),
            )
        db.execute("ANALYZE")


def comparable(response, name):
    if response.headers["content-type"].startswith("text/html"):
        return response.text
    data = response.json()
    if name in volatile and response.status_code == 200:
        field = volatile[name]
        assert abs(data[field] / (1000 if name == "recent" else 1) - time.time()) < 15
        data[field] = 0
    return data


def encoded(response, name):
    if name not in volatile:
        return response.content
    return json.dumps(comparable(response, name), ensure_ascii=False, separators=(",", ":")).encode()


async def verify(clients, comp, pool):
    verified = 0
    reads = comp.reads

    async def pair(path, status=200, *, name="", headers=None):
        nonlocal verified
        replies = [await c.get(prefix + path, headers=headers) for c in clients]
        # Detect accidental cross-routing even when the response bodies match.
        assert not replies[0].headers.get("x-request-id") and replies[1].headers.get("x-request-id")
        for reply in replies:
            assert reply.status_code == status, (path, reply.status_code, reply.content[:320])
            if status == 200:
                assert reply.headers["cache-control"] == "no-store"
            if reply.headers["content-type"].startswith("text/html"):
                for key, value in main.MAIL_BODY_HTML_HEADERS.items():
                    assert reply.headers[key] == value, (key, reply.headers[key], value)
        a, b = [comparable(reply, name) for reply in replies]
        x, y = [json.dumps(item, sort_keys=True, ensure_ascii=False) for item in (a, b)]
        if x != y:
            index = next(
                (i for i, parts in enumerate(zip(x, y)) if parts[0] != parts[1]), min(len(x), len(y))
            )
            raise AssertionError(
                (path, x[max(0, index - 35) : index + 155], y[max(0, index - 35) : index + 155])
            )
        verified += 1
        return a

    before = reads.get_all_read_pairs()
    stale = await clients[0].post(
        prefix + "/messages/59999/read?address=" + other, headers={"X-Yuond-Delivery-Alias": "239"}
    )
    assert stale.status_code == 409 and reads.get_all_read_pairs() == before
    for path in paths.values():
        await pair(path, 401, headers={"Cookie": ""})
        await pair(path, 401, headers={"Cookie": comp.revoked})
    for path, status in (
        ("/messages?", 422),
        ("/messages?address=", 422),
        ("/messages?address=%20", 400),
        ("/messages?address=absent@example.test", 404),
        (paths["list"] + "&cursor=invalid", 400),
        ("/messages/59999?address=box1@example.test", 404),
        ("/recent-arrivals?alias_id=0", 422),
        ("/recent-arrivals?alias_id=1", 400),
        ("/recent-arrivals?alias_id=236&message_id=59996", 503),
    ):
        await pair(path, status)
    for name in ("preview", "text", "list", "recent", "unread", "trend"):
        data = await pair(paths[name], name=name)
        if name == "preview":
            assert data["otp"] == "582174" and data["has_html"] and data["attachments"]
            assert all(s not in data["html"] for s in ("<script", "onclick", "notVisible"))
        if name == "text":
            assert data["otp"] == "235716" and not data["has_html"] and "仅纯文本" in data["text"]
        if name == "unread":
            assert "box240@example.test" not in data["summary"]
        if name == "recent":
            assert data["items"] and data["more"] and data["retry"]
    assert (await pair("/messages/59997?preview=true&address=box237@example.test"))["otp"] == "436218"
    await pair("/recent-arrivals?alias_id=239&message_id=59999", name="recent")
    await pair("/unread?addresses=" + address.upper() + ",box240@example.test")
    await pair("/messages?address=" + address)
    for n in (1, 17, 200):
        p = "/messages?address=" + address + "&limit=" + str(n)
        batch = await pair(p)
        assert len(batch["messages"]) == n
        await pair(p + "&cursor=" + batch["next_cursor"])
    assert reads.get_all_read_pairs() == before

    # Every implementation must itself change exactly one flag on a fresh
    # unread delivery. Reading the other recipient must not mark this one.
    for path in (detail, html):
        for client in clients:
            counts = (await pair(paths["unread"]))["summary"][address]
            reply = await client.get(prefix + path)
            assert reply.status_code == 200
            assert reads.get_all_read_pairs() == before | {(239, 59999)}
            updated = (await pair(paths["unread"]))["summary"][address]
            assert updated["unread"] == counts["unread"] - 1 and counts["total"] == updated["total"]
            reset = await clients[0].post(prefix + "/messages/59999/unread?address=" + address)
            assert reset.status_code == 204 and reads.get_all_read_pairs() == before
        await pair(path)
        await clients[0].post(prefix + "/messages/59999/unread?address=" + address)
    initial = await pair(paths["trend"], name="trend")
    async with pool.connection() as conn:
        previous = (
            await (
                await conn.execute("SELECT internal_date FROM archived_messages WHERE id=59998")
            ).fetchone()
        )["internal_date"]
        await conn.execute("UPDATE archived_messages SET internal_date=1 WHERE id=59998")
    moved = await pair(paths["trend"], name="trend")
    assert sum(initial["daily"]) == sum(moved["daily"]) + 1
    async with pool.connection() as conn:
        await conn.execute("UPDATE archived_messages SET internal_date=%s WHERE id=59998", (previous,))
    # Replace the file under the same archive key to detect stale MIME/OTP caches.
    f = comp.archive / "alt.eml"
    original = f.read_bytes()
    f.write_bytes((comp.archive / "plain.eml").read_bytes())
    assert not (await pair(paths["preview"]))["has_html"]
    f.write_bytes(original)
    assert (await pair(paths["preview"]))["has_html"]
    assert reads.get_all_read_pairs() == before
    print(
        json.dumps({"verified": verified, "flags": "isolated", "delivery_count": comp.size + 1}), flush=True
    )


def owner_flags(comp):
    with closing(sqlite3.connect(comp.state.as_uri() + "?mode=ro", uri=True)) as db:
        return set(db.execute("SELECT alias_id,message_id FROM read_messages"))


async def measure(clients, comp, cookies, checks, args):
    # The normal mixed run includes repeated opens. Fresh runs use a
    # different unread pair for EVERY request, including each warm-up.
    for client in clients:
        (await client.get(prefix + detail)).raise_for_status()
    if args.owner:
        assert owner_flags(comp) == comp.reads.get_all_read_pairs()
    for group in args.groups:
        fresh = group.startswith("first-")
        names = list(paths) if group == "mixed" else [group.removeprefix("first-")]
        endpoints = [prefix + paths[key] for key in names]
        width = args.concurrency
        if fresh:
            before = comp.reads.get_all_read_pairs()
            pairs = [
                (1 + (mid - 1) % 240, mid)
                for mid in range(59990, 50000, -1)
                if (1 + (mid - 1) % 240, mid) not in before
            ][: width * (args.bursts + 1)]
            assert len(pairs) == width * (args.bursts + 1)
            suffix = "/html" if names[0] == "html" else ""
            endpoints = [
                f"{prefix}/messages/{mid}{suffix}?address=box{aid}@example.test" for aid, mid in pairs
            ]

        async def clear_new_marks(side):
            if args.owner and side:
                assert owner_flags(comp) == before | set(pairs)
                for aid, mid in pairs:
                    reset = await clients[1].post(
                        f"{prefix}/messages/{mid}/unread?address=box{aid}@example.test"
                    )
                    assert reset.status_code == 204
                assert owner_flags(comp) == before
                return
            assert comp.reads.get_all_read_pairs() == before | set(pairs)
            for pair in pairs:
                comp.reads.unmark_read(*pair)
            assert comp.reads.get_all_read_pairs() == before

        expected = []
        for side, client in enumerate(clients):
            expected.append(
                [
                    encoded((await client.get(path)).raise_for_status(), names[i % len(names)])
                    for i, path in enumerate(endpoints)
                ]
            )
            if fresh:
                await clear_new_marks(side)
        if fresh:
            for a, b in zip(*expected, strict=True):
                assert a == b if names[0] == "html" else json.loads(a) == json.loads(b)
                if args.multipart:
                    assert b"582174" in a
                    if names[0] == "detail":
                        assert json.loads(a)["has_html"] and json.loads(a)["attachments"]
        report = [[], []]
        elapsed = [0, 0]
        for turn, side in enumerate([0, 1, 1, 0], 1):
            backend = ["python", "go"][side]
            prior = comp.counts()[0], checks[0]
            result = await lab["node_waves"](
                str(clients[side].base_url),
                cookies,
                [],
                expected[side],
                args.bursts,
                {},
                args.client_cpu,
                False,
                width=width,
                paths=endpoints,
                volatile=[volatile.get(n) for n in names],
                unique=fresh,
            )
            samples = [v for wave in result["reports"] for v in wave]
            n = len(samples)
            assert n == args.bursts * width
            go_checks, py_checks = comp.counts()[0] - prior[0], checks[0] - prior[1]
            if fresh:
                await clear_new_marks(side)
            if side:
                assert go_checks == n + width
                opens = n + width if fresh and not args.owner else 0
                assert py_checks == opens, (opens, py_checks)
            elif not args.default_auth_cache:
                assert py_checks == n + width and not go_checks, (n + width, py_checks, go_checks)
            report[side].extend(samples)
            elapsed[side] += result["elapsedMs"]
            print(
                json.dumps(
                    {
                        "group": group,
                        "round": turn,
                        "backend": backend,
                        "n": n,
                        "including_warmup_checks": [go_checks, py_checks],
                        "elapsed_ms": result["elapsedMs"],
                        "max_ms": round(max(samples), 2),
                        "waves": [lab["metrics"](w)["p99_ms"] for w in result["reports"]],
                        **lab["metrics"](samples),
                    }
                ),
                flush=True,
            )
        for side, values in enumerate(report):
            print(
                json.dumps(
                    {
                        "group": group,
                        "summary": ["python", "go"][side],
                        "n": len(values),
                        "rps": round(1000 * len(values) / elapsed[side], 1),
                        **lab["metrics"](values),
                    }
                ),
                flush=True,
            )


async def changing_trend(clients, pool, comp, checks):
    """Invalidate the aggregate every pair with a real committed delivery time change."""
    samples = [[], []]
    before = comp.counts()[0], checks[0]
    previous = None
    for i in range(40):
        async with pool.connection() as conn:
            await conn.execute(
                "UPDATE archived_messages SET internal_date=%s WHERE id=59998",
                (1 if i % 2 == 0 else time.time_ns() - 60 * 10**9,),
            )
        values = []
        for side in (i % 2, 1 - i % 2):
            start = time.perf_counter_ns()
            reply = await clients[side].get(prefix + paths["trend"])
            samples[side].append(round((time.perf_counter_ns() - start) / 1e6, 2))
            assert reply.status_code == 200 and reply.headers["cache-control"] == "no-store"
            values.append(comparable(reply, "trend"))
        assert values[0] == values[1]
        total = sum(values[0]["daily"])
        if previous is not None:
            assert total - previous == (1 if i % 2 else -1)
        previous = total
    assert (comp.counts()[0] - before[0], checks[0] - before[1]) == (40, 40)
    for side, values in enumerate(samples):
        print(
            json.dumps(
                {
                    "group": "changing-trend",
                    "backend": ["python", "go"][side],
                    "n": len(values),
                    "samples_ms": values,
                    **lab["metrics"](values),
                }
            ),
            flush=True,
        )


async def run(dsn, pg, args):
    async with AsyncExitStack() as stack:
        options = await stack.enter_async_context(lab["shared"]["endpoint"](True, standard=True, viewer=True))
        comp = SimpleNamespace(
            viewer_port=urlsplit(options["base_url"]).port, owner=args.owner, prepare=lab["seed_state"]
        )
        session, cookies = stack.enter_context(login(pg=pg, sessions=args.sessions, comparison=comp))
        lab["seed"](dsn, comp.reads, args.sessions)
        comp.size = args.archives
        fixtures(
            dsn,
            comp.archive,
            args.archives,
            min(9990, args.concurrency * (args.bursts + 1) + 240) if args.multipart else 0,
        )
        pool = lab["create_pg_pool"](dsn, min_size=2, max_size=16)
        await pool.open(wait=True)
        stack.push_async_callback(pool.close)
        proxy = await stack.enter_async_context(
            httpx.AsyncClient(
                trust_env=False,
                cookies=main._NoOpCookieJar(),
                limits=httpx.Limits(max_connections=60, max_keepalive_connections=24),
                timeout=main.PROXY_TIMEOUT,
            )
        )
        for key, value in (("pg_pool", pool), ("reads", comp.reads), ("proxy_http_client", proxy)):
            stack.enter_context(patch.object(main.app.state, key, value, create=True))
        checks = [0]
        original = main._verify_admin_session

        async def counted(*a, **kw):
            checks[0] += 1
            return await original(*a, **kw)

        for key, value in (
            ("MAIL_ARCHIVE_DIR", str(comp.archive)),
            ("UAPI_SESSION_URL", session),
            ("_verify_admin_session", counted),
            ("_mail_stats", main.mail_stats.MailStats(pool, comp.reads)),
        ):
            stack.enter_context(patch.object(main, key, value))
        if not args.default_auth_cache:
            stack.enter_context(patch.object(main, "AUTH_CACHE_TTL_SECONDS", 0))
        stack.enter_context(patch.object(main.live_mail, "MAIL_ARCHIVE_DIR", str(comp.archive)))
        endpoints = [options["base_url"], "http://" + urlsplit(session).netloc]
        if args.nginx:
            proxy_factory = runpy.run_path(str(TESTS / "console-nginx.py"))["inbox_proxy"]
            endpoints = [
                stack.enter_context(
                    proxy_factory(
                        os.environ["NGINX_BIN"], comp.viewer_port, urlsplit(session).port, pilot=pilot
                    )
                )
                for pilot in (False, "owner" if args.owner else True)
            ]
        clients = [
            await stack.enter_async_context(
                httpx.AsyncClient(base_url=url, trust_env=False, headers={"Cookie": cookies[0]}, timeout=20)
            )
            for url in endpoints
        ]
        if args.owner:
            assert owner_flags(comp) == comp.reads.get_all_read_pairs()
            for name in ("preview", "text", "list", "recent", "unread", "trend"):
                a, b = [
                    comparable((await client.get(prefix + paths[name])).raise_for_status(), name)
                    for client in clients
                ]
                assert a == b, name
        else:
            await verify(clients, comp, pool)
        if args.changing_trend:
            await changing_trend(clients, pool, comp, checks)
        if args.bursts:
            await measure(clients, comp, cookies, checks, args)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bursts", type=int, default=0)
    parser.add_argument("--sessions", type=int, default=4, choices=range(1, 9))
    parser.add_argument("--concurrency", type=int, default=32)
    parser.add_argument("--client-cpu", type=int)
    parser.add_argument("--archives", type=int, choices=[60000, 240000], default=60000)
    parser.add_argument(
        "--groups", nargs="+", choices=[*paths, "mixed", "first-detail", "first-html"], default=["mixed"]
    )
    parser.add_argument(
        "--multipart", action="store_true", help="independent multipart files for first opens"
    )
    parser.add_argument(
        "--owner", action="store_true", help="compare independent, identically seeded WAL owners"
    )
    parser.add_argument("--changing-trend", action="store_true")
    parser.add_argument("--nginx", action="store_true")
    parser.add_argument("--default-auth-cache", action="store_true")
    args = parser.parse_args()
    if args.changing_trend and args.default_auth_cache:
        parser.error("changing trend requires per-request authentication")
    if not __debug__ or args.bursts < 0 or not 1 <= args.concurrency <= 128:
        parser.error("enable assertions, use 1–128 concurrent workers and nonnegative waves")
    for key in list(os.environ):
        if key.startswith("PG"):
            del os.environ[key]
    import uvloop

    with lab["database"]() as (dsn, pg):
        uvloop.run(run(dsn, pg, args))

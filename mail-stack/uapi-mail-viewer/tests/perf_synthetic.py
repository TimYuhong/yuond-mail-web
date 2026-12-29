"""Isolated synthetic load-test for Yuond Mail (NOT a production benchmark).

Run locally only, against a throwaway PostgreSQL 17 database whose name starts
with ``yuond_test_`` and that is reachable only via 127.0.0.1 / localhost. The
tool creates a fresh, uniquely-named schema on every run and drops it on exit,
so it never touches an existing schema and cannot destroy pre-existing data.

The DSN must be explicit and plaintext (``--dsn`` or ``PERF_TEST_DSN``). Any
``hostaddr`` / ``service`` indirection in the DSN, and the ``PGHOSTADDR``
environment override, are rejected so the local-only guarantee cannot be
silently routed elsewhere.

What it measures (all synthetic):
  * bulk data load throughput via COPY (domains / accounts / aliases / history)
  * keyset list pagination latency using the same ``(internal_date, id)`` DESC
    ordering and window-query shape the mail-box list uses
  * single-message detail fetch latency
  * a paced "new mail" burst (insert + EventHub publish to N clients), following
    an absolute-time cadence so the rate is honoured and catch-up is measured

It reports P50/P95/P99, error counts, and actual throughput, and prints a
coverage section separating what is simulated from what is NOT covered (real
IMAP IDLE, Maddy, upstream API, archive file I/O, SQLite read-state, SSE auth
re-checks, TLS). Do not treat these numbers as production capacity.

Full-scale invocation (the numbers in the task):
    python tests/perf_synthetic.py \
        --dsn "postgresql://postgres@127.0.0.1:5432/yuond_test_perf" \
        --accounts 100 --domains 50 --aliases 100000 --messages 1000000 \
        --hot 50000 --burst 100 --clients 100 --duration 5

Small smoke run (defaults):
    python tests/perf_synthetic.py \
        --dsn "postgresql://postgres@127.0.0.1:5432/yuond_test_smoke"
"""

import argparse
import asyncio
import json
import os
import secrets
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

try:
    import psycopg
    from psycopg.rows import dict_row
    from psycopg_pool import AsyncConnectionPool
except ImportError:  # pragma: no cover - environment without psycopg
    psycopg = None
    dict_row = None
    AsyncConnectionPool = None

try:
    from app.idle_watcher import EventHub
except Exception:  # pragma: no cover - app deps not installed
    EventHub = None

BASE_NS = 1_700_000_000_000_000_000
_SCHEMA_RE_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789_"


def _percentile(sorted_vals, p):
    if not sorted_vals:
        return None
    n = len(sorted_vals)
    idx = (n - 1) * (p / 100.0)
    lo = int(idx)
    hi = min(lo + 1, n - 1)
    frac = idx - lo
    return sorted_vals[lo] * (1.0 - frac) + sorted_vals[hi] * frac


def _latency_stats(ms_list):
    vals = sorted(ms_list)
    return {
        "n": len(vals),
        "p50": _percentile(vals, 50),
        "p95": _percentile(vals, 95),
        "p99": _percentile(vals, 99),
    }


def _fmt_ms(v):
    return "-" if v is None else f"{v:.2f}ms"


def _fmt_stats(stats):
    return (f"n={stats['n']} P50={_fmt_ms(stats['p50'])} "
            f"P95={_fmt_ms(stats['p95'])} P99={_fmt_ms(stats['p99'])}")


def validate_dsn(dsn: str) -> str:
    """Refuse anything but an explicit local, yuond_test_-prefixed database."""
    if not dsn:
        raise SystemExit("missing --dsn (refusing to guess a database)")
    if os.environ.get("PGHOSTADDR"):
        raise SystemExit(
            "refusing PGHOSTADDR override: unset it and pass an explicit local DSN"
        )
    if psycopg is None:
        raise SystemExit("psycopg is required to run the perf tool")
    try:
        info = psycopg.conninfo.conninfo_to_dict(dsn)
    except Exception as exc:
        raise SystemExit(f"cannot parse DSN: {exc}")
    if info.get("service"):
        raise SystemExit("refusing service= in DSN: use an explicit host/dbname")
    if info.get("hostaddr"):
        raise SystemExit("refusing hostaddr= in DSN: use host=127.0.0.1 or localhost")
    host = str(info.get("host") or "").lower()
    if host not in ("127.0.0.1", "localhost"):
        raise SystemExit(
            f"refusing non-local host {host!r}: the perf DSN must use 127.0.0.1 or localhost"
        )
    dbname = str(info.get("dbname") or "")
    if not dbname.startswith("yuond_test_"):
        raise SystemExit(
            f"refusing database {dbname!r}: dbname must start with 'yuond_test_'"
        )
    return dbname


def _schema_name() -> str:
    name = f"perf_{os.getpid()}_{secrets.token_hex(4)}"
    assert set(name) <= set(_SCHEMA_RE_CHARS), "schema name must be identifier-safe"
    return name


SCHEMA_DDL = """
CREATE TABLE {schema}.domains (
    id bigint PRIMARY KEY,
    domain text NOT NULL
);
CREATE TABLE {schema}.accounts (
    id bigint PRIMARY KEY,
    email text NOT NULL,
    name text NOT NULL DEFAULT '',
    imap_username text NOT NULL DEFAULT '',
    enabled boolean NOT NULL DEFAULT true,
    last_sync_status text NOT NULL DEFAULT ''
);
CREATE TABLE {schema}.aliases (
    id bigint PRIMARY KEY,
    account_id bigint NOT NULL,
    address text NOT NULL,
    enabled boolean NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX {schema}_aliases_lower_addr ON {schema}.aliases (lower(address::text));
CREATE INDEX {schema}_aliases_account ON {schema}.aliases (account_id);
CREATE TABLE {schema}.archived_messages (
    id bigint PRIMARY KEY,
    subject text,
    from_json text,
    to_json text,
    internal_date bigint NOT NULL,
    content_path text,
    content_state text,
    uid_validity bigint,
    upstream_uid bigint
);
CREATE TABLE {schema}.alias_messages (
    alias_id bigint NOT NULL,
    message_id bigint NOT NULL,
    otp text,
    PRIMARY KEY (alias_id, message_id)
);
CREATE INDEX {schema}_am_message ON {schema}.alias_messages (message_id);
CREATE TABLE {schema}.latest_messages (
    alias_id bigint PRIMARY KEY,
    uid_validity bigint,
    uid bigint
);
"""


async def _copy_load(conn, copy_sql: str, rows_iter) -> int:
    """Bulk-load a generator via COPY FROM STDIN (psycopg3; no executemany)."""
    n = 0
    try:
        async with conn.cursor() as cur:
            async with cur.copy(copy_sql) as copy:
                for row in rows_iter:
                    await copy.write_row(row)
                    n += 1
    except Exception:
        await conn.rollback()
        raise
    await conn.commit()
    return n


def _gen_domains(cfg):
    for i in range(1, cfg.domains + 1):
        yield (i, f"d{i}.example.test")


def _gen_accounts(cfg):
    for i in range(1, cfg.accounts + 1):
        d = (i - 1) % cfg.domains + 1
        yield (i, f"inbox@d{d}.example.test", f"Account {i}",
               f"inbox@d{d}.example.test", True, "ok")


def _gen_aliases(cfg):
    for i in range(1, cfg.aliases + 1):
        d = (i - 1) % cfg.domains + 1
        yield (i, (i - 1) % cfg.accounts + 1, f"alias{i}@d{d}.example.test", True)


def _alias_address(alias_id: int, cfg) -> str:
    d = (alias_id - 1) % cfg.domains + 1
    return f"alias{alias_id}@d{d}.example.test"


def _gen_messages(cfg):
    for i in range(1, cfg.messages + 1):
        internal_date = BASE_NS + (i // 8) * 1_000
        yield (i, f"Subject {i}",
               json.dumps([{"name": "Sender", "email": "s@example.test"}]),
               json.dumps([{"name": "", "email": "a@example.test"}]),
               internal_date, f"box/{i}.eml", "parsed", 10, i)


def _gen_alias_messages(cfg):
    if cfg.aliases < 2:
        raise SystemExit("--aliases must be >= 2 (one hot alias + fan-out)")
    hot = min(cfg.hot, cfg.messages)
    for i in range(1, cfg.messages + 1):
        if i <= hot:
            alias_id = 1
        else:
            alias_id = ((i - hot - 1) % (cfg.aliases - 1)) + 2
        yield (alias_id, i, "123456")


async def bulk_load(conn, schema, cfg):
    specs = (
        ("domains", f"COPY {schema}.domains (id, domain) FROM STDIN", _gen_domains(cfg)),
        ("accounts",
         f"COPY {schema}.accounts (id, email, name, imap_username, enabled, last_sync_status) FROM STDIN",
         _gen_accounts(cfg)),
        ("aliases",
         f"COPY {schema}.aliases (id, account_id, address, enabled) FROM STDIN",
         _gen_aliases(cfg)),
        ("archived_messages",
         f"COPY {schema}.archived_messages "
         f"(id, subject, from_json, to_json, internal_date, content_path, content_state, uid_validity, upstream_uid) FROM STDIN",
         _gen_messages(cfg)),
        ("alias_messages",
         f"COPY {schema}.alias_messages (alias_id, message_id, otp) FROM STDIN",
         _gen_alias_messages(cfg)),
    )
    timings = {}
    for name, copy_sql, gen in specs:
        t0 = time.perf_counter()
        n = await _copy_load(conn, copy_sql, gen)
        dt = time.perf_counter() - t0
        timings[name] = (n, dt, n / dt if dt > 0 else 0.0)
    return timings


async def bench_list_pagination(pool, schema, cfg):
    hot = min(cfg.hot, cfg.messages)
    first_sql = (
        f"SELECT m.id, m.subject, m.internal_date "
        f"FROM {schema}.alias_messages am "
        f"JOIN {schema}.archived_messages m ON m.id = am.message_id "
        f"WHERE am.alias_id = %s "
        f"ORDER BY m.internal_date DESC, m.id DESC LIMIT %s"
    )
    next_sql = (
        f"SELECT m.id, m.subject, m.internal_date "
        f"FROM {schema}.alias_messages am "
        f"JOIN {schema}.archived_messages m ON m.id = am.message_id "
        f"WHERE am.alias_id = %s "
        f"AND (m.internal_date < %s OR (m.internal_date = %s AND m.id < %s)) "
        f"ORDER BY m.internal_date DESC, m.id DESC LIMIT %s"
    )
    lat_ms = []
    seen = set()
    dupes = 0
    cursor = None
    pages = 0
    while True:
        t0 = time.perf_counter()
        async with pool.connection() as conn:
            if cursor is None:
                cur = await conn.execute(first_sql, (1, cfg.page))
            else:
                cur = await conn.execute(
                    next_sql, (1, cursor[0], cursor[0], cursor[1], cfg.page)
                )
            rows = await cur.fetchall()
        lat_ms.append((time.perf_counter() - t0) * 1000.0)
        if not rows:
            break
        for r in rows:
            if r["id"] in seen:
                dupes += 1
            seen.add(r["id"])
        last = rows[-1]
        cursor = (int(last["internal_date"]), int(last["id"]))
        pages += 1
        if len(seen) >= hot or pages > 1_000_000:
            break
    return {
        "latency": _latency_stats(lat_ms),
        "pages": pages,
        "seen": len(seen),
        "expected": hot,
        "dupes": dupes,
        "correct": (seen == set(range(1, hot + 1))) and dupes == 0,
    }


async def bench_detail_fetch(pool, schema, cfg):
    hot = min(cfg.hot, cfg.messages)
    sql = (
        f"SELECT a.id AS alias_id, a.address::text AS address, "
        f"m.id, m.subject, m.from_json, m.to_json, m.internal_date, "
        f"m.content_path, m.content_state, am.otp "
        f"FROM {schema}.alias_messages am "
        f"JOIN {schema}.aliases a ON a.id = am.alias_id "
        f"JOIN {schema}.archived_messages m ON m.id = am.message_id "
        f"WHERE a.id = %s AND m.id = %s LIMIT 1"
    )
    lat_ms = []
    errors = 0
    for i in range(cfg.detail_queries):
        mid = (i * 7919) % hot + 1
        t0 = time.perf_counter()
        try:
            async with pool.connection() as conn:
                cur = await conn.execute(sql, (1, mid))
                await cur.fetchall()
            lat_ms.append((time.perf_counter() - t0) * 1000.0)
        except Exception:
            errors += 1
    return {"latency": _latency_stats(lat_ms), "errors": errors}


async def bench_new_mail_burst(conn, hub, schema, cfg):
    """Paced insert + EventHub publish at `--burst` events/s to `--clients` subscribers.

    Events are scheduled on an absolute-time cadence (target = start + i*interval);
    if an insert falls behind, the next iteration is not delayed (catch-up), so the
    measured latency reflects real back-pressure rather than silent drift.
    """
    total = max(1, int(cfg.burst * cfg.duration))
    interval = 1.0 / cfg.burst if cfg.burst > 0 else 0.0
    hot_addr = _alias_address(1, cfg)
    account_id = 1
    insert_msg = (
        f"INSERT INTO {schema}.archived_messages "
        f"(id, subject, from_json, to_json, internal_date, content_path, content_state, uid_validity, upstream_uid) "
        f"VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)"
    )
    insert_am = (
        f"INSERT INTO {schema}.alias_messages (alias_id, message_id, otp) VALUES (%s, %s, %s)"
    )
    next_id = cfg.messages + 1

    delivery_lat = []
    drainers = []
    queues = []
    for _ in range(cfg.clients):
        q = hub.subscribe(hot_addr, account_id)
        queues.append(q)

        async def _drain(q=q):
            while True:
                ev = await q.get()
                if ev is None:
                    break
                delivery_lat.append((time.time() - float(ev.get("ts") or 0)) * 1000.0)

        drainers.append(asyncio.create_task(_drain()))

    insert_lat = []
    errors = 0
    start_wall = time.perf_counter()
    try:
        for i in range(total):
            target = start_wall + i * interval
            now = time.perf_counter()
            if target > now:
                await asyncio.sleep(target - now)
            start = time.perf_counter()
            mid = next_id + i
            internal_date = BASE_NS + ((cfg.messages + i + 1) // 8) * 1_000
            try:
                await conn.execute(insert_msg, (
                    mid, f"Burst {i}",
                    json.dumps([{"name": "Sender", "email": "s@example.test"}]),
                    json.dumps([{"name": "", "email": "a@example.test"}]),
                    internal_date, f"box/{mid}.eml", "parsed", 10, mid,
                ))
                await conn.execute(insert_am, (1, mid, "123456"))
                await conn.commit()
                hub.publish({
                    "type": "new_mail",
                    "addresses": [hot_addr],
                    "synced_accounts": [account_id],
                    "exact": True,
                    "ts": time.time(),
                })
                insert_lat.append((time.perf_counter() - start) * 1000.0)
            except Exception:
                errors += 1
                try:
                    await conn.rollback()
                except Exception:
                    pass
    finally:
        for q in queues:
            await q.put(None)
        await asyncio.gather(*drainers, return_exceptions=True)

    wall = time.perf_counter() - start_wall
    expected_deliveries = total * cfg.clients
    return {
        "total": total,
        "insert": _latency_stats(insert_lat),
        "delivery": _latency_stats(delivery_lat),
        "errors": errors,
        "dropped_events": hub.dropped_events,
        "delivered": len(delivery_lat),
        "expected_deliveries": expected_deliveries,
        "achieved_rate": total / wall if wall > 0 else 0.0,
    }


def _print_section(title):
    print(f"\n--- {title} ---")


async def run(dsn: str, cfg) -> int:
    dbname = validate_dsn(dsn)
    if EventHub is None:
        raise SystemExit("app.idle_watcher.EventHub is unavailable; install app deps")

    print("=== Yuond Mail synthetic perf (isolated; NOT production) ===")
    print(f"dbname: {dbname}")
    print(f"scale: accounts={cfg.accounts} domains={cfg.domains} aliases={cfg.aliases} "
          f"messages={cfg.messages} hot={cfg.hot} burst={cfg.burst}/s clients={cfg.clients} "
          f"duration={cfg.duration}s page={cfg.page} detail_queries={cfg.detail_queries}")

    schema = _schema_name()
    print(f"schema: {schema} (fresh, dropped on exit)")

    conn = await psycopg.AsyncConnection.connect(dsn, autocommit=False, row_factory=dict_row)
    pool = AsyncConnectionPool(
        conninfo=dsn, min_size=1, max_size=cfg.pool_size, open=False,
        kwargs={"row_factory": dict_row, "autocommit": True},
    )
    hub = EventHub(max_clients=cfg.clients + 10, max_per_alias=cfg.clients + 10)

    created_schema = False
    try:
        await conn.execute(f"CREATE SCHEMA {schema}")
        await conn.commit()
        created_schema = True
        for stmt in SCHEMA_DDL.format(schema=schema).split(";"):
            if stmt.strip():
                await conn.execute(stmt.strip())
        await conn.commit()

        _print_section("data load")
        timings = await bulk_load(conn, schema, cfg)
        for name, (n, dt, rate) in timings.items():
            print(f"{name}: {n} rows in {dt:.2f}s ({rate:,.0f}/s)")

        # Give the planner real statistics before the query benchmarks.
        await conn.execute(
            f"ANALYZE {schema}.domains, {schema}.accounts, {schema}.aliases, "
            f"{schema}.archived_messages, {schema}.alias_messages"
        )
        await conn.commit()

        await pool.open(wait=True)
        try:
            _print_section("list pagination (keyset, (internal_date,id) DESC)")
            res = await bench_list_pagination(pool, schema, cfg)
            print(f"latency {_fmt_stats(res['latency'])}")
            print(f"pages={res['pages']} seen={res['seen']} expected={res['expected']} "
                  f"dupes={res['dupes']} correct={res['correct']}")

            _print_section("detail fetch")
            res = await bench_detail_fetch(pool, schema, cfg)
            print(f"latency {_fmt_stats(res['latency'])} errors={res['errors']}")

            _print_section(f"new-mail burst @ {cfg.burst}/s x {cfg.duration}s "
                           f"({cfg.clients} subscribed clients)")
            res = await bench_new_mail_burst(conn, hub, schema, cfg)
            print(f"insert    {_fmt_stats(res['insert'])} errors={res['errors']}")
            print(f"delivery  {_fmt_stats(res['delivery'])} "
                  f"delivered={res['delivered']}/{res['expected_deliveries']} "
                  f"dropped={res['dropped_events']}")
            print(f"actual throughput={res['achieved_rate']:.1f}/s (target {cfg.burst}/s)")
        finally:
            await pool.close()
    finally:
        if created_schema:
            try:
                await conn.execute(f"DROP SCHEMA {schema} CASCADE")
                await conn.commit()
                print(f"\n[dropped schema {schema}]")
            except Exception as exc:
                print(f"\n[warn] failed to drop schema {schema}: {exc}")
        try:
            await conn.close()
        except Exception:
            pass

    print("\n=== coverage ===")
    for line in COVERAGE:
        print(line)
    return 0


COVERAGE = [
    "SIMULATED (synthetic, no production claims):",
    "  - bulk COPY load throughput into a throwaway PostgreSQL 17 schema",
    "  - keyset list pagination query shape and ordering, same as mail-box list",
    "  - single-message detail fetch query",
    "  - paced new-mail burst: DB insert + EventHub publish to N subscribers",
    "NOT COVERED (measured nowhere, do not infer):",
    "  - real IMAP IDLE / Maddy watcher, upstream icloud-api, TLS handshakes",
    "  - archive file I/O and MIME parsing, SQLite read-state store",
    "  - SSE auth re-checks, network round-trips, reverse-proxy buffering",
    "  - address->alias_id resolution query (uses id directly in synthetic SQL)",
]


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="Isolated synthetic Yuond Mail load test")
    parser.add_argument("--dsn", default=os.environ.get("PERF_TEST_DSN", ""),
                        help="explicit local test DSN (dbname must start with yuond_test_)")
    parser.add_argument("--accounts", type=int, default=10)
    parser.add_argument("--domains", type=int, default=5)
    parser.add_argument("--aliases", type=int, default=500)
    parser.add_argument("--messages", type=int, default=5000)
    parser.add_argument("--hot", type=int, default=1000, help="messages on the hot alias")
    parser.add_argument("--burst", type=int, default=50, help="events/s for the burst")
    parser.add_argument("--clients", type=int, default=20, help="subscribed SSE clients")
    parser.add_argument("--duration", type=float, default=1.0)
    parser.add_argument("--page", type=int, default=20)
    parser.add_argument("--detail-queries", type=int, default=300)
    parser.add_argument("--pool-size", type=int, default=8)
    cfg = parser.parse_args(argv)
    if cfg.burst <= 0 or cfg.clients <= 0 or cfg.accounts <= 0 or cfg.domains <= 0:
        parser.error("--burst/--clients/--accounts/--domains must be positive")

    # psycopg async needs a selector loop on Windows (ProactorEventLoop lacks
    # add_reader); install the policy before asyncio.run() creates the loop.
    if sys.platform == "win32":
        try:
            asyncio.set_event_loop_policy(asyncio.WindowsSelectorEventLoopPolicy())
        except (AttributeError, NotImplementedError):
            pass

    try:
        return asyncio.run(run(cfg.dsn, cfg))
    except KeyboardInterrupt:
        print("\n[interrupted]")
        return 130


if __name__ == "__main__":
    raise SystemExit(main())

#!/usr/bin/env python3
"""Isolated local A/B harness for delivery-timing instrumentation.

Manual, explicit opt-in only: nothing runs unless ``--run`` is passed. The
filename is not ``test_*`` and there is no unittest entry point, so
``unittest discover`` never executes it.

This compares isolated local stage overhead, not production end-to-end
latency/capacity. A single-account hot run concentrates all events on one hot
address inside the 1000-address pool; it is not a 1000-address active load.

Safety: no real SMTP/IMAP, production DB, network, or credentials. Synthetic
in-memory PostgreSQL/HTTP stand-ins drive real app.perf, MaddyIdleWatcher,
mail_events, live_mail, mail_reader/OTP and SSE paths. Synthetic .eml files
live only in a fresh temporary directory removed on exit. Output is aggregate
only: no addresses, IDs, subjects, bodies, OTPs, configuration or paths.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import math
import os
import platform
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from types import SimpleNamespace

NO_SAMPLE = "暂无样本"
TOPOLOGIES = ("single", "multi")
TRAFFICS = ("normal", "hot")
TIMING_MODES = ("0", "1")
ALLOWED_WINDOWS = (300, 3600, 86400)
TOTAL_ALIASES = 1000
SINGLE_ACCOUNTS = 1
SINGLE_ALIASES_PER_ACCOUNT = 1000
MULTI_ACCOUNTS = 5
MULTI_ALIASES_PER_ACCOUNT = 200
# Safe scale bounds, validated by the parent and revalidated by every child.
MAX_EVENTS = 2000
MAX_SYNC_ROUNDS = 100
MAX_SYNC_LATENCY_MS = 1000.0
MAX_SYNC_CONCURRENCY = 16
MAX_TIMEOUT_S = 600.0

REQUIRED_SERVER_METRICS = (
    "server.idle_wait_ms", "server.sync_request_ms", "server.archive_lag_ms",
    "server.event_wait_ms", "server.event_dispatch_ms", "server.mail_to_dispatch_ms",
    "server.archive_custom_ms", "server.archive_icloud_ms", "server.archive_relay_ms",
    "server.archive_unknown_ms", "server.otp_ms", "server.event_prepare_ms",
    "server.sse_queue_ms", "server.sse_auth_ms", "server.sse_send_ms",
)
REQUIRED_CLIENT_METRICS = (
    "client.island_fetch_ms", "client.island_render_ms",
    "client.island_ready_ms", "client.mail_to_island_ms",
)
BASELINE_SERVER_METRICS = (
    "server.otp_ms", "server.event_prepare_ms", "server.sse_queue_ms",
    "server.sse_auth_ms", "server.sse_send_ms",
)
REPORT_METRICS = REQUIRED_SERVER_METRICS + REQUIRED_CLIENT_METRICS
ALLOWED_SLOW_STAGES = frozenset(REQUIRED_SERVER_METRICS)
ALLOWED_CHANNELS = frozenset({"custom", "icloud", "relay", "unknown"})
RESOURCE_KEYS = (
    "uptime_s", "process_cpu_s", "rss_mb", "threads", "asyncio_tasks",
    "live_sse_clients", "live_sse_dropped", "sse_clients", "sse_dropped_events",
    "mail_events_enabled", "pending_events", "oldest_pending_insert_ms",
    "pg_pool_size", "pg_pool_available", "pg_requests_waiting",
    "idle_sync_batches", "idle_sync_calls", "idle_push_count",
    "idle_sync_failures", "idle_last_sync_ms",
)
LOCAL_HOST = "imap.test.invalid"
ICLOUD_HOST = "imap.mail.icloud.com"
ACCOUNT_PROFILES = ("custom", "icloud", "relay", "unknown", "custom")
CHANNEL_LAG_MS = {"custom": 25.0, "icloud": 60.0, "relay": 15.0, "unknown": 40.0}
COVERAGE_NOTES = (
    "隔离阶段开销: 只比较覆盖的本地合成阶段开销，不代表生产端到端时延或容量；"
    "单主号热点仅 1 个热点地址，不能解读为单主号 1000 地址全部活跃的负载结果。",
    "已覆盖: 真实 app.perf 存储与 GET performance 契约（进程内 ASGI）；真实 MaddyIdleWatcher "
    "入队/同步槽/同步请求路径（假 HTTP/内存假 PG）；真实 mail_events._drain_events、"
    "live_mail.build_event_handle 批处理、mail_reader/OTP 管道（独立临时目录合成 .eml）；"
    "真实 LiveMailHub 发布与 single_mailbox_stream 帧生成/发送计时。",
    "未覆盖/不可行: 真实 SMTP/IMAP/Maddy/上游 HTTP/TLS/网络；真实 PostgreSQL/归档器/Go 服务/"
    "生产配置与凭据；真实归档存储延迟；真实浏览器/灵动岛 fetch/render/ready/mail_to_island"
    "（client.* 不伪造，显示 暂无样本）；跨机时钟；真实鉴权与自用权限（合成 auth_check）；"
    "多进程/多机并发与真实容量。",
    "计量口径: 两组均安装并读取真实 app.perf；既有处理延迟指标 server.otp_ms、"
    "server.event_prepare_ms、server.sse_queue_ms、server.sse_auth_ms、server.sse_send_ms "
    "在 TIMING=0/1 均采集；新增投递指标（含 server.mail_to_dispatch_ms）仅 TIMING=1 采集。",
    "处理与送达: events_processed 仅为 mail_events 入库确认，不等于通知送达；"
    "sse_new_mail_frames 为实际 SSE new_mail 帧，sse_calibration_frames 为实际 "
    "mailbox_changed 校准帧。普通流量要求每个目标流 new_mail 帧数等于该目标事件数、"
    "总数匹配且无校准；热点流量允许队列背压合并为校准帧，但每个目标流 new_mail 不足"
    "其事件数时必须至少有校准帧，且全部事件入库、无撤销、队列清空且计数稳定，否则失败。",
    "估算与采样: archive_lag_ms 来自合成 fixture 的 internal_date/created_at；event_wait_ms "
    "为合成归档时间到处理开始（含本地调度延迟）；mail_to_dispatch_ms 为邮件内部时间到发布"
    "（mail_age_ms + dispatch_ms）估算；oldest_pending_insert_ms 为启用时按待处理 insert "
    "有效归档时间估算的可选资源字段；channel 由真实分类函数基于合成主号配置确定，不猜测"
    "未知配置；分位数为 app.perf 有界采样近似；不可将不同指标或分位数相加；CPU/内存变化"
    "为子进程内基线到结束的差值。",
)


def _is_number(value) -> bool:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    try:
        return math.isfinite(float(value))
    except (OverflowError, ValueError):
        return False


def _validate_limits(args) -> str | None:
    try:
        events, rounds, conc = int(args.events), int(args.sync_rounds), int(args.sync_concurrency)
        latency, timeout, window = float(args.sync_latency_ms), float(args.timeout_s), int(args.window)
    except (TypeError, ValueError, OverflowError):
        return "数值参数无效"
    if not 1 <= events <= MAX_EVENTS:
        return f"--events 必须在 1..{MAX_EVENTS}"
    if not 1 <= rounds <= MAX_SYNC_ROUNDS:
        return f"--sync-rounds 必须在 1..{MAX_SYNC_ROUNDS}"
    if not 1 <= conc <= MAX_SYNC_CONCURRENCY:
        return f"--sync-concurrency 必须在 1..{MAX_SYNC_CONCURRENCY}"
    if not math.isfinite(latency) or not 0.0 <= latency <= MAX_SYNC_LATENCY_MS:
        return f"--sync-latency-ms 必须在 0..{MAX_SYNC_LATENCY_MS:g}"
    if not math.isfinite(timeout) or not 1.0 <= timeout <= MAX_TIMEOUT_S:
        return f"--timeout-s 必须在 1..{MAX_TIMEOUT_S:g}"
    if window not in ALLOWED_WINDOWS:
        return "--window 必须为 300/3600/86400"
    if getattr(args, "topology", None) not in TOPOLOGIES:
        return "--topology 无效"
    if getattr(args, "traffic", None) not in TRAFFICS:
        return "--traffic 无效"
    if getattr(args, "timing", None) not in TIMING_MODES:
        return "--timing 无效"
    return None


def _local_rss_mb():
    """Best-effort RSS MB where perf lacks /proc (Windows)."""
    if sys.platform == "win32":
        try:
            import ctypes
            from ctypes import wintypes

            class _PMC(ctypes.Structure):
                _fields_ = [
                    ("cb", wintypes.DWORD), ("PageFaultCount", wintypes.DWORD),
                    ("PeakWorkingSetSize", ctypes.c_size_t), ("WorkingSetSize", ctypes.c_size_t),
                    ("QuotaPeakPagedPoolUsage", ctypes.c_size_t), ("QuotaPagedPoolUsage", ctypes.c_size_t),
                    ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t), ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
                    ("PagefileUsage", ctypes.c_size_t), ("PeakPagefileUsage", ctypes.c_size_t),
                ]

            counters = _PMC()
            counters.cb = ctypes.sizeof(counters)
            ok = ctypes.windll.psapi.GetProcessMemoryInfo(
                ctypes.windll.kernel32.GetCurrentProcess(), ctypes.byref(counters), counters.cb
            )
            if ok and counters.WorkingSetSize > 0:
                return round(counters.WorkingSetSize / (1024.0 * 1024.0), 2)
        except Exception:
            pass
    try:
        with open("/proc/self/statm", "r", encoding="utf-8") as fh:
            parts = fh.read().split()
        pages = int(parts[1])
        if pages > 0:
            page_size = int(os.sysconf("SC_PAGE_SIZE"))
            return round(pages * page_size / (1024.0 * 1024.0), 2)
    except Exception:
        pass
    return None


# ---------------------------------------------------------------------------
# Synthetic fixture (reuses existing test fixtures where practical)
# ---------------------------------------------------------------------------


def _build_accounts(topology: str) -> list[dict]:
    if topology == "single":
        count, per, profiles = SINGLE_ACCOUNTS, SINGLE_ALIASES_PER_ACCOUNT, ("custom",)
    else:
        count, per, profiles = MULTI_ACCOUNTS, MULTI_ALIASES_PER_ACCOUNT, ACCOUNT_PROFILES
    accounts = []
    for idx in range(1, count + 1):
        profile = profiles[idx - 1]
        if profile == "custom":
            email, host, user, mbtype = f"custom@a{idx}.test", LOCAL_HOST, f"inbox@a{idx}.test", "custom"
        elif profile == "icloud":
            email, host, user, mbtype = f"owner@a{idx}.test", ICLOUD_HOST, f"owner@a{idx}.test", "icloud"
        elif profile == "relay":
            email, host, user, mbtype = "owner@icloud.com", LOCAL_HOST, f"relay@target{idx}.invalid", "relay"
        else:
            email, host, user, mbtype = f"owner@a{idx}.test", LOCAL_HOST, f"owner@a{idx}.test", "unknown"
        accounts.append({
            "id": idx, "email": email, "name": f"synthetic-{idx}", "imap_host": host,
            "imap_port": 993, "imap_username": user, "password_ciphertext": "",
            "mailbox_type": mbtype, "enabled": True, "last_sync_status": "ok",
            "profile": profile, "aliases_per_account": per,
        })
    return accounts


def _hot_alias_ids(topology: str) -> list[int]:
    return [1] if topology == "single" else [1 + i * MULTI_ALIASES_PER_ACCOUNT for i in range(MULTI_ACCOUNTS)]


def _event_alias_id(index: int, traffic: str, total: int, topology: str) -> int:
    if traffic == "hot":
        hot = _hot_alias_ids(topology)
        return hot[(index - 1) % len(hot)]
    return 1 if total <= 1 else ((index - 1) * TOTAL_ALIASES // total) + 1


class _Fixture:
    def __init__(self, topology: str, traffic: str, total: int, seed: int):
        self.accounts = _build_accounts(topology)
        self.accounts_by_id = {int(a["id"]): a for a in self.accounts}
        self.aliases = {}
        for alias_id in range(1, TOTAL_ALIASES + 1):
            acct = 1 if topology == "single" else ((alias_id - 1) // MULTI_ALIASES_PER_ACCOUNT) + 1
            self.aliases[alias_id] = {
                "id": alias_id, "account_id": acct,
                "address": f"alias{alias_id}@a{acct}.test", "enabled": True,
            }
        self.events, self.messages = [], {}
        self.events_by_alias: dict[int, int] = {}
        for index in range(1, int(total) + 1):
            alias_id = _event_alias_id(index, traffic, int(total), topology)
            alias = self.aliases[alias_id]
            acct = int(alias["account_id"])
            profile = str(self.accounts_by_id[acct]["profile"])
            self.events_by_alias[alias_id] = self.events_by_alias.get(alias_id, 0) + 1
            self.events.append({
                "id": index, "kind": "insert", "alias_id": alias_id, "message_id": index,
                "attempts": 0, "next_attempt_at": None, "processed": False,
            })
            lag = CHANNEL_LAG_MS.get(profile, 40.0) + float((index * 7 + int(seed)) % 11)
            wait = 5.0 + float((index + int(seed)) % 5)
            self.messages[(alias_id, index)] = {
                "id": index, "alias_id": alias_id, "address": alias["address"], "account_id": acct,
                "subject": "synthetic verification code",
                "from_json": json.dumps([{"name": "Synthetic", "email": "sender@example.test"}]),
                "to_json": json.dumps([{"name": "", "email": alias["address"]}]),
                "internal_date": 0, "content_path": "box/synthetic.eml",
                "content_state": "available", "otp": "000000", "created_at": 0,
                "_channel": profile, "_lag_ms": lag, "_wait_ms": wait,
            }
        self.target_alias_ids = sorted({int(ev["alias_id"]) for ev in self.events})
        self.target_account_ids = sorted({int(self.aliases[a]["account_id"]) for a in self.target_alias_ids})
        self.targets_by_account: dict[int, list[int]] = {}
        for aid in self.target_alias_ids:
            self.targets_by_account.setdefault(int(self.aliases[aid]["account_id"]), []).append(aid)

    def stamp(self, base_ns: int) -> None:
        for row in self.messages.values():
            archived = int(base_ns - int(float(row["_wait_ms"]) * 1_000_000))
            row["created_at"] = archived
            row["internal_date"] = int(archived - int(float(row["_lag_ms"]) * 1_000_000))


def _write_fixture_file(root: str) -> None:
    path = os.path.join(root, "box", "synthetic.eml")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as fh:
        fh.write(
            b"From: Synthetic <sender@example.test>\r\nTo: Synthetic <alias@example.test>\r\n"
            b"Subject: synthetic verification code\r\n\r\nSynthetic local fixture body. code 000000\r\n"
        )


class _ABConn:
    def __init__(self, pool: "_ABPool"):
        self.pool = pool

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    def cursor(self):
        return _ABCursor(self.pool)


class _ABCursor:
    """Compose existing EventsTable and _BatchPool fixtures for one pool."""

    def __init__(self, pool: "_ABPool"):
        self.pool, self._rows, self._row, self._delegate = pool, [], None, None

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    async def execute(self, sql, params=None):
        norm = " ".join(str(sql).lower().split())
        p = params if params is not None else ()
        self._delegate = None
        if "count(*)" in norm and "from mail_events" in norm and "processed = false" in norm:
            row = {"c": self.pool.pending_count()}
            if "oldest_pending_insert_ms" in norm and row["c"]:
                now_ns, oldest = time.time_ns(), None
                for ev in self.pool._table.rows.values():
                    if ev["processed"] or ev["kind"] != "insert":
                        continue
                    msg = self.pool._rows.by_pair.get((int(ev["alias_id"]), int(ev["message_id"])))
                    created = msg.get("created_at") if isinstance(msg, dict) else None
                    if type(created) is int and 0 < created <= now_ns:
                        oldest = created if oldest is None or created < oldest else oldest
                if oldest is not None:
                    row["oldest_pending_insert_ms"] = (now_ns - oldest) / 1_000_000.0
            self._rows, self._row = [row], row
            return
        if "mail_events" in norm:
            self.pool._table.execute(str(sql), params)
            self._rows = self.pool._table.result
            self._row = self._rows[0] if self._rows else None
            return
        if "max(am.message_id)" in norm:
            aid = int(p[0]) if p else 0
            mids = [mid for (a, mid) in self.pool._rows.by_pair if int(a) == aid]
            row = {"max_id": max(mids) if mids else 0}
            self._rows, self._row = [row], row
            return
        if "select distinct lower(al.address" in norm:
            aid, since = (int(p[0]) if p else 0), (int(p[1]) if len(p) > 1 else 0)
            addrs = sorted({
                str(r["address"]) for (a, mid), r in self.pool._rows.by_pair.items()
                if int(a) == aid and int(mid) > since
            })
            self._rows, self._row = [{"address": addr} for addr in addrs], None
            return
        self._delegate = self.pool._rows.connection().cursor()
        await self._delegate.execute(sql, params)

    async def executemany(self, sql, seq):
        for params in seq:
            await self.execute(sql, params)

    async def fetchone(self):
        return await self._delegate.fetchone() if self._delegate is not None else self._row

    async def fetchall(self):
        return await self._delegate.fetchall() if self._delegate is not None else list(self._rows)


class _ABPool:
    def __init__(self, fixture: _Fixture, EventsTable, BatchPool):
        self._table = EventsTable()
        for ev in fixture.events:
            self._table.add(ev["kind"], ev["alias_id"], ev["message_id"], eid=ev["id"],
                            attempts=ev["attempts"], next_attempt_at=ev["next_attempt_at"])
        self._rows = BatchPool(list(fixture.messages.values()))
        self._stats = {"pool_size": 4, "pool_available": 3, "requests_waiting": 0}

    def connection(self):
        return _ABConn(self)

    def get_stats(self):
        return dict(self._stats)

    def pending_count(self) -> int:
        return sum(1 for r in self._table.rows.values() if not r["processed"])

    def processed_count(self) -> int:
        return sum(1 for r in self._table.rows.values() if r["processed"])

    def failed_event_count(self) -> int:
        return sum(1 for r in self._table.rows.values() if int(r["attempts"]) > 0)


class _FakeHttpClient:
    """Synthetic sync endpoint; never opens a socket."""

    def __init__(self, latency_s: float):
        self.latency_s, self.post_calls, self.get_calls = max(0.0, float(latency_s)), 0, 0

    async def post(self, url, *args, **kwargs):
        self.post_calls += 1
        if self.latency_s > 0:
            await asyncio.sleep(self.latency_s)
        return SimpleNamespace(status_code=200)

    async def get(self, url, *args, **kwargs):
        self.get_calls += 1
        raise RuntimeError("synthetic fixture forbids HTTP GET")


# ---------------------------------------------------------------------------
# Worker helpers
# ---------------------------------------------------------------------------


async def _wait_watcher_idle(watcher, timeout_s: float) -> bool:
    loop = asyncio.get_running_loop()
    deadline = loop.time() + max(0.5, float(timeout_s))
    while True:
        running = [st.get("task") for st in getattr(watcher, "_sync_states", {}).values()
                   if st.get("task") is not None and not st.get("task").done()]
        if not getattr(watcher, "_pending_account_ids", set()) and not running:
            return True
        if loop.time() >= deadline:
            return False
        await asyncio.sleep(0.005)


async def _run_sse_response(response, counters: dict) -> None:
    never = asyncio.Event()

    async def fake_receive():
        await never.wait()
        return {"type": "http.disconnect"}

    async def fake_send(message):
        if message.get("type") == "http.response.body" and message.get("body"):
            text = message["body"].decode("utf-8", errors="replace")
            counters["chunks"] += 1
            counters["new_mail"] += text.count("event: new_mail\n")
            counters["calibration"] += text.count("event: mailbox_changed\n")
            counters["ready"] += text.count("event: ready\n")
            counters["revoked"] += text.count("event: revoked\n")

    scope = {
        "type": "http", "asgi": {"version": "3.0", "spec_version": "2.3"},
        "http_version": "1.1", "method": "GET", "scheme": "http", "path": "/events",
        "raw_path": b"/events", "query_string": b"", "headers": [],
        "client": ("local", 0), "server": ("local", 80),
    }
    await response(scope, fake_receive, fake_send)


async def _cleanup_sse(runs: list) -> None:
    for _response, task, _counters in runs:
        if not task.done():
            task.cancel()
    if not runs:
        return
    await asyncio.gather(*(task for _r, task, _c in runs), return_exceptions=True)
    for response, _task, _counters in runs:
        aclose = getattr(getattr(response, "body_iterator", None), "aclose", None)
        if callable(aclose):
            try:
                await aclose()
            except Exception:
                pass


async def _wait_for_delivery(
    runs: list, hub, traffic: str, expected_events: int, timeout_s: float,
    expected_by_alias: dict[int, int] | None = None,
):
    """Wait for actual SSE frames, not just DB-confirmed processed rows."""
    loop = asyncio.get_running_loop()
    deadline = loop.time() + max(0.1, float(timeout_s))
    last_sig = stable_since = None

    def _counts():
        new_mail = sum(int(c["new_mail"]) for _r, _t, c in runs)
        calib = sum(int(c["calibration"]) for _r, _t, c in runs)
        ready = sum(int(c["ready"]) for _r, _t, c in runs)
        by_alias = {}
        for _r, _t, c in runs:
            aid = int(c.get("alias_id", 0))
            by_alias[aid] = (int(c["new_mail"]), int(c["calibration"]))
        return new_mail, calib, ready, by_alias

    def _complete(new_mail, calib, ready, by_alias, queues_empty) -> bool:
        if ready < len(runs) or not queues_empty:
            return False
        if expected_by_alias is not None and set(by_alias) != set(expected_by_alias):
            return False
        if traffic == "normal":
            if new_mail != expected_events or calib != 0:
                return False
            if expected_by_alias is None:
                return True
            return all(
                by_alias[aid][0] == int(expected) and by_alias[aid][1] == 0
                for aid, expected in expected_by_alias.items()
            )
        if not runs:
            return False
        for aid, (nm, cal) in by_alias.items():
            expected = int(expected_by_alias[aid]) if expected_by_alias is not None else None
            if nm + cal <= 0:
                return False
            if expected is not None and (nm > expected or (nm < expected and cal <= 0)):
                return False
        return True

    while True:
        new_mail, calib, ready, by_alias = _counts()
        queues_empty = all(q.empty() for q in getattr(hub, "queues", ()))
        if _complete(new_mail, calib, ready, by_alias, queues_empty):
            if traffic == "normal":
                return True, None, new_mail, calib
            sig = (new_mail, calib)
            if sig == last_sig:
                if stable_since is None:
                    stable_since = loop.time()
                elif loop.time() - stable_since >= 0.02:
                    return True, None, new_mail, calib
            else:
                last_sig, stable_since = sig, loop.time()
        else:
            last_sig = stable_since = None
        if loop.time() >= deadline:
            new_mail, calib, ready, by_alias = _counts()
            incomplete = not _complete(new_mail, calib, ready, by_alias, queues_empty)
            return False, ("DeliveryIncomplete" if incomplete else "DeliveryTimeout"), new_mail, calib
        await asyncio.sleep(0.005)


# ---------------------------------------------------------------------------
# Contract extraction
# ---------------------------------------------------------------------------


def _extract_metrics(raw) -> tuple[dict, int]:
    if not isinstance(raw, dict):
        return {}, 1
    out, errors = {}, 0
    for name in REPORT_METRICS:
        if name not in raw:
            continue
        summary = raw.get(name)
        if not isinstance(summary, dict):
            errors += 1
            continue
        item, valid = {}, True
        for key in ("count", "p50", "p95", "p99"):
            value = summary.get(key)
            if not _is_number(value) or (key == "count" and value < 0):
                valid = False
                break
            item[key] = int(value) if key == "count" else round(float(value), 2)
        if valid:
            out[name] = item
        else:
            errors += 1
    return out, errors


def _extract_delivery(raw) -> tuple[dict | None, int]:
    if raw is None:
        return None, 0
    if not isinstance(raw, dict):
        return None, 1
    errors, enabled = 0, raw.get("enabled")
    if not isinstance(enabled, bool):
        errors, enabled = errors + 1, None
    counts = {}
    for key in ("processed", "failed", "retried", "sampled"):
        value = raw.get(key)
        if isinstance(value, bool) or not isinstance(value, int) or value < 0:
            errors, counts[key] = errors + 1, None
        else:
            counts[key] = value
    slow_in = raw.get("slow")
    if not isinstance(slow_in, list):
        errors, slow_in = errors + 1, []
    slow_rows = []
    for row in slow_in:
        if not isinstance(row, dict):
            errors += 1
            continue
        at_ms, stage, ms, channel = row.get("at_ms"), row.get("stage"), row.get("ms"), row.get("channel")
        valid = (
            isinstance(at_ms, int) and not isinstance(at_ms, bool) and at_ms >= 0
            and isinstance(stage, str) and stage in ALLOWED_SLOW_STAGES
            and _is_number(ms) and float(ms) >= 0.0
            and isinstance(channel, str) and channel in ALLOWED_CHANNELS
        )
        if not valid:
            errors += 1
            continue
        slow_rows.append({"at_ms": at_ms, "stage": stage, "ms": round(float(ms), 2), "channel": channel})
    return {"enabled": enabled, **counts, "slow": slow_rows}, errors


def _extract_resources(raw) -> tuple[dict, int]:
    if not isinstance(raw, dict):
        return {}, 1
    return {k: raw[k] for k in RESOURCE_KEYS if k in raw and _is_number(raw.get(k))}, 0


# ---------------------------------------------------------------------------
# Worker (one child process, one timing switch, one scenario)
# ---------------------------------------------------------------------------


async def _worker_async(cfg):
    tmp = tempfile.mkdtemp(prefix="perf-delivery-ab-")
    os.environ["MAIL_ARCHIVE_DIR"] = tmp
    os.environ["MAIL_DELIVERY_TIMING"] = str(cfg.timing)
    try:
        root, tests_dir = Path(__file__).resolve().parents[1], Path(__file__).resolve().parent
        for p in (str(root), str(tests_dir)):
            if p not in sys.path:
                sys.path.insert(0, p)
        from fastapi import FastAPI
        import httpx
        from app import live_mail, mail_events, perf
        from app import main as main_mod
        from app.idle_watcher import EventHub, MaddyIdleWatcher, _delivery_channel
        from test_mail_events import EventsTable
        from test_live_mail import _BatchPool, _FakeReads, _StreamRequest

        main_mod.MAIL_ARCHIVE_DIR = tmp
        live_mail.MAIL_ARCHIVE_DIR = tmp
        perf.reset_metrics()
        fixture = _Fixture(cfg.topology, cfg.traffic, int(cfg.events), int(cfg.seed))
        _write_fixture_file(tmp)
        pool = _ABPool(fixture, EventsTable, _BatchPool)
        channels = {}
        for acct in fixture.accounts:
            try:
                channel = _delivery_channel(str(acct["email"]), str(acct["imap_host"]),
                                            str(acct["imap_username"]), LOCAL_HOST)
            except Exception:
                channel = "unknown"
            channels[int(acct["id"])] = channel if channel in ALLOWED_CHANNELS else "unknown"

        http_client = _FakeHttpClient(float(cfg.sync_latency_ms) / 1000.0)
        event_hub = EventHub(max_clients=32, max_per_alias=20)
        watcher = MaddyIdleWatcher(
            imap_host=LOCAL_HOST, imap_port=993, imap_sni=LOCAL_HOST,
            imap_user="inbox@a1.test", imap_password="synthetic-local", master_key=None,
            uapi_base_url="http://local.invalid", uapi_public_host="mail.test.invalid",
            uapi_admin_user="synthetic", uapi_admin_password="synthetic-local",
            pg_pool=pool, http_client=http_client, event_hub=event_hub, debounce_ms=0,
            sync_concurrency=max(1, int(cfg.sync_concurrency)), discover_interval_s=60.0,
            publish_new_mail=False,
        )
        watcher._session_cookie, watcher._session_csrf = "synthetic=1", "synthetic"
        watcher._delivery_channels = dict(channels)

        app = FastAPI()

        class _TrackedHub(live_mail.LiveMailHub):
            def __init__(self, **kwargs):
                super().__init__(**kwargs)
                self.queues = []

            def subscribe(self, alias_id):
                q = super().subscribe(alias_id)
                self.queues.append(q)
                return q

        live_hub = _TrackedHub(
            max_clients=max(32, len(fixture.target_alias_ids) + 16), max_per_alias=20
        )
        app.state.live_mail_hub = live_hub
        app.state.event_hub = event_hub
        app.state.live_mail_active = True
        app.state.reads = _FakeReads()
        app.state.idle_watcher = watcher
        app.state.pg_pool = pool
        app.state.mail_stats = None
        app.state.master_key = None
        perf.install_metrics(app, "/local-perf", lambda: None, lambda: None)

        baseline_res = perf.collect_resources(app)
        baseline_cpu = baseline_res.get("process_cpu_s")
        if not _is_number(baseline_cpu):
            baseline_cpu = time.process_time()
        baseline_res_rss, baseline_local_rss = baseline_res.get("rss_mb"), _local_rss_mb()
        errors, error_types = 0, {}

        def note_error(kind: str) -> None:
            nonlocal errors
            errors += 1
            error_types[kind] = error_types.get(kind, 0) + 1

        sse_runs: list = []
        try:
            # Stage 1: real MaddyIdleWatcher enqueue/sync path (fake HTTP/PG).
            sync_start = time.perf_counter()
            idle_timeout = min(30.0, max(2.0, float(cfg.timeout_s) / 4.0))
            for round_idx in range(int(cfg.sync_rounds)):
                for acct in fixture.accounts:
                    aid = int(acct["id"])
                    targets = fixture.targets_by_account.get(aid, [])
                    hint = targets[round_idx % len(targets)] if targets else None
                    addrs = [str(fixture.aliases[hint]["address"])] if hint is not None else []
                    watcher._enqueue_accounts([aid], addrs)
                if not await _wait_watcher_idle(watcher, idle_timeout):
                    note_error("TimeoutError")
                    break
            sync_wall_s = time.perf_counter() - sync_start
            sync_requests = int(http_client.post_calls)
            sync_batches, sync_failures = int(watcher.sync_batches), int(watcher.sync_failures)
            if sync_failures:
                note_error("SyncFailure")
            try:
                await watcher.stop()
            except Exception:
                pass

            # Stage 2: real mail_events drain + live_mail batch/SSE handling.
            stream_request = _StreamRequest(app.state)

            async def auth_true():
                return True

            for alias_id in fixture.target_alias_ids:
                counters = {
                    "alias_id": int(alias_id), "new_mail": 0, "calibration": 0,
                    "ready": 0, "revoked": 0, "chunks": 0,
                }
                response = live_mail.single_mailbox_stream(
                    stream_request, fixture.aliases[alias_id], auth_true,
                    heartbeat_s=3600.0, auth_recheck_s=3600.0, include_server_timing=True,
                )
                task = asyncio.create_task(_run_sse_response(response, counters))
                sse_runs.append((response, task, counters))

            changes = {"count": 0}
            handle = live_mail.build_event_handle(
                app, pool, on_change=lambda _aid: changes.__setitem__("count", changes["count"] + 1)
            )
            fixture.stamp(time.time_ns())
            event_start = time.perf_counter()
            await mail_events._drain_events(pool, handle, asyncio.Event())
            wait_s = min(15.0, max(2.0, float(cfg.timeout_s) * 0.1))
            delivery_ok, delivery_reason, sse_frames, sse_calib = await _wait_for_delivery(
                sse_runs, live_hub, cfg.traffic, len(fixture.events), wait_s,
                fixture.events_by_alias,
            )
            event_wall_s = time.perf_counter() - event_start
            sse_revoked = sum(c["revoked"] for _r, _t, c in sse_runs)
            sse_streams = len(sse_runs)
            await _cleanup_sse(sse_runs)
            sse_runs = []

            events_total = len(fixture.events)
            events_processed, events_pending = pool.processed_count(), pool.pending_count()
            events_with_attempts = pool.failed_event_count()
            processing_ok = events_processed == events_total and events_pending == 0
            if not processing_ok:
                note_error("ProcessingIncomplete")
            if events_with_attempts:
                note_error("EventRetry")
            if sse_revoked:
                note_error("SseRevoked")
            if not delivery_ok:
                note_error(delivery_reason or "DeliveryTimeout")
            delivery_verified = bool(delivery_ok and processing_ok and sse_revoked == 0)
            delivery_error = None
            if not delivery_ok:
                delivery_error = delivery_reason or "DeliveryTimeout"
            elif sse_revoked:
                delivery_error = "SseRevoked"
            elif not processing_ok:
                delivery_error = "ProcessingIncomplete"

            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app), base_url="http://perf.test"
            ) as client:
                response = await client.get("/local-perf/performance", params={"window": int(cfg.window)})
            if response.status_code != 200:
                raise RuntimeError("performance endpoint non-200")
            payload = response.json()
            if not isinstance(payload, dict):
                raise RuntimeError("performance payload invalid")

            metrics, metric_errors = _extract_metrics(payload.get("metrics"))
            delivery, delivery_errors = _extract_delivery(payload.get("delivery"))
            resources, resource_errors = _extract_resources(payload.get("resources"))
            contract_errors = metric_errors + delivery_errors + resource_errors
            for name in BASELINE_SERVER_METRICS:
                summary = metrics.get(name)
                if not isinstance(summary, dict) or int(summary.get("count") or 0) <= 0:
                    contract_errors += 1
            timing_enabled = str(cfg.timing) == "1"
            if delivery is None:
                if timing_enabled:
                    contract_errors += 1
            elif isinstance(delivery.get("enabled"), bool) and delivery["enabled"] is not timing_enabled:
                contract_errors += 1
            elif timing_enabled and all(
                isinstance(delivery.get(k), int) and not isinstance(delivery.get(k), bool)
                for k in ("processed", "failed", "retried", "sampled")
            ):
                if (
                    delivery["failed"] != 0
                    or delivery["retried"] != 0
                    or delivery["processed"] < events_total
                ):
                    contract_errors += 1

            final_cpu = resources.get("process_cpu_s")
            if not _is_number(final_cpu):
                final_cpu = time.process_time()
            cpu_delta = (
                round(float(final_cpu) - float(baseline_cpu), 4)
                if _is_number(final_cpu) and _is_number(baseline_cpu) else None
            )
            final_res_rss, final_local_rss = resources.get("rss_mb"), _local_rss_mb()
            if _is_number(baseline_res_rss) and _is_number(final_res_rss):
                baseline_rss, final_rss, rss_source = float(baseline_res_rss), float(final_res_rss), "resources.rss_mb"
            elif _is_number(baseline_local_rss) and _is_number(final_local_rss):
                baseline_rss, final_rss, rss_source = float(baseline_local_rss), float(final_local_rss), "local_process_rss"
            else:
                baseline_rss = final_rss = rss_source = None
            rss_delta = round(final_rss - baseline_rss, 2) if baseline_rss is not None and final_rss is not None else None

            total_wall_s = sync_wall_s + event_wall_s
            throughput = events_processed / event_wall_s if event_wall_s > 0 else None
            sync_rate = sync_requests / sync_wall_s if sync_wall_s > 0 else None
            ok = errors == 0 and contract_errors == 0
            return {
                "ok": ok, "timing": str(cfg.timing), "topology": cfg.topology, "traffic": cfg.traffic,
                "target_accounts": len(fixture.target_account_ids),
                "target_aliases": len(fixture.target_alias_ids), "sse_streams": sse_streams,
                "events_total": events_total, "events_processed": events_processed,
                "events_pending": events_pending, "events_with_attempts": events_with_attempts,
                "sse_new_mail_frames": sse_frames, "sse_calibration_frames": sse_calib,
                "sse_revoked_frames": sse_revoked, "delivery_verified": delivery_verified,
                "delivery_error": delivery_error, "sync_requests": sync_requests,
                "sync_batches": sync_batches, "sync_failures": sync_failures,
                "errors": errors, "error_types": error_types, "contract_errors": contract_errors,
                "wall_s": round(total_wall_s, 4), "sync_wall_s": round(sync_wall_s, 4),
                "event_wall_s": round(event_wall_s, 4),
                "throughput_events_per_s": round(throughput, 2) if _is_number(throughput) else None,
                "sync_requests_per_s": round(sync_rate, 2) if _is_number(sync_rate) else None,
                "baseline_cpu_s": round(float(baseline_cpu), 4), "final_cpu_s": round(float(final_cpu), 4),
                "cpu_delta_s": cpu_delta,
                "baseline_rss_mb": round(baseline_rss, 2) if baseline_rss is not None else None,
                "final_rss_mb": round(final_rss, 2) if final_rss is not None else None,
                "rss_delta_mb": rss_delta, "rss_source": rss_source,
                "metrics": metrics, "delivery": delivery, "resources": resources,
            }
        finally:
            await _cleanup_sse(sse_runs)
            try:
                await watcher.stop()
            except Exception:
                pass
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def _worker_entry(args) -> int:
    os.environ["MAIL_DELIVERY_TIMING"] = str(args.timing)
    try:
        result = asyncio.run(_worker_async(args))
    except Exception as exc:
        result = {
            "ok": False, "timing": str(args.timing), "topology": args.topology,
            "traffic": args.traffic, "events_total": int(args.events),
            "errors": 1, "error_types": {type(exc).__name__: 1},
        }
    try:
        sys.stdout.write(json.dumps(result, ensure_ascii=True, sort_keys=True) + "\n")
        sys.stdout.flush()
    except Exception:
        pass
    return 0 if result.get("ok") else 1


# ---------------------------------------------------------------------------
# Parent orchestration / report
# ---------------------------------------------------------------------------


def _child_env() -> dict[str, str]:
    env: dict[str, str] = {}
    drop_prefixes = (
        "PG", "DATABASE", "UAPI_", "MADDY_", "SMTP", "IMAP", "MAIL_", "MASTER_KEY",
        "AWS_", "AZURE_", "GOOGLE_", "OPENAI_", "ANTHROPIC_", "HTTP_PROXY",
        "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "REQUESTS_CA_BUNDLE", "SSL_CERT_FILE",
    )
    for key, value in os.environ.items():
        upper = key.upper()
        if upper == "PERF_TEST_DSN" or any(upper.startswith(p) for p in drop_prefixes):
            continue
        if any(token in upper for token in ("SECRET", "TOKEN", "PASSWORD", "COOKIE", "API_KEY")):
            continue
        env[key] = value
    env.update({
        "MAIL_DELIVERY_TIMING": "0", "IDLE_ADAPTIVE_SYNC": "0",
        "PYTHONIOENCODING": "utf-8", "PYTHONDONTWRITEBYTECODE": "1",
    })
    return env


def _invoke_worker(cmd, env, timeout_s, timing, topology, traffic, events_total) -> dict:
    base = {"timing": timing, "topology": topology, "traffic": traffic, "events_total": events_total}
    try:
        proc = subprocess.run(cmd, env=env, capture_output=True, text=True, encoding="utf-8",
                              errors="replace", timeout=timeout_s)
    except subprocess.TimeoutExpired:
        return {**base, "ok": False, "errors": 1, "error_types": {"TimeoutExpired": 1}}
    except Exception as exc:
        return {**base, "ok": False, "errors": 1, "error_types": {type(exc).__name__: 1}}
    lines = [line for line in (proc.stdout or "").splitlines() if line.strip()]
    if not lines:
        return {**base, "ok": False, "errors": 1, "error_types": {"WorkerNoOutput": 1}}
    try:
        data = json.loads(lines[-1])
    except Exception:
        return {**base, "ok": False, "errors": 1, "error_types": {"WorkerOutputError": 1}}
    if not isinstance(data, dict):
        return {**base, "ok": False, "errors": 1, "error_types": {"WorkerOutputError": 1}}
    for k, v in base.items():
        data.setdefault(k, v)
    if data.get("ok") and (
        proc.returncode != 0 or int(data.get("errors") or 0) > 0
        or int(data.get("contract_errors") or 0) > 0
    ):
        data["ok"] = False
        if proc.returncode != 0:
            data["errors"] = int(data.get("errors") or 0) + 1
            et = data.get("error_types") if isinstance(data.get("error_types"), dict) else {}
            et["WorkerExitError"] = int(et.get("WorkerExitError") or 0) + 1
            data["error_types"] = et
    return data


def _fmt_num(value, unit: str = "", digits: int = 2) -> str:
    return f"{float(value):.{digits}f}{unit}" if _is_number(value) else NO_SAMPLE


def _fmt_int(value) -> str:
    return str(int(value)) if _is_number(value) else NO_SAMPLE


def _fmt_metric(summary) -> str:
    if not isinstance(summary, dict):
        return NO_SAMPLE
    count = summary.get("count")
    vals = [summary.get(k) for k in ("p50", "p95", "p99")]
    if not _is_number(count) or count <= 0 or any(not _is_number(v) for v in vals):
        return NO_SAMPLE
    return f"n={int(count)} P50={float(vals[0]):.2f} P95={float(vals[1]):.2f} P99={float(vals[2]):.2f}"


def _metric_for(run: dict, name: str):
    metrics = run.get("metrics")
    return metrics.get(name) if isinstance(metrics, dict) else None


def _scenario_label(topology: str, traffic: str) -> str:
    if topology == "single":
        pool = "1 主号（地址池 1000）"
        mode = (
            "热点：仅 1 个热点地址（地址池其余地址无事件，非 1000 地址活跃）"
            if traffic == "hot" else "普通：事件分散到实际目标地址"
        )
    else:
        pool = "5 主号（每主号 200 地址，共 1000）"
        mode = (
            "热点：每个主号 1 个热点地址（默认共 5 个热点地址）"
            if traffic == "hot" else "普通：事件分散到实际目标地址"
        )
    return f"{pool} / {mode}"


def _print_run_summary(timing: str, run: dict) -> None:
    status = "成功" if run.get("ok") else "失败"
    out = [f"[MAIL_DELIVERY_TIMING={timing}] 状态={status}"]
    if not run.get("ok"):
        out.append(
            f"  失败信息: 错误类型={run.get('error_types') or '未知'} "
            f"错误数={run.get('errors', 1)} 契约告警={run.get('contract_errors', 0)}"
        )
    out.append(
        f"  处理: 事件={_fmt_int(run.get('events_total'))} "
        f"已入库确认={_fmt_int(run.get('events_processed'))} "
        f"未处理={_fmt_int(run.get('events_pending'))} "
        f"有重试记录={_fmt_int(run.get('events_with_attempts'))} "
        f"同步请求={_fmt_int(run.get('sync_requests'))} "
        f"同步批次={_fmt_int(run.get('sync_batches'))}"
    )
    verified = "通过" if run.get("delivery_verified") is True else "未通过"
    err_suffix = f"({run.get('delivery_error')})" if run.get("delivery_error") else ""
    out.append(
        f"  目标与SSE: 目标主号={_fmt_int(run.get('target_accounts'))} "
        f"目标地址={_fmt_int(run.get('target_aliases'))} "
        f"SSE流={_fmt_int(run.get('sse_streams'))} "
        f"逐帧new_mail={_fmt_int(run.get('sse_new_mail_frames'))} "
        f"校准帧mailbox_changed={_fmt_int(run.get('sse_calibration_frames'))} "
        f"撤销帧={_fmt_int(run.get('sse_revoked_frames'))} 送达校验={verified}{err_suffix}"
    )
    out.append(
        f"  吞吐: 事件={_fmt_num(run.get('throughput_events_per_s'), '/s')} "
        f"同步请求={_fmt_num(run.get('sync_requests_per_s'), '/s')} "
        f"耗时: 总={_fmt_num(run.get('wall_s'), 's', 3)} "
        f"(同步={_fmt_num(run.get('sync_wall_s'), 's', 3)} "
        f"事件={_fmt_num(run.get('event_wall_s'), 's', 3)})"
    )
    out.append(
        f"  错误: 错误数={run.get('errors')} 类型={run.get('error_types') or {}} "
        f"契约告警={run.get('contract_errors', 0)}"
    )
    out.append(
        f"  CPU: 基线={_fmt_num(run.get('baseline_cpu_s'), 's', 3)} "
        f"结束={_fmt_num(run.get('final_cpu_s'), 's', 3)} "
        f"变化={_fmt_num(run.get('cpu_delta_s'), 's', 3)}"
    )
    rss_note = " (本地进程RSS补充读取)" if run.get("rss_source") == "local_process_rss" else ""
    out.append(
        f"  内存(RSS){rss_note}: 基线={_fmt_num(run.get('baseline_rss_mb'), 'MB', 2)} "
        f"结束={_fmt_num(run.get('final_rss_mb'), 'MB', 2)} "
        f"变化={_fmt_num(run.get('rss_delta_mb'), 'MB', 2)}"
    )
    delivery = run.get("delivery")
    if isinstance(delivery, dict):
        slow = delivery.get("slow") if isinstance(delivery.get("slow"), list) else []
        out.append(
            f"  delivery: enabled={delivery.get('enabled')} "
            f"processed={_fmt_int(delivery.get('processed'))} "
            f"failed={_fmt_int(delivery.get('failed'))} "
            f"retried={_fmt_int(delivery.get('retried'))} "
            f"sampled={_fmt_int(delivery.get('sampled'))} slow={len(slow)}"
        )
        for row in slow[:3]:
            if isinstance(row, dict):
                out.append(
                    f"    slow: stage={row.get('stage')} channel={row.get('channel')} "
                    f"ms={_fmt_num(row.get('ms'), '', 2)} at_ms={row.get('at_ms')}"
                )
    else:
        out.append(f"  delivery: {NO_SAMPLE}")
    print("\n".join(out))


def _print_report(results: dict, env_info: dict) -> None:
    print("=== 隔离本地投递计时 A/B 对照（仅手工运行；隔离阶段开销，非生产压测/端到端） ===")
    print(
        f"环境: Python {env_info['python']} | {env_info['platform']} | "
        f"CPU逻辑核={env_info['cpu_count']} | 事件数={env_info['events']} | "
        f"seed={env_info['seed']} | window={env_info['window_s']}s"
    )
    print(
        f"同步模拟: rounds={env_info['sync_rounds']} latency_ms={env_info['sync_latency_ms']} "
        f"concurrency={env_info['sync_concurrency']}"
    )
    print("说明: 仅覆盖本地合成阶段；单地址热点不代表 1000 地址活跃负载；"
          "archive_lag/event_wait/mail_to_dispatch/mail_to_island 为估算；"
          "缺失指标显示 暂无样本；不可将不同分位数相加。")
    print("计量: 既有处理延迟指标(otp/event_prepare/sse_*)在 TIMING=0/1 均采集；"
          "新增投递指标仅 TIMING=1 采集。")
    for topology in TOPOLOGIES:
        for traffic in TRAFFICS:
            print(f"\n--- 场景: {_scenario_label(topology, traffic)} ---")
            r0 = results.get((topology, traffic, "0"), {"ok": False, "errors": 1, "error_types": {"MissingRun": 1}})
            r1 = results.get((topology, traffic, "1"), {"ok": False, "errors": 1, "error_types": {"MissingRun": 1}})
            _print_run_summary("0", r0)
            _print_run_summary("1", r1)
            print("  指标对照 (n=count; P50/P95/P99 单位 ms):")
            print(f"  {'指标':<32} {'TIMING=0':<46} {'TIMING=1':<46}")
            for name in REPORT_METRICS:
                print(f"  {name:<32} {_fmt_metric(_metric_for(r0, name)):<46} "
                      f"{_fmt_metric(_metric_for(r1, name)):<46}")
    print("\n=== 覆盖范围 / 限制 / 环境说明 ===")
    for note in COVERAGE_NOTES:
        print(f"- {note}")


def _write_json_new(path_str: str, payload: dict) -> bool:
    target = Path(path_str)
    if target.exists():
        print("拒绝写入：--json-out 目标已存在，禁止覆盖原文件。", file=sys.stderr)
        return False
    try:
        with target.open("x", encoding="utf-8") as fh:
            json.dump(payload, fh, ensure_ascii=False, indent=2)
            fh.write("\n")
    except FileExistsError:
        print("拒绝写入：--json-out 目标已存在，禁止覆盖原文件。", file=sys.stderr)
        return False
    except Exception as exc:
        print(f"JSON 报告写入失败: {type(exc).__name__}", file=sys.stderr)
        return False
    return True


def _run_ab(args) -> int:
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    if args.json_out and Path(args.json_out).exists():
        print("拒绝写入：--json-out 目标已存在，禁止覆盖原文件。", file=sys.stderr)
        return 1
    script, base_env = str(Path(__file__).resolve()), _child_env()
    results, failures = {}, 0
    for topology in TOPOLOGIES:
        for traffic in TRAFFICS:
            for timing in TIMING_MODES:
                env = dict(base_env, MAIL_DELIVERY_TIMING=timing)
                cmd = [
                    sys.executable, script, "--run", "--_worker", "--timing", timing,
                    "--topology", topology, "--traffic", traffic,
                    "--events", str(int(args.events)), "--seed", str(int(args.seed)),
                    "--sync-rounds", str(int(args.sync_rounds)),
                    "--sync-latency-ms", str(float(args.sync_latency_ms)),
                    "--sync-concurrency", str(int(args.sync_concurrency)),
                    "--window", str(int(args.window)), "--timeout-s", str(float(args.timeout_s)),
                ]
                result = _invoke_worker(cmd, env, float(args.timeout_s) + 30.0,
                                        timing, topology, traffic, int(args.events))
                results[(topology, traffic, timing)] = result
                if not result.get("ok"):
                    failures += 1
    env_info = {
        "python": platform.python_version(),
        "platform": f"{platform.system()} {platform.release()} ({platform.machine()})",
        "cpu_count": os.cpu_count(), "events": int(args.events), "seed": int(args.seed),
        "window_s": int(args.window), "sync_rounds": int(args.sync_rounds),
        "sync_latency_ms": float(args.sync_latency_ms),
        "sync_concurrency": int(args.sync_concurrency),
    }
    _print_report(results, env_info)
    total_errors = sum(int(r.get("errors") or 0) for r in results.values())
    total_contract = sum(int(r.get("contract_errors") or 0) for r in results.values())
    if args.json_out:
        payload = {"environment": env_info, "runs": list(results.values()), "notes": list(COVERAGE_NOTES)}
        if not _write_json_new(args.json_out, payload):
            return 1
        print("\nJSON 报告已写入（仅聚合数据）。")
    return 0 if failures == 0 and total_errors == 0 and total_contract == 0 else 1


def _build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="隔离本地投递计时 A/B 工具（默认不执行；仅显式 --run 后启动）")
    p.add_argument("--run", action="store_true", help="显式确认运行隔离本地合成 A/B 对照（默认安全不运行）")
    p.add_argument("--events", type=int, default=1000, help=f"每个场景合成事件数（默认 1000；上限 {MAX_EVENTS}）")
    p.add_argument("--seed", type=int, default=20261228, help="合成输入种子（A/B 使用相同输入）")
    p.add_argument("--sync-rounds", type=int, default=20, help=f"IDLE 同步轮数（默认 20；上限 {MAX_SYNC_ROUNDS}）")
    p.add_argument("--sync-latency-ms", type=float, default=10.0,
                   help=f"合成同步 HTTP 响应延迟(ms，默认 10；上限 {MAX_SYNC_LATENCY_MS:g})")
    p.add_argument("--sync-concurrency", type=int, default=1,
                   help=f"合成同步槽并发数（默认 1；上限 {MAX_SYNC_CONCURRENCY}）")
    p.add_argument("--window", type=int, default=300, choices=ALLOWED_WINDOWS, help="GET performance window（默认 300）")
    p.add_argument("--timeout-s", type=float, default=180.0,
                   help=f"单个子进程/阶段超时上限(秒，默认 180；上限 {MAX_TIMEOUT_S:g})")
    p.add_argument("--json-out", default="", help="可选：写入不存在的聚合 JSON 文件（禁止覆盖已有文件）")
    p.add_argument("--_worker", action="store_true", help=argparse.SUPPRESS)
    p.add_argument("--timing", choices=TIMING_MODES, default="0", help=argparse.SUPPRESS)
    p.add_argument("--topology", choices=TOPOLOGIES, default="single", help=argparse.SUPPRESS)
    p.add_argument("--traffic", choices=TRAFFICS, default="normal", help=argparse.SUPPRESS)
    return p


def main(argv=None) -> int:
    parser = _build_parser()
    args = parser.parse_args(argv)
    if getattr(args, "_worker", False):
        if not args.run:
            print("未执行：需要显式 --run。", file=sys.stderr)
            return 2
        err = _validate_limits(args)
        if err:
            print(f"参数拒绝：{err}", file=sys.stderr)
            return 2
        return _worker_entry(args)
    if not args.run:
        print("未执行：该工具默认安全，仅在显式传入 --run 后才会启动隔离的本地合成 A/B 对照。", file=sys.stderr)
        parser.print_help(sys.stderr)
        return 2
    err = _validate_limits(args)
    if err:
        parser.error(err)
    return _run_ab(args)


if __name__ == "__main__":
    raise SystemExit(main())

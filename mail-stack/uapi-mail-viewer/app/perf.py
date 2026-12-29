from array import array
from collections import deque
import asyncio
import json
import math
import os
import random
import re
import shutil
import sys
import threading
import time
from typing import Any, Callable

from fastapi import Depends, FastAPI, HTTPException, Query, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ValidationError, field_validator

ALLOWED_WINDOWS: tuple[int, ...] = (300, 3600, 86400)
DEFAULT_WINDOW = 300

_DELIVERY_CLIENT_NAMES = frozenset({
    "island_fetch_ms",
    "island_render_ms",
    "island_ready_ms",
    "mail_to_island_ms",
})
_ARCHIVE_BY_CHANNEL = {
    channel: f"server.archive_{channel}_ms"
    for channel in ("custom", "icloud", "relay", "unknown")
}
_DELIVERY_STAGES = frozenset({
    "server.idle_wait_ms",
    "server.sync_request_ms",
    "server.archive_lag_ms",
    "server.event_wait_ms",
    "server.event_dispatch_ms",
    "server.mail_to_dispatch_ms",
})
_DELIVERY_METRICS = _DELIVERY_STAGES.union(
    _ARCHIVE_BY_CHANNEL.values(), (f"client.{name}" for name in _DELIVERY_CLIENT_NAMES)
)
_SLOW_MS = 1000.0
_SAMPLE_RATE = 0.05
_MAX_DIAGNOSTICS = 200


def delivery_enabled() -> bool:
    return os.environ.get("MAIL_DELIVERY_TIMING", "1").strip() != "0"


CLIENT_METRIC_NAMES: frozenset[str] = _DELIVERY_CLIENT_NAMES.union({
    "list_ms",
    "detail_ms",
    "cached_ms",
    "sse_transit_ms",
    "sse_render_ms",
    "sse_clock_rtt_ms",
})

# Strict metric name format: prevents emails, URLs, query params, or message content.
METRIC_NAME_RE = re.compile(r"^[a-z][a-z0-9_.:-]{0,63}$")

MAX_CLIENT_MS = 600_000.0
MAX_RECORD_MS = 3_600_000.0
_MAX_CLIENT_MS_INT = int(MAX_CLIENT_MS)
_MAX_BACKLOG_MS = 30 * 24 * 60 * 60 * 1000
_BACKLOG_METRICS = frozenset({
    "server.mail_to_dispatch_ms",
    "server.archive_lag_ms",
    "server.event_wait_ms",
    *_ARCHIVE_BY_CHANNEL.values(),
})
MAX_POST_BODY_BYTES = 4096
MAX_BATCH_SAMPLES = 16
_MAX_JSON_INT_DIGITS = 24
DEFAULT_MAX_SERIES = 64
DEFAULT_MAX_SAMPLES_PER_BUCKET = 64


def _reject_non_finite_json(token: str) -> Any:
    raise ValueError(f"non-finite JSON constant: {token}")


def _parse_bounded_json_int(raw: str) -> int:
    digits = raw[1:] if raw.startswith("-") else raw
    if len(digits) > _MAX_JSON_INT_DIGITS:
        raise ValueError("integer literal too large")
    return int(raw)


async def _read_bounded_body(request: Request, max_bytes: int) -> bytes:
    cl_header = request.headers.get("content-length")
    if cl_header is not None:
        try:
            content_length = int(cl_header.strip())
        except ValueError:
            raise HTTPException(status_code=400, detail="invalid content-length")
        if content_length < 0:
            raise HTTPException(status_code=400, detail="invalid content-length")
        if content_length > max_bytes:
            raise HTTPException(status_code=413, detail="metric payload too large")

    buf = bytearray()
    async for chunk in request.stream():
        if not chunk:
            continue
        if len(buf) + len(chunk) > max_bytes:
            raise HTTPException(status_code=413, detail="metric payload too large")
        buf.extend(chunk)
    return bytes(buf)

# (window_seconds, bucket_step_seconds)
_WINDOW_BUCKET_SPECS: dict[int, int] = {
    300: 5,       # 60 buckets x 5s (+2 boundary slots)
    3600: 60,     # 60 buckets x 60s (+2 boundary slots)
    86400: 1800,  # 48 buckets x 30m (+2 boundary slots)
}

_TREND_NAMES = frozenset({
    "server.archive_lag_ms",
    "server.event_wait_ms",
    "server.event_dispatch_ms",
    "client.island_ready_ms",
    "client.mail_to_island_ms",
})
_BucketCopy = tuple[int, int, array]

_PROCESS_START_MONOTONIC = time.monotonic()

_IDLE_NUMERIC_FIELDS: tuple[tuple[str, str, bool], ...] = (
    ("connected_mailboxes", "idle_connected_mailboxes", True),
    ("total_mailboxes", "idle_total_mailboxes", True),
    ("push_count", "idle_push_count", True),
    ("sync_failures", "idle_sync_failures", True),
    ("retrying_accounts", "idle_retrying_accounts", True),
    ("last_sync_ms", "idle_last_sync_ms", False),
    ("coalesced_events", "idle_coalesced_events", True),
    ("sync_batches", "idle_sync_batches", True),
    ("sync_calls", "idle_sync_calls", True),
)

_PG_POOL_NUMERIC_FIELDS: tuple[tuple[str, str], ...] = (
    ("pool_size", "pg_pool_size"),
    ("pool_available", "pg_pool_available"),
    ("requests_waiting", "pg_requests_waiting"),
)

_PENDING_EVENTS_SQL = "SELECT count(*) AS c FROM mail_events WHERE processed = false"
# Archive creation is Unix nanoseconds. Keep unmatched and non-insert events
# in the count, but only use valid insert timestamps for the oldest age.
_PENDING_TIMING_SQL = """
SELECT count(*) AS c,
       ((extract(epoch FROM statement_timestamp()) * 1000000000 - min(m.created_at))
           / 1000000.0)::double precision
           AS oldest_pending_insert_ms
FROM mail_events e
LEFT JOIN archived_messages m
       ON e.kind = 'insert' AND m.id = e.message_id
      AND m.created_at > 0
      AND m.created_at <= extract(epoch FROM statement_timestamp()) * 1000000000
WHERE processed = false
"""
_PENDING_EVENTS_TIMEOUT_S = 1.5

_MSG_ID_RE = re.compile(r"^/messages/\d+$")
_MSG_HTML_RE = re.compile(r"^/messages/\d+/html$")
_MSG_READ_RE = re.compile(r"^/messages/\d+/read$")
_VAULT_ID_RE = re.compile(r"^/vault/\d+$")
_VAULT_PURGE_RE = re.compile(r"^/vault/\d+/alias$")
_ALIAS_ID_RE = re.compile(r"^/aliases/\d+$")
_ALIAS_ACTION_RE = re.compile(r"^/aliases/\d+/(rotate-credentials|rotate-key)$")
_ACCOUNT_ID_RE = re.compile(r"^/accounts/\d+$")
_PUB_VIEW_MSG_RE = re.compile(r"^/api/v1/view/messages/\d+$")
_PUB_VIEW_HTML_RE = re.compile(r"^/api/v1/view/messages/\d+/html$")
_SHORT_PAGE_RE = re.compile(r"^/html/[^/]+$")
_SHORT_MSGS_RE = re.compile(r"^/html/[^/]+/messages$")
_SHORT_MSG_RE = re.compile(r"^/html/[^/]+/messages/\d+$")
_SHORT_HTML_RE = re.compile(r"^/html/[^/]+/messages/\d+/html$")
_SHORT_OTP_RE = re.compile(r"^/json/[^/]+$")


class _Bucket:
    __slots__ = ("bucket_id", "last_ts", "count", "samples")

    def __init__(self) -> None:
        self.bucket_id: int = -1
        self.last_ts: float = -1.0
        self.count: int = 0
        self.samples: array = array("d")

    def reset(self, bucket_id: int, now: float) -> None:
        self.bucket_id = bucket_id
        self.last_ts = now
        self.count = 0
        del self.samples[:]


class _WindowRing:
    __slots__ = ("window", "step", "size", "max_samples", "buckets")

    def __init__(self, window: int, step: int, max_samples: int) -> None:
        self.window = window
        self.step = step
        self.size = (window // step) + 2
        self.max_samples = max_samples
        self.buckets: list[_Bucket] = [_Bucket() for _ in range(self.size)]

    def add(self, now: float, ms: float, rng: random.Random) -> None:
        bid = int(now // self.step)
        slot = self.buckets[bid % self.size]
        if slot.bucket_id != bid:
            slot.reset(bid, now)
        slot.last_ts = now
        slot.count += 1
        if len(slot.samples) < self.max_samples:
            slot.samples.append(ms)
        else:
            idx = rng.randrange(slot.count)
            if idx < self.max_samples:
                slot.samples[idx] = ms

    def has_active(self, now: float) -> bool:
        cutoff = now - self.window
        min_bid = int(cutoff // self.step)
        for slot in self.buckets:
            if slot.count > 0 and slot.bucket_id >= min_bid and slot.last_ts >= cutoff:
                return True
        return False

    def copy_active(self, now: float) -> list[_BucketCopy]:
        cutoff = now - self.window
        min_bid = int(cutoff // self.step)
        return [
            (slot.bucket_id, slot.count, slot.samples[:])
            for slot in self.buckets
            if slot.count > 0 and slot.bucket_id >= min_bid and slot.last_ts >= cutoff
        ]

    @staticmethod
    def summarize(buckets: list[_BucketCopy]) -> dict[str, int | float] | None:
        total_count = 0
        weighted: list[tuple[float, float]] = []
        for _, count, samples in buckets:
            sample_len = len(samples)
            if sample_len <= 0:
                continue
            total_count += count
            w = count / sample_len
            for val in samples:
                weighted.append((val, w))
        if total_count <= 0 or not weighted:
            return None
        weighted.sort(key=lambda pair: pair[0])
        return {
            "count": total_count,
            "p50": round(_weighted_quantile(weighted, total_count, 0.50), 2),
            "p95": round(_weighted_quantile(weighted, total_count, 0.95), 2),
            "p99": round(_weighted_quantile(weighted, total_count, 0.99), 2),
        }


def _weighted_quantile(
    sorted_pairs: list[tuple[float, float]],
    total_weight: float,
    q: float,
) -> float:
    target = q * total_weight
    cum = 0.0
    for val, w in sorted_pairs:
        cum += w
        if cum + 1e-9 >= target:
            return val
    return sorted_pairs[-1][0]


class _Series:
    __slots__ = ("rings",)

    def __init__(self, max_samples_per_bucket: int) -> None:
        self.rings: dict[int, _WindowRing] = {
            window: _WindowRing(window, step, max_samples_per_bucket)
            for window, step in _WINDOW_BUCKET_SPECS.items()
        }

    def add(self, now: float, ms: float, rng: random.Random) -> None:
        for ring in self.rings.values():
            ring.add(now, ms, rng)

    def has_active(self, now: float) -> bool:
        return self.rings[86400].has_active(now)


def _trend_points(buckets: list[_BucketCopy], first: int, size: int) -> list[dict[str, int | float] | None]:
    points: list[dict[str, int | float] | None] = [None] * size
    for bid, count, samples in buckets:
        index = bid - first
        if not 0 <= index < size or not samples:
            continue
        # Within one reservoir all samples have equal weight (nearest rank).
        values = sorted(samples)
        n = len(values)
        points[index] = {
            "count": count,
            "p50": round(values[(n - 1) // 2], 2),
            "p95": round(values[(95 * n - 1) // 100], 2),
        }
    return points


class PerfStore:
    """Bounded-memory, thread-safe windowed latency aggregator."""

    def __init__(
        self,
        *,
        max_series: int = DEFAULT_MAX_SERIES,
        max_samples_per_bucket: int = DEFAULT_MAX_SAMPLES_PER_BUCKET,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._max_series = max(1, int(max_series))
        self._max_samples_per_bucket = max(1, int(max_samples_per_bucket))
        self._clock = clock
        self._lock = threading.Lock()
        self._rng = random.Random()
        self._series: dict[str, _Series] = {}
        self._delivery_counts = dict(processed=0, failed=0, retried=0, sampled=0)
        self._slow: deque[tuple[float, dict[str, Any]]] = deque(maxlen=_MAX_DIAGNOSTICS)
        self._ordinary: deque[tuple[float, dict[str, Any]]] = deque(maxlen=_MAX_DIAGNOSTICS)

    def record(self, name: str, ms: float) -> bool:
        if not isinstance(name, str) or not METRIC_NAME_RE.fullmatch(name):
            return False
        if name in _DELIVERY_METRICS and not delivery_enabled():
            return False
        if isinstance(ms, bool) or not isinstance(ms, (int, float)):
            return False
        limit = _MAX_BACKLOG_MS if name in _BACKLOG_METRICS else MAX_RECORD_MS
        if isinstance(ms, int) and (ms < 0 or ms > limit):
            return False
        try:
            val = float(ms)
        except OverflowError:
            return False
        if not math.isfinite(val) or val < 0.0 or val > limit:
            return False
        now = float(self._clock())
        if not math.isfinite(now) or now < 0.0:
            return False
        with self._lock:
            series = self._series.get(name)
            if series is None:
                if len(self._series) >= self._max_series:
                    self._prune_inactive_locked(now)
                if len(self._series) >= self._max_series:
                    return False
                series = _Series(self._max_samples_per_bucket)
                self._series[name] = series
            series.add(now, val, self._rng)
        return True

    def _sample_delivery(self, name: str, ms: float, channel: str) -> None:
        # Sampling never feeds back into the latency reservoirs.
        slow = ms >= _SLOW_MS
        if not slow and random.random() >= _SAMPLE_RATE:
            return
        with self._lock:
            now = self._clock()
            row = {
                "at_ms": int(time.time() * 1000),
                "stage": name,
                "ms": round(ms, 2),
                "channel": channel,
            }
            self._delivery_counts["sampled"] += 1
            while self._slow and self._slow[0][0] < now - max(ALLOWED_WINDOWS):
                self._slow.popleft()
            target = self._slow if slow else self._ordinary
            target.append((now, row))
            if len(self._ordinary) + len(self._slow) > _MAX_DIAGNOSTICS:
                self._ordinary.popleft()

    def _count_delivery(self, processed: int, failed: int, retried: int) -> None:
        with self._lock:
            for key, value in (("processed", processed), ("failed", failed), ("retried", retried)):
                if type(value) is int and 0 < value <= sys.maxsize:
                    self._delivery_counts[key] += value

    def delivery_snapshot(self, window: int) -> dict[str, Any]:
        enabled = delivery_enabled()
        cutoff = self._clock() - window
        with self._lock:
            return {
                "enabled": enabled,
                **self._delivery_counts,
                "slow": [row.copy() for ts, row in reversed(self._slow) if ts >= cutoff],
                "samples": [row.copy() for ts, row in reversed(self._ordinary) if ts >= cutoff],
            }

    def _prune_inactive_locked(self, now: float) -> None:
        stale = [k for k, s in self._series.items() if not s.has_active(now)]
        for k in stale:
            self._series.pop(k, None)

    def snapshot(self, window: int) -> dict[str, dict[str, int | float]]:
        metrics, _ = self.snapshot_with_trend(window)
        return metrics

    def snapshot_with_trend(
        self, window: int, wall_clock: Callable[[], float] | None = None,
    ) -> tuple[dict[str, dict[str, int | float]], dict[str, Any] | None]:
        if window not in _WINDOW_BUCKET_SPECS:
            return {}, None
        step = _WINDOW_BUCKET_SPECS[window]
        size = window // step
        with self._lock:
            now = float(self._clock())
            unix = wall_clock() if wall_clock is not None else None
            copies = {
                name: series.rings[window].copy_active(now)
                for name, series in self._series.items()
            }
        end_bid = int(now // step) + 1
        out: dict[str, dict[str, int | float]] = {}
        trends = {}
        for name in sorted(copies):
            buckets = copies[name]
            summary = _WindowRing.summarize(buckets)
            if summary is not None:
                out[name] = summary
            if unix is not None and name in _TREND_NAMES:
                points = _trend_points(buckets, end_bid - size, size)
                if any(points):
                    trends[name] = points
        if not trends or unix is None:
            return out, None
        # Only the remaining duration is monotonic. Anchor it to Unix time.
        end_ms = round((unix + (end_bid * step - now)) * 1000)
        return out, {"step_s": step, "end_ms": end_ms, "series": trends}

    def reset(self) -> None:
        with self._lock:
            self._series.clear()
            self._slow.clear()
            self._ordinary.clear()
            for key in self._delivery_counts:
                self._delivery_counts[key] = 0


_DEFAULT_STORE = PerfStore()


def record(name: str, ms: float) -> bool:
    """Synchronously record a latency sample in milliseconds."""
    return _DEFAULT_STORE.record(name, ms)


def record_delivery(name: str, ms: float, channel: str = "unknown") -> None:
    """Record one stage. Channel rollups are derived, never sampled twice."""
    try:
        if type(name) is not str or name not in _DELIVERY_STAGES:
            return
        if type(channel) is not str or channel not in _ARCHIVE_BY_CHANNEL:
            channel = "unknown"
        store = _DEFAULT_STORE
        if not store.record(name, ms):
            return
        if name == "server.archive_lag_ms":
            store.record(_ARCHIVE_BY_CHANNEL[channel], ms)
        store._sample_delivery(name, float(ms), channel)
    except Exception:
        # Best-effort instrumentation must never fail a sync or event attempt.
        return


def count_delivery(*, processed: int = 0, failed: int = 0, retried: int = 0) -> None:
    """Count event consumption attempts independently of timing samples."""
    try:
        if delivery_enabled():
            _DEFAULT_STORE._count_delivery(processed, failed, retried)
    except Exception:
        # A monitoring failure must not trigger an event retry.
        return


def reset_metrics() -> None:
    """Clear all in-memory metrics in the default store."""
    _DEFAULT_STORE.reset()


class ClientMetricReport(BaseModel):
    name: str
    ms: float

    @field_validator("name", mode="before")
    @classmethod
    def _validate_name(cls, v: Any) -> str:
        if not isinstance(v, str) or v not in CLIENT_METRIC_NAMES:
            raise ValueError("unsupported metric name")
        return v

    @field_validator("ms", mode="before")
    @classmethod
    def _validate_ms(cls, v: Any) -> float:
        if isinstance(v, bool) or not isinstance(v, (int, float)):
            raise ValueError("ms must be a finite number")
        if isinstance(v, int) and (v < 0 or v > _MAX_CLIENT_MS_INT):
            raise ValueError("ms out of allowed range")
        try:
            val = float(v)
        except OverflowError as exc:
            raise ValueError("ms out of allowed range") from exc
        if not math.isfinite(val) or val < 0.0 or val > MAX_CLIENT_MS:
            raise ValueError("ms out of allowed range")
        return val


class ClientMetricBatchReport(BaseModel):
    samples: list[ClientMetricReport]

    @field_validator("samples", mode="before")
    @classmethod
    def _validate_samples(cls, v: Any) -> Any:
        if not isinstance(v, list):
            raise ValueError("samples must be a list")
        if len(v) < 1 or len(v) > MAX_BATCH_SAMPLES:
            raise ValueError("samples count out of range")
        return v


def _copy_finite_num(
    target: dict[str, int | float],
    key: str,
    value: Any,
    *,
    as_int: bool = False,
) -> None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return
    try:
        val = float(value)
    except OverflowError:
        return
    if not math.isfinite(val):
        return
    target[key] = int(val) if as_int else round(val, 2)


def _read_proc_resources() -> dict[str, int | float]:
    out: dict[str, int | float] = {}
    try:
        with open("/proc/self/status", "r", encoding="utf-8", errors="ignore") as fh:
            for line in fh:
                if line.startswith("VmRSS:"):
                    parts = line.split()
                    if len(parts) >= 2:
                        kb = int(parts[1])
                        if kb >= 0:
                            out["rss_mb"] = round(kb / 1024.0, 2)
                elif line.startswith("Threads:"):
                    parts = line.split()
                    if len(parts) >= 2:
                        th = int(parts[1])
                        if th >= 0:
                            out["threads"] = th
    except (OSError, ValueError):
        pass

    if "rss_mb" not in out:
        try:
            import resource as _resource

            maxrss = _resource.getrusage(_resource.RUSAGE_SELF).ru_maxrss
            if isinstance(maxrss, (int, float)) and maxrss > 0:
                divisor = (1024.0 * 1024.0) if sys.platform == "darwin" else 1024.0
                out["rss_mb"] = round(float(maxrss) / divisor, 2)
        except Exception:
            pass

    try:
        fd_count = len(os.listdir("/proc/self/fd"))
        if fd_count >= 0:
            out["open_fds"] = fd_count
    except OSError:
        pass

    return out


def _read_disk_resources() -> dict[str, int | float]:
    candidates: list[str] = []
    archive_dir = os.environ.get("MAIL_ARCHIVE_DIR", "").strip()
    if archive_dir:
        candidates.append(archive_dir)
    reads_path = os.environ.get("READS_DB_PATH", "").strip()
    if reads_path:
        parent = os.path.dirname(reads_path)
        if parent:
            candidates.append(parent)
    candidates.extend(("/app/mail-archive", "/app/data", "."))

    seen: set[str] = set()
    for path in candidates:
        if path in seen:
            continue
        seen.add(path)
        try:
            if not os.path.exists(path):
                continue
            usage = shutil.disk_usage(path)
        except OSError:
            continue
        out: dict[str, int | float] = {}
        if isinstance(usage.free, int) and usage.free >= 0:
            out["disk_free_mb"] = round(usage.free / (1024.0 * 1024.0), 2)
        if isinstance(usage.total, int) and usage.total > 0 and isinstance(usage.free, int) and usage.free >= 0:
            out["disk_free_pct"] = round(min(100.0, (usage.free * 100.0) / usage.total), 1)
        return out
    return {}


def _extract_count_int(row: Any) -> int | None:
    val: Any = None
    if isinstance(row, dict):
        for key in ("c", "count", "cnt"):
            if key in row:
                val = row[key]
                break
        else:
            if row:
                val = next(iter(row.values()))
    elif isinstance(row, (tuple, list)):
        if row:
            val = row[0]
    else:
        val = row
    if isinstance(val, bool) or not isinstance(val, (int, float)):
        return None
    try:
        num = float(val)
    except OverflowError:
        return None
    if not math.isfinite(num) or num < 0:
        return None
    return int(num)


async def _query_pending_events(pool: Any) -> dict[str, int | float]:
    if pool is None or not hasattr(pool, "connection") or not callable(pool.connection):
        return {}

    timing = delivery_enabled()

    async def _run() -> dict[str, int | float]:
        async with pool.connection() as conn:
            async with conn.cursor() as cur:
                await cur.execute(_PENDING_TIMING_SQL if timing else _PENDING_EVENTS_SQL)
                row = await cur.fetchone()
        count = _extract_count_int(row)
        if count is None:
            return {}
        result: dict[str, int | float] = {"pending_events": count}
        if timing and count:
            key = "oldest_pending_insert_ms"
            age = None
            if isinstance(row, dict):
                age = row.get(key)
            elif isinstance(row, (tuple, list)) and len(row) > 1:
                age = row[1]
            if isinstance(age, (int, float)) and age >= 0:
                _copy_finite_num(result, key, age)
        return result

    try:
        return await asyncio.wait_for(_run(), timeout=_PENDING_EVENTS_TIMEOUT_S)
    except Exception:
        return {}


def collect_resources(app: Any) -> dict[str, int | float]:
    """Collect safe numeric process, disk, SSE, live stream, IDLE, and DB pool metrics."""
    res: dict[str, int | float] = {}
    res["uptime_s"] = round(max(0.0, time.monotonic() - _PROCESS_START_MONOTONIC), 1)
    cpu_s = time.process_time()
    if math.isfinite(cpu_s) and cpu_s >= 0.0:
        res["process_cpu_s"] = round(cpu_s, 3)

    res.update(_read_proc_resources())
    res.update(_read_disk_resources())
    if "threads" not in res:
        res["threads"] = threading.active_count()

    try:
        loop = asyncio.get_running_loop()
        if loop.is_running():
            res["asyncio_tasks"] = len(asyncio.all_tasks(loop))
    except RuntimeError:
        pass

    state = getattr(app, "state", None)
    if state is None:
        return res

    res["mail_events_enabled"] = 1 if bool(getattr(state, "live_mail_active", False)) else 0

    hub = getattr(state, "event_hub", None)
    if hub is not None:
        try:
            if hasattr(hub, "stats") and callable(hub.stats):
                hstats = hub.stats()
                if isinstance(hstats, dict):
                    _copy_finite_num(res, "sse_clients", hstats.get("sse_clients"), as_int=True)
                    _copy_finite_num(
                        res, "sse_dropped_events", hstats.get("dropped_events"), as_int=True
                    )
            elif hasattr(hub, "subscriber_count"):
                _copy_finite_num(
                    res, "sse_clients", getattr(hub, "subscriber_count", None), as_int=True
                )
        except Exception:
            pass

    live_hub = getattr(state, "live_mail_hub", None)
    if live_hub is not None:
        try:
            if hasattr(live_hub, "stats") and callable(live_hub.stats):
                lstats = live_hub.stats()
                if isinstance(lstats, dict):
                    _copy_finite_num(
                        res, "live_sse_clients", lstats.get("sse_clients"), as_int=True
                    )
                    _copy_finite_num(
                        res, "live_sse_dropped", lstats.get("dropped_events"), as_int=True
                    )
            if "live_sse_clients" not in res and hasattr(live_hub, "subscriber_count"):
                _copy_finite_num(
                    res,
                    "live_sse_clients",
                    getattr(live_hub, "subscriber_count", None),
                    as_int=True,
                )
            if "live_sse_dropped" not in res and hasattr(live_hub, "dropped_events"):
                _copy_finite_num(
                    res,
                    "live_sse_dropped",
                    getattr(live_hub, "dropped_events", None),
                    as_int=True,
                )
        except Exception:
            pass

    watcher = getattr(state, "idle_watcher", None)
    if watcher is not None:
        try:
            status = (
                watcher.status_dict()
                if hasattr(watcher, "status_dict") and callable(watcher.status_dict)
                else None
            )
            if isinstance(status, dict):
                if "connected" in status:
                    res["idle_connected"] = 1 if bool(status["connected"]) else 0
                for src_key, dst_key, as_int in _IDLE_NUMERIC_FIELDS:
                    if src_key in status:
                        _copy_finite_num(res, dst_key, status.get(src_key), as_int=as_int)
                if "sse_clients" not in res and "sse_clients" in status:
                    _copy_finite_num(res, "sse_clients", status.get("sse_clients"), as_int=True)
                if "sse_dropped_events" not in res and "dropped_events" in status:
                    _copy_finite_num(
                        res, "sse_dropped_events", status.get("dropped_events"), as_int=True
                    )
        except Exception:
            pass

    pool = getattr(state, "pg_pool", None)
    if pool is not None and hasattr(pool, "get_stats") and callable(pool.get_stats):
        try:
            pstats = pool.get_stats()
            if isinstance(pstats, dict):
                for src_key, dst_key in _PG_POOL_NUMERIC_FIELDS:
                    if src_key in pstats:
                        _copy_finite_num(res, dst_key, pstats.get(src_key), as_int=True)
        except Exception:
            pass

    return res


def _classify_http_route(method: str, path: str, api_prefix: str) -> str | None:
    """Map an HTTP request path to a static server metric key without retaining URL data.

    Returns None for SSE endpoints, performance endpoints, and docs routes.
    """
    norm = path.rstrip("/") or "/"

    # Never wrap or time SSE or monitoring endpoints.
    if norm.endswith("/events"):
        return None

    prefix = api_prefix.rstrip("/")
    if prefix:
        if norm in (f"{prefix}/performance", f"{prefix}/performance/clock"):
            return None
        if norm in (f"{prefix}/docs", f"{prefix}/openapi.json"):
            return None
        if norm.startswith(prefix + "/"):
            rel = norm[len(prefix) :]
            if rel == "/messages":
                if method == "GET":
                    return "server.messages_list"
                if method == "DELETE":
                    return "server.messages_clear"
                return "server.messages_other"
            if _MSG_ID_RE.fullmatch(rel):
                if method == "GET":
                    return "server.message_detail"
                if method == "DELETE":
                    return "server.message_delete"
                return "server.message_other"
            if _MSG_HTML_RE.fullmatch(rel):
                return "server.message_html"
            if _MSG_READ_RE.fullmatch(rel):
                return "server.message_read"
            if rel == "/unread":
                return "server.unread"
            if rel == "/mark-all-read":
                return "server.mark_all_read"
            if rel == "/domains":
                return "server.domains_list" if method == "GET" else "server.domains_create"
            if rel == "/domains/check-mx":
                return "server.domains_check_mx"
            if rel == "/view-link":
                return "server.view_link"
            if rel == "/short-links/batch":
                return "server.short_links_batch"
            if rel == "/vault":
                return "server.vault_list" if method == "GET" else "server.vault_create"
            if rel == "/vault/batch-delete":
                return "server.vault_batch_delete"
            if _VAULT_ID_RE.fullmatch(rel):
                if method == "PATCH":
                    return "server.vault_update"
                if method == "DELETE":
                    return "server.vault_delete"
                return "server.vault_other"
            if _VAULT_PURGE_RE.fullmatch(rel):
                return "server.vault_purge"
            return "server.admin_other"

        if prefix.endswith("/mail-box"):
            admin_v1 = prefix[: -len("/mail-box")]
            if admin_v1 and norm.startswith(admin_v1 + "/"):
                rel = norm[len(admin_v1) :]
                if rel == "/aliases":
                    return "server.aliases_list"
                if _ALIAS_ID_RE.fullmatch(rel):
                    return "server.aliases_mutate"
                if _ALIAS_ACTION_RE.fullmatch(rel):
                    return "server.aliases_action"
                if _ACCOUNT_ID_RE.fullmatch(rel):
                    return "server.accounts_get" if method == "GET" else "server.accounts_mutate"
                return "server.admin_other"

    if norm == "/api/v1/view":
        return "server.public_view_page"
    if norm == "/api/v1/view/messages":
        return "server.public_messages_list"
    if _PUB_VIEW_MSG_RE.fullmatch(norm):
        return "server.public_message_detail"
    if _PUB_VIEW_HTML_RE.fullmatch(norm):
        return "server.public_message_html"

    if norm in ("/", "/html"):
        return "server.public_entry"
    if _SHORT_PAGE_RE.fullmatch(norm):
        return "server.public_short_page"
    if _SHORT_MSGS_RE.fullmatch(norm):
        return "server.public_messages_list"
    if _SHORT_MSG_RE.fullmatch(norm):
        return "server.public_message_detail"
    if _SHORT_HTML_RE.fullmatch(norm):
        return "server.public_message_html"
    if _SHORT_OTP_RE.fullmatch(norm):
        return "server.public_short_otp"

    if norm == "/healthz":
        return "server.healthz"

    return "server.other"


class _PerfASGIMiddleware:
    """Lightweight pure-ASGI latency middleware that never buffers SSE or logs URLs."""

    def __init__(self, app: Any, api_prefix: str, store: PerfStore) -> None:
        self.app = app
        self.api_prefix = api_prefix.rstrip("/")
        self.store = store

    async def __call__(self, scope: dict[str, Any], receive: Any, send: Any) -> None:
        if scope.get("type") != "http":
            await self.app(scope, receive, send)
            return

        path = str(scope.get("path") or "")
        method = str(scope.get("method") or "GET").upper()
        metric_name = _classify_http_route(method, path, self.api_prefix)
        if metric_name is None:
            await self.app(scope, receive, send)
            return

        start = time.perf_counter()
        is_sse = False
        recorded = False

        async def send_wrapper(message: dict[str, Any]) -> None:
            nonlocal is_sse, recorded
            msg_type = message.get("type")
            if msg_type == "http.response.start":
                for k, v in message.get("headers") or ():
                    if k.lower() == b"content-type" and b"text/event-stream" in v.lower():
                        is_sse = True
                        break
            await send(message)
            if (
                msg_type == "http.response.body"
                and not is_sse
                and not recorded
                and not message.get("more_body", False)
            ):
                recorded = True
                self.store.record(metric_name, (time.perf_counter() - start) * 1000.0)

        try:
            await self.app(scope, receive, send_wrapper)
        finally:
            if not is_sse and not recorded:
                self.store.record(metric_name, (time.perf_counter() - start) * 1000.0)


def install_metrics(
    app: FastAPI,
    API_PREFIX: str,
    require_admin: Callable[..., Any],
    require_admin_write: Callable[..., Any],
    *,
    store: PerfStore | None = None,
    clock: Callable[[], float] | None = None,
) -> PerfStore:
    """Register admin /performance endpoints and lightweight ASGI latency middleware."""
    active_store = store if store is not None else _DEFAULT_STORE
    if getattr(app.state, "_perf_installed", False):
        return getattr(app.state, "perf_store", active_store)

    prefix = API_PREFIX.rstrip("/")
    perf_path = f"{prefix}/performance"
    clock_path = f"{prefix}/performance/clock"

    def server_clock() -> float:
        return time.time() if clock is None else float(clock())

    @app.get(clock_path, dependencies=[Depends(require_admin)])
    async def get_performance_clock() -> JSONResponse:
        return JSONResponse(
            content={"server_ms": int(server_clock() * 1000.0)},
            status_code=200,
            headers={"Cache-Control": "no-store"},
        )

    @app.get(perf_path, dependencies=[Depends(require_admin)])
    async def get_performance(
        request: Request,
        window: int = Query(default=DEFAULT_WINDOW),
    ) -> JSONResponse:
        if window not in ALLOWED_WINDOWS:
            raise HTTPException(
                status_code=400,
                detail="window must be 300, 3600, or 86400",
            )
        resources = collect_resources(request.app)
        state = getattr(request.app, "state", None)
        if state is not None and bool(getattr(state, "live_mail_active", False)):
            resources.update(await _query_pending_events(getattr(state, "pg_pool", None)))
        delivery = active_store.delivery_snapshot(window)
        metrics, trend = active_store.snapshot_with_trend(
            window, server_clock if delivery["enabled"] else None
        )
        return JSONResponse(
            content={
                "window": window,
                "metrics": metrics,
                "resources": resources,
                "delivery": delivery,
                **({"trend": trend} if trend is not None else {}),
            },
            status_code=200,
            headers={"Cache-Control": "no-store"},
        )

    @app.post(perf_path, dependencies=[Depends(require_admin_write)])
    async def post_performance_metric(request: Request) -> JSONResponse:
        raw = await _read_bounded_body(request, MAX_POST_BODY_BYTES)
        if not raw:
            raise HTTPException(status_code=422, detail="invalid metric payload")
        try:
            data = json.loads(
                raw,
                parse_constant=_reject_non_finite_json,
                parse_int=_parse_bounded_json_int,
            )
        except (ValueError, TypeError, OverflowError, RecursionError):
            raise HTTPException(status_code=422, detail="invalid json payload")
        if not isinstance(data, dict):
            raise HTTPException(status_code=422, detail="metric payload must be an object")
        if "samples" in data:
            if "name" in data or "ms" in data:
                raise HTTPException(status_code=422, detail="invalid metric payload")
            try:
                batch = ClientMetricBatchReport.model_validate(data)
            except (ValidationError, OverflowError):
                raise HTTPException(status_code=422, detail="invalid metric name or value")
            for sample in batch.samples:
                active_store.record(f"client.{sample.name}", sample.ms)
        else:
            try:
                report = ClientMetricReport.model_validate(data)
            except (ValidationError, OverflowError):
                raise HTTPException(status_code=422, detail="invalid metric name or value")
            active_store.record(f"client.{report.name}", report.ms)
        return JSONResponse(
            content={"ok": True},
            status_code=200,
            headers={"Cache-Control": "no-store"},
        )

    app.add_middleware(_PerfASGIMiddleware, api_prefix=prefix, store=active_store)
    app.state.perf_store = active_store
    app.state._perf_installed = True
    return active_store

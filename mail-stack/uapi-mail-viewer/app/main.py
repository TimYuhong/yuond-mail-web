import asyncio
import email
import email.header
import email.utils
import hashlib
import hmac
import html as html_lib
import http.cookiejar
import imaplib
import json
import logging
import os
import re
import ssl
import time
import urllib.parse
from contextlib import asynccontextmanager
from functools import lru_cache
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Annotated, Any, Literal
from weakref import WeakValueDictionary

import httpx
from fastapi import Depends, FastAPI, HTTPException, Query, Request
from fastapi.openapi.docs import get_swagger_ui_html
from fastapi.responses import HTMLResponse, JSONResponse, Response, StreamingResponse
from pydantic import BaseModel, Field

from .crypto import (
    decrypt_imap_password,
    encrypt_imap_password,
    load_master_key,
    make_otp_token,
    parse_direct_link_token,
    verify_direct_link_token,
)
from .db import (
    ReadStateStore,
    StagedRelayConflictError,
    create_pg_pool,
    discover_pg_conninfo,
)
from .domain_admin import (
    call_maddy_helper,
    check_mx_records,
    provision_relay_mailbox,
    validate_domain,
    validate_relay_local_part,
)
from .idle_watcher import EventHub, EventHubFull, MaddyIdleWatcher
from .mail_parser import (
    TZ_CN,
    build_safe_html_document,
    clean_otp,
    format_address_list,
    format_ts,
    parse_eml_file,
)
from .public_view import render_public_token_entry_page, render_public_view_page

from . import otp_pipeline, inbox, recent_arrivals, arrival_trend, live_mail, mail_events, mail_reader, mail_stats, otp_fast, perf

ADMIN_PREFIX = os.environ.get("ADMIN_PREFIX", "/demo-console/admin").rstrip("/")
API_PREFIX = f"{ADMIN_PREFIX}/api/v1/mail-box"
PUBLIC_VIEW_PREFIX = "/api/v1/view"
UAPI_INTERNAL_BASE = os.environ.get(
    "UAPI_INTERNAL_BASE",
    f"http://icloud-api:8080{ADMIN_PREFIX}/api/v1",
).rstrip("/")
UAPI_SESSION_URL = os.environ.get(
    "UAPI_SESSION_URL",
    f"{UAPI_INTERNAL_BASE}/auth/session",
)
UAPI_OTP_INTERNAL_URL = os.environ.get("UAPI_OTP_INTERNAL_URL", "").strip()
if not UAPI_OTP_INTERNAL_URL:
    _uapi_split = urllib.parse.urlsplit(UAPI_INTERNAL_BASE)
    if _uapi_split.scheme and _uapi_split.netloc:
        UAPI_OTP_INTERNAL_URL = f"{_uapi_split.scheme}://{_uapi_split.netloc}/api/v1/otp"
PUBLIC_SHORT_ORIGIN = os.environ.get("PUBLIC_SHORT_ORIGIN", "").strip().rstrip("/")
SHORT_CODE_RE = re.compile(r"^[A-Za-z0-9]{8,16}$")

UAPI_PUBLIC_HOST = os.environ.get("UAPI_PUBLIC_HOST", "console.example.org")
UAPI_ADMIN_USER = os.environ.get("UAPI_ADMIN_USER", "admin")
UAPI_ADMIN_PASSWORD = os.environ.get("UAPI_ADMIN_PASSWORD", "")

MADDY_IMAP_HOST = os.environ.get("MADDY_IMAP_HOST", "192.0.2.10")
MADDY_IMAP_PORT = int(os.environ.get("MADDY_IMAP_PORT", "993"))
MADDY_IMAP_SNI = os.environ.get("MADDY_IMAP_SNI", "mail.example.org")
MADDY_IMAP_USER = os.environ.get("MADDY_IMAP_USER", "inbox@yuond.test")
MADDY_IMAP_PASSWORD = os.environ.get("MADDY_IMAP_PASSWORD", "")
MADDY_ADMIN_SOCKET = os.environ.get("MADDY_ADMIN_SOCKET", "/run/maddy-admin/admin.sock")
MASTER_KEY_FILE = os.environ.get("MASTER_KEY_FILE", "/app/keys/master.key")

PG_SOCKET_DIR = os.environ.get("PG_SOCKET_DIR", "/var/run/postgresql")
PG_CREDENTIALS_FILE = os.environ.get("PG_CREDENTIALS_FILE", "/run/icloud-api-database/credentials")
MAIL_ARCHIVE_DIR = os.environ.get("MAIL_ARCHIVE_DIR", "/app/mail-archive")
READS_DB_PATH = os.environ.get("READS_DB_PATH", "/app/data/mail-viewer-reads.db")
IDLE_SYNC_DEBOUNCE_MS = int(os.environ.get("IDLE_SYNC_DEBOUNCE_MS", "150"))
IDLE_SYNC_CONCURRENCY = int(os.environ.get("IDLE_SYNC_CONCURRENCY", "8"))
IDLE_DISCOVER_INTERVAL_S = float(os.environ.get("IDLE_DISCOVER_INTERVAL_S", "60"))
MIME_PARSE_CONCURRENCY = int(os.environ.get("MIME_PARSE_CONCURRENCY", "4"))

AUTH_CACHE_TTL_SECONDS = 3.0
UNREAD_CACHE_TTL_S = 2.0
SSE_HEARTBEAT_S = 25.0
SSE_AUTH_RECHECK_S = 60.0

logger = logging.getLogger("uapi_mail_viewer")
_auth_cache: dict[str, float] = {}
_auth_locks: dict[str, asyncio.Lock] = {}
_account_locks: dict[int, asyncio.Lock] = {}
_alias_locks: dict[int, asyncio.Lock] = {}
_relay_addr_locks: dict[str, asyncio.Lock] = {}
_mime_parse_sem = asyncio.Semaphore(max(1, MIME_PARSE_CONCURRENCY))
_unread_cache_lock = asyncio.Lock()
_unread_cache: dict[str, Any] = {"expires": 0.0, "summary": None}
_mail_stats = None  # MailStats instance, set during lifespan


def invalidate_unread_cache(alias_id: int | None = None) -> None:
    _unread_cache["expires"] = 0.0
    _unread_cache["summary"] = None
    if _mail_stats is not None:
        _mail_stats.invalidate(alias_id)


class _NoOpCookieJar(http.cookiejar.CookieJar):
    def extract_cookies(self, response, request):
        return None

    def set_cookie(self, cookie):
        return None


def _get_proxy_http_client(request: Request):
    return getattr(request.app.state, "proxy_http_client", None) or getattr(
        request.app.state, "http_client", None
    )


def _get_public_http_client(request: Request):
    return getattr(request.app.state, "public_http_client", None) or getattr(
        request.app.state, "http_client", None
    )


def _prune_unlocked_locks(locks: dict, limit: int) -> None:
    for key in list(locks):
        if len(locks) <= limit:
            break
        lock = locks.get(key)
        if lock is not None and not lock.locked():
            locks.pop(key, None)


@asynccontextmanager
async def _vault_mutex(*, account_id: int | None = None, alias_id: int | None = None):
    acquired: list[asyncio.Lock] = []
    try:
        if account_id is not None:
            acc = int(account_id)
            lock = _account_locks.get(acc)
            if lock is None:
                if len(_account_locks) > 512:
                    _prune_unlocked_locks(_account_locks, 256)
                lock = asyncio.Lock()
                _account_locks[acc] = lock
            await lock.acquire()
            acquired.append(lock)
        if alias_id is not None:
            aid = int(alias_id)
            lock = _alias_locks.get(aid)
            if lock is None:
                if len(_alias_locks) > 1024:
                    _prune_unlocked_locks(_alias_locks, 512)
                lock = asyncio.Lock()
                _alias_locks[aid] = lock
            await lock.acquire()
            acquired.append(lock)
        yield
    finally:
        for lock in reversed(acquired):
            if lock.locked():
                lock.release()


async def _lookup_alias_account_id(pool, alias_id: int) -> int | None:
    if pool is None:
        return None
    try:
        async with pool.connection() as conn:
            async with conn.cursor() as cur:
                await cur.execute(
                    "SELECT account_id FROM aliases WHERE id = %s LIMIT 1",
                    (int(alias_id),),
                )
                row = await cur.fetchone()
        if not row:
            return None
        if isinstance(row, dict):
            val = row.get("account_id")
        elif isinstance(row, (tuple, list)):
            val = row[0] if row else None
        else:
            val = row
        return _safe_int(val)
    except Exception as exc:
        logger.warning("account lookup failed alias=%s: %s", alias_id, exc)
        return None


ORPHAN_PRUNE_BATCH_SIZE = 2000


async def prune_sqlite_orphans_once(
    pool, reads, batch_size: int = ORPHAN_PRUNE_BATCH_SIZE
) -> dict[str, int]:
    """SQLite-first orphan cleanup: snapshot SQLite, verify against PG, then
    delete only the exact verified tuples (never rows created concurrently)."""
    batch = max(1, int(batch_size))
    short_candidates: list[tuple[str, int, str]] = []
    after_code = ""
    while True:
        rows = await reads.alist_short_link_candidates_after(after_code, batch)
        if not rows:
            break
        short_candidates.extend(rows)
        after_code = str(rows[-1][0])
        if len(rows) < batch:
            break
    read_pairs: list[tuple[int, int]] = []
    after_alias_id = 0
    after_message_id = 0
    while True:
        rows = await reads.alist_read_pairs_after(after_alias_id, after_message_id, batch)
        if not rows:
            break
        read_pairs.extend((int(a), int(m)) for a, m in rows)
        after_alias_id = int(rows[-1][0])
        after_message_id = int(rows[-1][1])
        if len(rows) < batch:
            break
    vault_ids: list[int] = []
    after_vault_id = 0
    while True:
        vrows = await reads.alist_vault_alias_ids_after(after_vault_id, batch)
        if not vrows:
            break
        vault_ids.extend(int(a) for a in vrows)
        after_vault_id = int(vrows[-1])
        if len(vrows) < batch:
            break
    if not short_candidates and not read_pairs and not vault_ids:
        return {
            "deleted_short_links": 0,
            "deleted_read_rows": 0,
            "deleted_vault_rows": 0,
        }

    candidate_ids = sorted(
        {int(aid) for _, aid, _ in short_candidates}
        | {int(aid) for aid, _ in read_pairs}
        | set(vault_ids)
    )
    async with pool.connection() as conn:
        async with conn.cursor() as cur:
            await cur.execute(
                "SELECT id, api_key_hash FROM aliases WHERE id = ANY(%s)",
                (candidate_ids,),
            )
            alias_rows = await cur.fetchall() or []
            if candidate_ids and not alias_rows:
                await cur.execute("SELECT EXISTS(SELECT 1 FROM aliases) AS has_any")
                probe = await cur.fetchone()
                has_any = False
                if isinstance(probe, dict):
                    if "has_any" in probe:
                        has_any = bool(probe["has_any"])
                    elif "exists" in probe:
                        has_any = bool(probe["exists"])
                    elif probe:
                        has_any = bool(next(iter(probe.values())))
                elif isinstance(probe, (tuple, list)):
                    has_any = bool(probe[0]) if probe else False
                elif probe is not None:
                    has_any = bool(probe)
                if not has_any:
                    logger.warning(
                        "Orphan SQLite cleanup aborted: PG aliases table appears empty "
                        "for %d candidates",
                        len(candidate_ids),
                    )
                    return {
                        "deleted_short_links": 0,
                        "deleted_read_rows": 0,
                        "deleted_vault_rows": 0,
                    }

    pg_map: dict[int, str] = {}
    for r in alias_rows:
        pg_map[int(r["id"])] = bytes(r.get("api_key_hash") or b"").hex()
    stale_short = [
        (code, aid, kh)
        for code, aid, kh in short_candidates
        if aid not in pg_map or pg_map[aid] != kh
    ]
    stale_read_pairs = [(aid, mid) for aid, mid in read_pairs if aid not in pg_map]
    stale_vault_ids = [aid for aid in vault_ids if aid not in pg_map]
    deleted_short = (
        await reads.adelete_stale_short_links_exact(stale_short) if stale_short else 0
    )
    deleted_reads = (
        await reads.adelete_orphan_read_pairs_exact(stale_read_pairs)
        if stale_read_pairs
        else 0
    )
    deleted_vault = (
        await reads.adelete_orphan_vault_aliases_exact(stale_vault_ids)
        if stale_vault_ids
        else 0
    )
    return {
        "deleted_short_links": int(deleted_short),
        "deleted_read_rows": int(deleted_reads),
        "deleted_vault_rows": int(deleted_vault),
    }


class AttachmentInfo(BaseModel):
    filename: str
    content_type: str
    size: int


class UnreadCounts(BaseModel):
    total: int
    unread: int


class UnreadSummaryResponse(BaseModel):
    summary: dict[str, UnreadCounts]


class MessagesListResponse(BaseModel):
    alias_id: int
    address: str
    messages: list[dict[str, Any]]
    total_count: int = 0
    max_message_id: int = 0
    next_cursor: str | None = None


class DomainAccountInfo(BaseModel):
    account_id: int
    name: str
    email: str
    alias_count: int
    last_sync_status: str
    enabled: bool


class DomainIdleStatus(BaseModel):
    mailbox: str
    connected: bool
    last_error: str


class DomainEntry(BaseModel):
    domain: str
    in_maddy: bool
    accounts: list[DomainAccountInfo]
    idle: DomainIdleStatus


class DomainsResponse(BaseModel):
    domains: list[DomainEntry]
    mail_host: str
    helper_available: bool


class MxRecord(BaseModel):
    priority: int
    exchange: str


class DomainCheckMxResponse(BaseModel):
    domain: str
    expected: str
    records: list[MxRecord]
    mx_ok: bool
    mx_status: str = ""
    error: str


class DomainCreateRequest(BaseModel):
    domain: str
    name: str = ""


class DomainCreateResponse(BaseModel):
    ok: bool
    domain: str
    mailbox: str
    account_id: int
    already_existed: bool
    mx_ok: bool
    mx_records: list[MxRecord]
    maddy_ok: bool = True
    account_ok: bool = True
    idle_triggered: bool = False
    mx_status: str = ""


@asynccontextmanager
async def lifespan(app: FastAPI):
    # Linux deployment. The lock lives beside the WAL and is also taken by
    # the optional Go owner. An older image must be stopped before handover.
    from contextlib import ExitStack
    with ExitStack() as resources:
        if READS_DB_PATH != ":memory:" and os.name == "posix":
            import fcntl
            directory = os.path.dirname(READS_DB_PATH)
            if directory:
                os.makedirs(directory, exist_ok=True)
            lease = resources.enter_context(open(os.fspath(READS_DB_PATH) + ".writer.lock", "a+b"))
            fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
        async with _viewer_lifespan(app):
            yield


@asynccontextmanager
async def _viewer_lifespan(app: FastAPI):
    conninfo = await asyncio.to_thread(discover_pg_conninfo, PG_SOCKET_DIR, PG_CREDENTIALS_FILE)
    pool = create_pg_pool(conninfo)
    await pool.open(wait=True)

    reads = ReadStateStore(READS_DB_PATH)
    if not await reads.ais_seeded():
        cutoff_ns = int(datetime(2026, 12, 16, 0, 0, 0, tzinfo=TZ_CN).timestamp()) * 1_000_000_000
        async with pool.connection() as conn:
            async with conn.cursor() as cur:
                await cur.execute(
                    """
                    SELECT am.alias_id, am.message_id
                    FROM alias_messages am
                    JOIN archived_messages m ON m.id = am.message_id
                    WHERE m.internal_date < %s
                    """,
                    (cutoff_ns,),
                )
                rows = await cur.fetchall()
        await reads.abootstrap_from_pairs((int(r["alias_id"]), int(r["message_id"])) for r in rows)

    http_client = httpx.AsyncClient(
        timeout=httpx.Timeout(10.0, connect=3.0),
        limits=httpx.Limits(max_connections=60, max_keepalive_connections=24),
    )
    proxy_http_client = httpx.AsyncClient(
        timeout=PROXY_TIMEOUT,
        limits=httpx.Limits(max_connections=60, max_keepalive_connections=24),
        cookies=_NoOpCookieJar(),
    )
    public_http_client = httpx.AsyncClient(
        timeout=httpx.Timeout(10.0, connect=3.0),
        limits=httpx.Limits(max_connections=60, max_keepalive_connections=24),
        cookies=_NoOpCookieJar(),
    )

    master_key: bytes | None = None
    if os.path.isfile(MASTER_KEY_FILE):
        try:
            master_key = load_master_key(MASTER_KEY_FILE)
        except Exception as exc:
            print(f"failed to load master key {MASTER_KEY_FILE}: {exc}")

    live_mail_hub = live_mail.LiveMailHub()
    mail_events_active = False
    if live_mail.event_mode_enabled():
        mail_events_active = await _events_table_exists(pool)
    global _mail_stats
    _mail_stats = mail_stats.MailStats(pool, reads) if mail_events_active else None

    event_hub = EventHub()
    watcher: MaddyIdleWatcher | None = None
    if (MADDY_IMAP_PASSWORD or master_key) and UAPI_ADMIN_PASSWORD:
        watcher = MaddyIdleWatcher(
            imap_host=MADDY_IMAP_HOST,
            imap_port=MADDY_IMAP_PORT,
            imap_sni=MADDY_IMAP_SNI,
            imap_user=MADDY_IMAP_USER,
            imap_password=MADDY_IMAP_PASSWORD,
            master_key=master_key,
            uapi_base_url=UAPI_INTERNAL_BASE,
            uapi_public_host=UAPI_PUBLIC_HOST,
            uapi_admin_user=UAPI_ADMIN_USER,
            uapi_admin_password=UAPI_ADMIN_PASSWORD,
            pg_pool=pool,
            http_client=http_client,
            event_hub=event_hub,
            debounce_ms=IDLE_SYNC_DEBOUNCE_MS,
            sync_concurrency=IDLE_SYNC_CONCURRENCY,
            discover_interval_s=IDLE_DISCOVER_INTERVAL_S,
            on_unread_invalidate=None if mail_events_active else invalidate_unread_cache,
            publish_new_mail=not mail_events_active,
        )
        watcher.start()

    app.state.pg_pool = pool
    app.state.reads = reads
    app.state.http_client = http_client
    app.state.proxy_http_client = proxy_http_client
    app.state.public_http_client = public_http_client
    app.state.event_hub = event_hub
    app.state.idle_watcher = watcher
    app.state.master_key = master_key
    app.state.mail_stats = _mail_stats
    app.state.live_mail_hub = live_mail_hub
    app.state.live_mail_active = mail_events_active

    cleanup_interval_s = max(30.0, float(os.environ.get("ORPHAN_CLEANUP_INTERVAL_S", "300")))

    async def _orphan_cleanup_loop() -> None:
        while True:
            try:
                res = await prune_sqlite_orphans_once(pool, reads)
                if (
                    res.get("deleted_short_links")
                    or res.get("deleted_read_rows")
                    or res.get("deleted_vault_rows")
                ):
                    logger.info(
                        "Pruned SQLite orphan records: short_links=%d read_rows=%d vault_rows=%d",
                        res["deleted_short_links"],
                        res["deleted_read_rows"],
                        res.get("deleted_vault_rows", 0),
                    )
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                logger.warning("Orphan SQLite cleanup failed: %s", exc)
            await asyncio.sleep(cleanup_interval_s)

    orphan_cleanup_task = asyncio.create_task(_orphan_cleanup_loop(), name="sqlite-orphan-cleanup")

    mail_events_task = None
    mail_events_stop = asyncio.Event()
    mail_events_supervisor = None
    if mail_events_active:
        handle = live_mail.build_event_handle(app, pool, on_change=invalidate_unread_cache)
        mail_events_task = asyncio.create_task(
            mail_events.run_mail_events(pool, conninfo, handle, mail_events_stop),
            name="mail-events",
        )

        async def _mail_events_supervisor() -> None:
            reason = ""
            try:
                await mail_events_task
                if not mail_events_stop.is_set():
                    reason = "worker exited unexpectedly"
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                reason = str(exc)
            if reason:
                logger.warning(
                    "mail events worker stopped: %s; restoring watcher push", reason
                )
                if watcher is not None:
                    watcher.publish_new_mail = True
                    watcher.on_unread_invalidate = invalidate_unread_cache
                app.state.live_mail_active = False
                # Disconnect existing precise subscribers so they reconnect on
                # the coarse stream and refresh from page 1.
                live_mail_hub.calibrate_all()

        mail_events_supervisor = asyncio.create_task(
            _mail_events_supervisor(), name="mail-events-supervisor"
        )

    try:
        yield
    finally:
        if mail_events_task is not None:
            mail_events_stop.set()
            mail_events_task.cancel()
            try:
                await mail_events_task
            except asyncio.CancelledError:
                pass
        if mail_events_supervisor is not None:
            mail_events_supervisor.cancel()
            try:
                await mail_events_supervisor
            except asyncio.CancelledError:
                pass
        orphan_cleanup_task.cancel()
        try:
            await orphan_cleanup_task
        except asyncio.CancelledError:
            pass
        if watcher is not None:
            await watcher.stop()
        _mail_stats = None
        await public_http_client.aclose()
        await proxy_http_client.aclose()
        await http_client.aclose()
        await pool.close()
        reads.close()


app = FastAPI(
    title="Yuond Mail Box API",
    version="2.1.0",
    docs_url=None,
    redoc_url=None,
    openapi_url=None,
    lifespan=lifespan,
)


# Parsing the configured target for every cookie check costs CPU during
# bursts. Keep only the static destination and timeout, never session data.
_SESSION_TIMEOUT = httpx.Timeout(3.0, connect=2.0)


@lru_cache(maxsize=1)
def _session_url(raw: str) -> httpx.URL:
    return httpx.URL(raw)


async def _verify_admin_session(client: httpx.AsyncClient, cookie: str) -> bool:
    try:
        resp = await client.get(
            _session_url(UAPI_SESSION_URL),
            headers={"Cookie": cookie, "Accept": "application/json"},
            timeout=_SESSION_TIMEOUT,
        )
    except Exception:
        raise HTTPException(status_code=502, detail="session verification failed")
    return resp.status_code == 200


async def require_admin(request: Request) -> None:
    cookie = request.headers.get("cookie", "")
    if not cookie:
        raise HTTPException(status_code=401, detail="unauthorized")

    cache_key = hashlib.sha256(cookie.encode("utf-8")).hexdigest()
    now = time.monotonic()
    exp = _auth_cache.get(cache_key)
    if exp is not None and exp > now:
        return

    lock = _auth_locks.get(cache_key)
    if lock is None:
        if len(_auth_locks) > 256:
            _auth_locks.clear()
        lock = asyncio.Lock()
        _auth_locks[cache_key] = lock
    async with lock:
        now = time.monotonic()
        exp = _auth_cache.get(cache_key)
        if exp is not None and exp > now:
            return
        client: httpx.AsyncClient = _get_proxy_http_client(request)
        ok = await _verify_admin_session(client, cookie)
        if not ok:
            _auth_cache.pop(cache_key, None)
            raise HTTPException(status_code=401, detail="unauthorized")
        if len(_auth_cache) > 256:
            _auth_cache.clear()
        _auth_cache[cache_key] = now + AUTH_CACHE_TTL_SECONDS


def _check_same_origin(request: Request) -> None:
    origin = request.headers.get("origin")
    if origin is not None:
        origin_host = urllib.parse.urlsplit(origin).netloc.lower()
        host = (
            request.headers.get("x-forwarded-host")
            or request.headers.get("host")
            or ""
        ).split(",")[0].strip().lower()
        if not origin_host or not host or origin_host != host:
            raise HTTPException(status_code=403, detail="cross-origin request blocked")
    sec_fetch_site = request.headers.get("sec-fetch-site")
    if sec_fetch_site is not None:
        site = sec_fetch_site.strip().lower()
        if site not in ("same-origin", "none"):
            raise HTTPException(status_code=403, detail="cross-site request blocked")


# A burst of inbox reads otherwise fills the shared HTTP pool and delays
# writes and SSE rechecks. Keep one gate per active loop/client, not per cookie.
_INBOX_AUTH_CONCURRENCY = 4
_INBOX_AUTH_TIMEOUT_S = 3.0
_inbox_auth_slots: WeakValueDictionary = WeakValueDictionary()


class _InboxAuthGate(asyncio.Semaphore):
    # Count active and queued GETs without inspecting asyncio's private waiters.
    pending = 0


async def _verify_inbox_session(client: httpx.AsyncClient, cookie: str) -> bool:
    key = (asyncio.get_running_loop(), id(client))
    slots = _inbox_auth_slots.get(key)
    if slots is None:
        slots = _inbox_auth_slots[key] = _InboxAuthGate(_INBOX_AUTH_CONCURRENCY)
    slots.pending += 1
    try:
        # Include queue time in the deadline. Never coalesce auth responses:
        # even two identical cookies must be rechecked after waiting.
        async with asyncio.timeout(_INBOX_AUTH_TIMEOUT_S), slots:
            return await _verify_admin_session(client, cookie)
    except TimeoutError:
        raise HTTPException(status_code=502, detail="session verification failed") from None
    finally:
        slots.pending -= 1


async def require_admin_write(request: Request) -> None:
    _check_same_origin(request)
    cookie = request.headers.get("cookie", "")
    if not cookie:
        raise HTTPException(status_code=401, detail="unauthorized")
    cache_key = hashlib.sha256(cookie.encode("utf-8")).hexdigest()
    client: httpx.AsyncClient = _get_proxy_http_client(request)
    if request.method == "GET":  # /inbox and /recent-arrivals only
        ok = await _verify_inbox_session(client, cookie)
    else:
        ok = await _verify_admin_session(client, cookie)
    if not ok:
        _auth_cache.pop(cache_key, None)
        raise HTTPException(status_code=401, detail="unauthorized")
    if len(_auth_cache) > 256:
        _auth_cache.clear()
    _auth_cache[cache_key] = time.monotonic() + AUTH_CACHE_TTL_SECONDS


async def _fetch_admin_session_csrf(
    client: httpx.AsyncClient, cookie: str
) -> tuple[bool, str]:
    try:
        resp = await client.get(
            UAPI_SESSION_URL,
            headers={"Cookie": cookie, "Accept": "application/json"},
            timeout=httpx.Timeout(3.0, connect=2.0),
        )
    except Exception:
        raise HTTPException(status_code=502, detail="session verification failed")
    if resp.status_code != 200:
        return False, ""
    try:
        payload = resp.json()
    except Exception:
        return True, ""
    if not isinstance(payload, dict):
        return True, ""
    data_obj = payload.get("data")
    csrf = ""
    if isinstance(data_obj, dict):
        csrf = str(data_obj.get("csrf_token") or "").strip()
    if not csrf:
        csrf = str(payload.get("csrf_token") or "").strip()
    return True, csrf


async def require_admin_write_csrf(request: Request) -> None:
    _check_same_origin(request)
    cookie = request.headers.get("cookie", "")
    if not cookie:
        raise HTTPException(status_code=401, detail="unauthorized")
    cache_key = hashlib.sha256(cookie.encode("utf-8")).hexdigest()
    client: httpx.AsyncClient = _get_proxy_http_client(request)
    if client is None:
        raise HTTPException(status_code=502, detail="session verification failed")
    ok, session_csrf = await _fetch_admin_session_csrf(client, cookie)
    if not ok:
        _auth_cache.pop(cache_key, None)
        raise HTTPException(status_code=401, detail="unauthorized")
    req_csrf = (request.headers.get("x-csrf-token") or "").strip()
    if not req_csrf or not session_csrf or not hmac.compare_digest(req_csrf, session_csrf):
        raise HTTPException(status_code=403, detail="invalid CSRF token")
    if len(_auth_cache) > 256:
        _auth_cache.clear()
    _auth_cache[cache_key] = time.monotonic() + AUTH_CACHE_TTL_SECONDS


perf.install_metrics(app, API_PREFIX, require_admin, require_admin_write)


def _mask_code(code: str | None) -> str:
    if not code:
        return "***"
    text = str(code)
    return f"{text[:3]}***" if len(text) >= 3 else "***"


def _no_store_json(content: Any, status_code: int = 200) -> JSONResponse:
    return JSONResponse(
        content=content,
        status_code=status_code,
        headers={"Cache-Control": "no-store"},
    )


def _go_error_json(status_code: int, code: str, message: str) -> JSONResponse:
    return JSONResponse(
        content={"error": {"code": code, "message": message}},
        status_code=status_code,
        headers={"Cache-Control": "no-store"},
    )


def _safe_int(value: Any, default: int | None = None) -> int | None:
    try:
        if isinstance(value, bool):
            return int(value)
        if value is None or value == "":
            return default
        return int(str(value).strip())
    except (TypeError, ValueError):
        return default


def _safe_remove_archive_file(content_path: str) -> bool:
    if not content_path:
        return False
    base = os.path.realpath(MAIL_ARCHIVE_DIR)
    full = os.path.realpath(os.path.join(base, content_path.lstrip("/")))
    if full.startswith(base + os.sep) and os.path.isfile(full):
        try:
            os.remove(full)
            return True
        except OSError as exc:
            logger.warning("failed to remove archive file %s: %s", content_path, exc)
    return False


def _query_param(request: Request, name: str) -> str | None:
    qp = getattr(request, "query_params", None)
    if qp is None:
        return None
    try:
        return qp.get(name)
    except Exception:
        return None


def _preview_requested(request: Any, raw: Any = None) -> bool:
    val = _query_param(request, "preview")
    if val is None and isinstance(raw, str):
        val = raw
    return str(val or "").strip().lower() in ("1", "true", "yes")


def _perf_record(name: str, start_ms: float) -> None:
    perf.record(name, round((time.perf_counter() - start_ms) * 1000.0, 3))


_GLOBAL_EVENT_KEYS = (
    "type", "domains", "addresses", "synced_accounts", "exact", "sync_ms", "ts",
)


def _sanitize_global_event(ev: Any) -> dict[str, Any] | None:
    """Old global stream carries coarse metadata only: never OTP or body."""
    if not isinstance(ev, dict) or ev.get("type") != "new_mail":
        return None
    return {k: ev[k] for k in _GLOBAL_EVENT_KEYS if k in ev}


async def _resolve_alias_for_events(request: Request, address: str) -> dict[str, Any]:
    addr = address.strip().lower()
    pool = request.app.state.pg_pool
    async with pool.connection() as conn:
        async with conn.cursor() as cur:
            await cur.execute(
                "SELECT id, account_id, address::text AS address "
                "FROM aliases WHERE lower(address::text) = %s LIMIT 1",
                (addr,),
            )
            row = await cur.fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="alias not found")
    return {
        "id": int(row["id"]),
        "account_id": int(row["account_id"]),
        "address": str(row["address"]),
    }


async def _events_table_exists(pool) -> bool:
    try:
        async with pool.connection() as conn:
            async with conn.cursor() as cur:
                await cur.execute(
                    "SELECT 1 FROM information_schema.tables "
                    "WHERE table_schema = 'public' AND table_name = 'mail_events' LIMIT 1"
                )
                return await cur.fetchone() is not None
    except Exception as exc:
        logger.warning("mail_events table check failed: %s", exc)
        return False


@app.get("/healthz")
async def healthz(request: Request):
    pool = request.app.state.pg_pool
    async with pool.connection() as conn:
        async with conn.cursor() as cur:
            await cur.execute("SELECT 1 AS ok")
            row = await cur.fetchone()
    watcher: MaddyIdleWatcher | None = request.app.state.idle_watcher
    return _no_store_json({
        "status": "ok",
        "engine": "fastapi+psycopg+idle",
        "db": bool(row and row["ok"] == 1),
        "idle": watcher.status_dict() if watcher else {"connected": False},
    })


@app.get(f"{API_PREFIX}/openapi.json", include_in_schema=False, dependencies=[Depends(require_admin)])
async def protected_openapi():
    return JSONResponse(app.openapi())


_SWAGGER_ASSETS_DIR = Path(__file__).resolve().parent / "static" / "swagger-ui"
_SWAGGER_ASSET_TYPES = {
    "swagger-ui-bundle.js": "application/javascript; charset=utf-8",
    "swagger-ui.css": "text/css; charset=utf-8",
}


@app.get(
    f"{API_PREFIX}/docs-assets/{{filename}}",
    include_in_schema=False,
    dependencies=[Depends(require_admin)],
)
async def protected_docs_asset(filename: str):
    media_type = _SWAGGER_ASSET_TYPES.get(filename)
    if not media_type:
        raise HTTPException(status_code=404, detail="asset not found")
    asset_path = _SWAGGER_ASSETS_DIR / filename
    if not asset_path.is_file():
        raise HTTPException(status_code=404, detail="asset missing")
    return Response(
        content=asset_path.read_bytes(),
        media_type=media_type,
        headers={"Cache-Control": "private, max-age=86400"},
    )


@app.get(f"{API_PREFIX}/docs", include_in_schema=False, dependencies=[Depends(require_admin)])
async def protected_docs():
    if (
        (_SWAGGER_ASSETS_DIR / "swagger-ui-bundle.js").is_file()
        and (_SWAGGER_ASSETS_DIR / "swagger-ui.css").is_file()
    ):
        return get_swagger_ui_html(
            openapi_url=f"{API_PREFIX}/openapi.json",
            title="Yuond Mail Box API Docs",
            swagger_js_url=f"{API_PREFIX}/docs-assets/swagger-ui-bundle.js",
            swagger_css_url=f"{API_PREFIX}/docs-assets/swagger-ui.css",
            swagger_favicon_url="",
        )
    return get_swagger_ui_html(
        openapi_url=f"{API_PREFIX}/openapi.json",
        title="Yuond Mail Box API Docs",
    )


@app.get(f"{API_PREFIX}/events", dependencies=[Depends(require_admin)])
async def stream_events(
    request: Request,
    address: str | None = Query(default=None),
):
    headers = getattr(request, "headers", None)
    cookie = headers.get("cookie", "") if headers else ""

    addr_raw = _query_param(request, "address")
    if addr_raw is None and isinstance(address, str):
        addr_raw = address
    addr = str(addr_raw or "").strip().lower()
    if addr:
        alias = await _resolve_alias_for_events(request, addr)

        async def admin_auth_check():
            try:
                client = _get_proxy_http_client(request)
                return await _verify_admin_session(client, cookie)
            except Exception:
                return None

        return live_mail.single_mailbox_stream(
            request,
            alias,
            admin_auth_check,
            heartbeat_s=SSE_HEARTBEAT_S,
            auth_recheck_s=SSE_AUTH_RECHECK_S,
        )

    hub: EventHub = request.app.state.event_hub
    try:
        q = hub.subscribe()
    except EventHubFull:
        raise HTTPException(status_code=429, detail="too many SSE clients")

    async def event_generator():
        last_sent = time.monotonic()
        last_auth_check = time.monotonic()
        auth_errors = 0
        try:
            yield 'event: ready\ndata: {"ok":true}\n\n'
            last_sent = time.monotonic()
            while True:
                if await request.is_disconnected():
                    break
                now = time.monotonic()
                if now - last_auth_check >= SSE_AUTH_RECHECK_S:
                    try:
                        client = _get_proxy_http_client(request)
                        valid = await _verify_admin_session(client, cookie)
                    except Exception:
                        valid = None
                    last_auth_check = time.monotonic()
                    if valid is False:
                        yield "event: revoked\ndata: {}\n\n"
                        return
                    if valid is None:
                        auth_errors += 1
                        if auth_errors >= 3:
                            yield "event: revoked\ndata: {}\n\n"
                            return
                    else:
                        auth_errors = 0
                now = time.monotonic()
                if now - last_sent >= SSE_HEARTBEAT_S:
                    yield ": keepalive\n\n"
                    last_sent = time.monotonic()
                    continue
                remaining_hb = SSE_HEARTBEAT_S - (now - last_sent)
                remaining_auth = SSE_AUTH_RECHECK_S - (now - last_auth_check)
                timeout = max(0.5, min(remaining_hb, remaining_auth))
                timeout = min(SSE_HEARTBEAT_S, timeout)
                try:
                    ev = await asyncio.wait_for(q.get(), timeout=timeout)
                except asyncio.TimeoutError:
                    continue
                ev = await live_mail.redact_idle_global_event(ev, getattr(request.app.state, "reads", None))
                if ev.get("type") == "resync_required":
                    yield "event: resync_required\ndata: {}\n\n"
                    last_sent = time.monotonic()
                    continue
                if ev.get("type") == "vault_changed":
                    yield "event: vault_changed\ndata: {}\n\n"
                    last_sent = time.monotonic()
                    continue
                payload = _sanitize_global_event(ev)
                if payload is not None:
                    yield f"event: new_mail\ndata: {json.dumps(payload, ensure_ascii=False)}\n\n"
                    last_sent = time.monotonic()
        finally:
            hub.unsubscribe(q)

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-store",
            "X-Accel-Buffering": "no",
            "Connection": "keep-alive",
        },
    )


async def _compute_unread_summary(
    pool, reads, filter_addrs: list[str] | None, *, by_alias: bool = False
):
    async with pool.connection() as conn:
        async with conn.cursor() as cur:
            if filter_addrs:
                await cur.execute(
                    """
                    SELECT a.id AS alias_id, lower(a.address::text) AS address, am.message_id
                    FROM alias_messages am
                    JOIN aliases a ON a.id = am.alias_id
                    WHERE lower(a.address::text) = ANY(%s)
                    """,
                    (filter_addrs,),
                )
            else:
                await cur.execute(
                    """
                    SELECT a.id AS alias_id, lower(a.address::text) AS address, am.message_id
                    FROM alias_messages am
                    JOIN aliases a ON a.id = am.alias_id
                    """
                )
            rows = await cur.fetchall()

    vault_ids = await reads.aget_vault_alias_ids()
    read_set = await reads.aget_all_read_pairs()
    summary: dict[Any, dict[str, int]] = {}
    for r in rows:
        addr = r["address"]
        aid = int(r["alias_id"])
        if aid in vault_ids:
            continue
        mid = int(r["message_id"])
        st = summary.setdefault(aid if by_alias else addr, {"total": 0, "unread": 0})
        st["total"] += 1
        if (aid, mid) not in read_set:
            st["unread"] += 1
    return summary


@app.get(f"{API_PREFIX}/arrival-trend", dependencies=[Depends(require_admin)])
async def get_arrival_trend(request: Request):
    return _no_store_json(await arrival_trend.get_arrival_trend(request.app.state.pg_pool))


@app.get(f"{API_PREFIX}/unread", response_model=UnreadSummaryResponse, dependencies=[Depends(require_admin)])
async def get_unread_summary(request: Request, addresses: str | None = Query(default=None)):
    pool = request.app.state.pg_pool
    reads: ReadStateStore = request.app.state.reads
    filter_addrs: list[str] | None = None
    if addresses is not None:
        filter_addrs = [a.strip().lower() for a in addresses.split(",") if a.strip()]
        if not filter_addrs:
            filter_addrs = None
    if _mail_stats is not None:
        return _no_store_json({"summary": await _mail_stats.summary(filter_addrs)})
    if filter_addrs is not None:
        summary = await _compute_unread_summary(pool, reads, filter_addrs)
        return _no_store_json({"summary": summary})
    async with _unread_cache_lock:
        now = time.monotonic()
        cached = _unread_cache.get("summary")
        if cached is not None and float(_unread_cache.get("expires") or 0.0) > now:
            return _no_store_json({"summary": cached})
        summary = await _compute_unread_summary(pool, reads, None)
        _unread_cache["summary"] = summary
        _unread_cache["expires"] = time.monotonic() + UNREAD_CACHE_TTL_S
        return _no_store_json({"summary": summary})


async def _parse_eml_content(content_path: str):
    async with _mime_parse_sem:
        return await asyncio.to_thread(parse_eml_file, MAIL_ARCHIVE_DIR, content_path or "")


async def _clean_message_row_otp(row: dict[str, Any], *, latest: bool = False) -> str:
    return await otp_pipeline.resolve_otp(
        row, latest=latest, root=MAIL_ARCHIVE_DIR, parse_eml=_parse_eml_content, gate=_mime_parse_sem
    )


# This dependency checks the same origin and verifies the live admin session
# without using the ordinary GET auth cache. The query never marks mail read.
@app.get(f"{API_PREFIX}/recent-arrivals", dependencies=[Depends(require_admin_write)])
async def get_recent_arrivals(
    request: Request,
    alias_id: int | None = Query(default=None, ge=1, le=2**63 - 1),
    message_id: int | None = Query(default=None, ge=1, le=2**63 - 1),
):
    if (alias_id is None) != (message_id is None):
        raise HTTPException(status_code=400, detail="both identifiers required")
    return _no_store_json(await recent_arrivals.recent_arrivals(
        request, alias_id=alias_id, message_id=message_id
    ))


class _InboxQuery(BaseModel):
    limit: int = Field(default=30, ge=1, le=100)
    cursor: str | None = Field(default=None, max_length=128)
    after: str | None = Field(default=None, max_length=128)
    account_id: int | None = Field(default=None, ge=1, le=2**63 - 1)
    scope: Literal["all", "external", "vault"] = "all"
    state: Literal["all", "read", "unread"] = "all"
    q: str = Field(default="", max_length=200)


@app.get(f"{API_PREFIX}/inbox", dependencies=[Depends(require_admin_write)])
async def get_inbox(request: Request, filters: Annotated[_InboxQuery, Query()]):
    start = time.perf_counter()
    key = (asyncio.get_running_loop(), id(_get_proxy_http_client(request)))
    slots = _inbox_auth_slots.get(key)
    # Give subsequent groups a chance to pass their own Go checks before
    # the next identical history query starts. No delay under normal load.
    busy = slots is not None and slots.pending >= 2 * _INBOX_AUTH_CONCURRENCY
    body = await inbox.page(request, as_json=True, busy=busy, **filters.model_dump())
    _perf_record("inbox", start)
    return Response(content=body, media_type="application/json", headers={"Cache-Control": "no-store"})


@app.get(f"{API_PREFIX}/messages", response_model=MessagesListResponse, dependencies=[Depends(require_admin)])
async def list_messages(request: Request, address: str = Query(..., min_length=1)):
    addr = address.strip().lower()
    if not addr:
        raise HTTPException(status_code=400, detail="missing address")

    start = time.perf_counter()
    limit_raw = _query_param(request, "limit")
    cursor = _query_param(request, "cursor")
    if limit_raw is not None or cursor is not None:
        limit = int(_safe_int(limit_raw) or 20)
        alias = await _resolve_alias_for_events(request, addr)
        data = await mail_reader.page(request, alias, limit, cursor)
        _perf_record("list_messages", start)
        return _no_store_json(data)

    pool = request.app.state.pg_pool
    reads: ReadStateStore = request.app.state.reads
    async with pool.connection() as conn:
        async with conn.cursor() as cur:
            await cur.execute(
                "SELECT id, address::text AS address FROM aliases WHERE lower(address::text) = %s LIMIT 1",
                (addr,),
            )
            alias = await cur.fetchone()
            if not alias:
                raise HTTPException(status_code=404, detail="alias not found")

            aid = int(alias["id"])
            await cur.execute(
                """
                SELECT m.id, m.subject, m.from_json, m.internal_date,
                       m.content_path, m.content_state, am.otp,
                       COUNT(*) OVER () AS total_count,
                       MAX(am.message_id) OVER () AS max_message_id
                FROM alias_messages am
                JOIN archived_messages m ON m.id = am.message_id
                WHERE am.alias_id = %s
                ORDER BY m.internal_date DESC, m.id DESC
                LIMIT 200
                """,
                (aid,),
            )
            rows = await cur.fetchall()
            if rows:
                first = rows[0]
                if "total_count" in first and "max_message_id" in first:
                    total_count = int(first["total_count"] or 0)
                    max_message_id = int(first["max_message_id"] or 0)
                else:
                    await cur.execute(
                        "SELECT COUNT(*) AS total_count, COALESCE(MAX(message_id), 0) AS max_message_id "
                        "FROM alias_messages WHERE alias_id = %s",
                        (aid,),
                    )
                    count_row = await cur.fetchone()
                    total_count = int(count_row["total_count"]) if count_row else 0
                    max_message_id = int(count_row["max_message_id"]) if count_row else 0
            else:
                total_count = 0
                max_message_id = 0

    read_ids = await reads.aget_read_set(aid)
    msgs: list[dict[str, Any]] = []
    for m in rows:
        try:
            from_list = json.loads(m.get("from_json") or "[]")
        except Exception:
            from_list = []
        msgs.append({
            "id": int(m["id"]),
            "subject": m.get("subject") or "(无主题)",
            "from": format_address_list(from_list) or "-",
            "received_at": format_ts(m.get("internal_date")),
            "otp": await _clean_message_row_otp(m, latest=not msgs),
            "content_state": m.get("content_state") or "",
            "unread": int(m["id"]) not in read_ids,
        })
    _perf_record("list_messages", start)
    return _no_store_json({
        "alias_id": aid,
        "address": alias["address"],
        "messages": msgs,
        "total_count": total_count,
        "max_message_id": max_message_id,
    })


async def _fetch_message_row(pool, addr: str, msg_id: int) -> dict[str, Any]:
    async with pool.connection() as conn:
        async with conn.cursor() as cur:
            await cur.execute(
                """
                SELECT a.id AS alias_id, a.address::text AS address,
                       m.id, m.subject, m.from_json, m.to_json, m.internal_date,
                       m.content_path, m.content_state, am.otp
                FROM alias_messages am
                JOIN aliases a ON a.id = am.alias_id
                JOIN archived_messages m ON m.id = am.message_id
                WHERE lower(a.address::text) = %s AND m.id = %s
                LIMIT 1
                """,
                (addr, msg_id),
            )
            row = await cur.fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="message not found")
    return row


@app.get(f"{API_PREFIX}/messages/{{msg_id}}", dependencies=[Depends(require_admin)])
async def get_message_detail(
    request: Request,
    msg_id: int,
    address: str = Query(..., min_length=1),
    preview: str | None = Query(default=None),
):
    addr = address.strip().lower()
    if not addr:
        raise HTTPException(status_code=400, detail="missing address")

    start = time.perf_counter()
    row = await _fetch_message_row(request.app.state.pg_pool, addr, msg_id)
    aid = int(row["alias_id"])
    html_url = f"{API_PREFIX}/messages/{msg_id}/html?address={urllib.parse.quote(addr)}"
    if _preview_requested(request, preview):
        # Prefetch: full sanitized html, and never marks the message read.
        data = await mail_reader.preview(request, row)
        data["alias_id"] = aid
        data["html_url"] = html_url
        _perf_record("message_detail", start)
        return _no_store_json(data)

    await request.app.state.reads.amark_read(aid, [msg_id])
    invalidate_unread_cache(aid)

    html_body, text_body, attachments = await _parse_eml_content(row.get("content_path") or "")

    try:
        from_list = json.loads(row.get("from_json") or "[]")
    except Exception:
        from_list = []
    try:
        to_list = json.loads(row.get("to_json") or "[]")
    except Exception:
        to_list = []

    _perf_record("message_detail", start)
    return _no_store_json({
        "id": msg_id,
        "alias_id": aid,
        "address": row["address"],
        "subject": row.get("subject") or "(无主题)",
        "from": format_address_list(from_list) or "-",
        "to": format_address_list(to_list) or row["address"],
        "received_at": format_ts(row.get("internal_date")),
        "otp": clean_otp(row.get("otp") or "", row.get("subject") or "", text_body, html_body),
        "has_html": bool(html_body),
        "text": text_body,
        "attachments": attachments,
        "html_url": html_url,
    })


@app.post(f"{API_PREFIX}/messages/{{msg_id}}/read", dependencies=[Depends(require_admin_write)])
async def mark_message_read(
    request: Request,
    msg_id: int,
    address: str = Query(..., min_length=1),
):
    start = time.perf_counter()
    aid = await mail_reader.mark_read(request, address, msg_id)
    invalidate_unread_cache(aid)
    _perf_record("mark_read", start)
    return Response(status_code=204)


@app.post(f"{API_PREFIX}/messages/{{msg_id}}/unread", dependencies=[Depends(require_admin_write)])
async def mark_message_unread(
    request: Request,
    msg_id: int,
    address: str = Query(..., min_length=1),
):
    start = time.perf_counter()
    aid = await inbox.mark_unread(request, address, msg_id)
    invalidate_unread_cache(aid)
    _perf_record("mark_unread", start)
    return Response(status_code=204)


@app.get(f"{API_PREFIX}/messages/{{msg_id}}/html", dependencies=[Depends(require_admin)])
async def get_message_html(request: Request, msg_id: int, address: str = Query(..., min_length=1)):
    addr = address.strip().lower()
    if not addr:
        raise HTTPException(status_code=400, detail="missing address")

    row = await _fetch_message_row(request.app.state.pg_pool, addr, msg_id)
    aid = int(row["alias_id"])
    await request.app.state.reads.amark_read(aid, [msg_id])
    invalidate_unread_cache(aid)

    html_body, text_body, _ = await _parse_eml_content(row.get("content_path") or "")
    doc = build_safe_html_document(html_body, text_body)
    return HTMLResponse(content=doc, status_code=200, headers=MAIL_BODY_HTML_HEADERS)


@app.post(f"{API_PREFIX}/mark-all-read", dependencies=[Depends(require_admin_write)])
async def mark_all_read(request: Request, address: str = Query(..., min_length=1)):
    addr = address.strip().lower()
    if not addr:
        raise HTTPException(status_code=400, detail="missing address")

    pool = request.app.state.pg_pool
    async with pool.connection() as conn:
        async with conn.cursor() as cur:
            await cur.execute(
                "SELECT id FROM aliases WHERE lower(address::text) = %s LIMIT 1",
                (addr,),
            )
            alias = await cur.fetchone()
            if not alias:
                raise HTTPException(status_code=404, detail="alias not found")
            aid = int(alias["id"])
            await cur.execute("SELECT message_id FROM alias_messages WHERE alias_id = %s", (aid,))
            ids = [int(r["message_id"]) for r in await cur.fetchall()]

    await request.app.state.reads.amark_many_read(aid, ids)
    invalidate_unread_cache(aid)
    return _no_store_json({"ok": True})


@app.delete(f"{API_PREFIX}/messages", dependencies=[Depends(require_admin_write)])
async def clear_alias_messages(
    request: Request,
    address: str = Query(..., min_length=1),
    max_message_id: int | None = Query(default=None, ge=1),
):
    addr = address.strip().lower()
    if not addr:
        raise HTTPException(status_code=400, detail="missing address")

    pool = request.app.state.pg_pool
    reads: ReadStateStore = request.app.state.reads
    files_to_remove: list[str] = []
    deleted_ids: list[int] = []
    async with pool.connection() as conn:
        async with conn.cursor() as cur:
            await cur.execute(
                "SELECT id FROM aliases WHERE lower(address::text) = %s LIMIT 1",
                (addr,),
            )
            alias = await cur.fetchone()
            if not alias:
                raise HTTPException(status_code=404, detail="alias not found")
            aid = int(alias["id"])

            if max_message_id is not None:
                await cur.execute(
                    "DELETE FROM alias_messages WHERE alias_id = %s AND message_id <= %s RETURNING message_id",
                    (aid, int(max_message_id)),
                )
            else:
                await cur.execute(
                    "DELETE FROM alias_messages WHERE alias_id = %s RETURNING message_id",
                    (aid,),
                )
            del_rows = await cur.fetchall()
            deleted_ids = sorted({
                int(r["message_id"])
                for r in (del_rows or [])
                if r and r.get("message_id") is not None
            })

            if deleted_ids:
                await cur.execute(
                    "SELECT id, content_path FROM archived_messages WHERE id = ANY(%s)",
                    (deleted_ids,),
                )
                archived_rows = await cur.fetchall()
                candidate_paths = sorted({
                    str(r.get("content_path"))
                    for r in (archived_rows or [])
                    if r and r.get("content_path")
                })
                await cur.execute(
                    """
                    DELETE FROM archived_messages m
                    WHERE m.id = ANY(%s)
                      AND NOT EXISTS (SELECT 1 FROM alias_messages am WHERE am.message_id = m.id)
                    """,
                    (deleted_ids,),
                )
                if candidate_paths:
                    await cur.execute(
                        "SELECT DISTINCT content_path FROM archived_messages WHERE content_path = ANY(%s)",
                        (candidate_paths,),
                    )
                    still_rows = await cur.fetchall()
                    used_paths = {
                        str(r.get("content_path"))
                        for r in (still_rows or [])
                        if r and r.get("content_path")
                    }
                    files_to_remove = [p for p in candidate_paths if p not in used_paths]

            if max_message_id is None:
                await cur.execute("DELETE FROM latest_messages WHERE alias_id = %s", (aid,))
            elif deleted_ids:
                # Only clear latest_messages once no messages remain for the alias;
                # never wipe newly arrived mail during a range delete.
                await cur.execute(
                    """
                    DELETE FROM latest_messages lm
                    WHERE lm.alias_id = %s
                      AND NOT EXISTS (SELECT 1 FROM alias_messages WHERE alias_id = %s)
                    """,
                    (aid, aid),
                )
        await conn.commit()

    removed_files = 0
    for cpath in files_to_remove:
        if await asyncio.to_thread(_safe_remove_archive_file, cpath):
            removed_files += 1

    if max_message_id is None:
        await reads.adelete_alias(aid)
    elif deleted_ids:
        await reads.adelete_messages(aid, deleted_ids)
    invalidate_unread_cache(aid)
    return _no_store_json({
        "cleared": True,
        "count": len(deleted_ids),
        "deleted": len(deleted_ids),
        "deleted_files": removed_files,
    })


@app.delete(f"{API_PREFIX}/messages/{{msg_id}}", dependencies=[Depends(require_admin_write)])
async def delete_single_message(request: Request, msg_id: int, address: str = Query(..., min_length=1)):
    addr = address.strip().lower()
    if not addr:
        raise HTTPException(status_code=400, detail="missing address")

    pool = request.app.state.pg_pool
    remove_cpath = ""
    async with pool.connection() as conn:
        async with conn.cursor() as cur:
            await cur.execute(
                """
                SELECT a.id AS alias_id, m.uid_validity, m.upstream_uid, m.content_path
                FROM alias_messages am
                JOIN aliases a ON a.id = am.alias_id
                JOIN archived_messages m ON m.id = am.message_id
                WHERE lower(a.address::text) = %s AND m.id = %s
                LIMIT 1
                """,
                (addr, msg_id),
            )
            info = await cur.fetchone()
            if not info:
                raise HTTPException(status_code=404, detail="message not found")

            aid = int(info["alias_id"])
            uidv = int(info["uid_validity"])
            uid = int(info["upstream_uid"])
            cpath = info.get("content_path") or ""

            await cur.execute(
                "DELETE FROM alias_messages WHERE alias_id = %s AND message_id = %s",
                (aid, msg_id),
            )
            await cur.execute(
                "DELETE FROM latest_messages WHERE alias_id = %s AND uid_validity = %s AND uid = %s",
                (aid, uidv, uid),
            )
            await cur.execute(
                "SELECT count(*) AS refs FROM alias_messages WHERE message_id = %s",
                (msg_id,),
            )
            refs = await cur.fetchone()
            if refs and int(refs["refs"]) == 0:
                await cur.execute("DELETE FROM archived_messages WHERE id = %s", (msg_id,))
                if cpath:
                    await cur.execute(
                        "SELECT count(*) AS c FROM archived_messages WHERE content_path = %s",
                        (cpath,),
                    )
                    cnt = await cur.fetchone()
                    if cnt and int(cnt["c"]) == 0:
                        remove_cpath = cpath
        await conn.commit()

    if remove_cpath:
        await asyncio.to_thread(_safe_remove_archive_file, remove_cpath)

    await request.app.state.reads.adelete_message(aid, msg_id)
    invalidate_unread_cache(aid)
    return _no_store_json({"deleted": True, "id": msg_id})


ACCOUNTS_DOMAIN_SQL = (
    "SELECT id, name, email::text AS email, enabled, last_sync_status, "
    "lower(imap_username) AS imap_username FROM accounts ORDER BY id"
)
ALIAS_COUNT_BY_DOMAIN_SQL = (
    "SELECT lower(split_part(address::text, '@', 2)) AS domain, count(*) AS c "
    "FROM aliases GROUP BY 1"
)


def _account_domain(row: dict[str, Any]) -> str:
    """Local domain served by this account, or '' for non-relay accounts."""
    imap_user = str(row.get("imap_username") or "").strip().lower()
    if imap_user.startswith("inbox@") and "@" in imap_user:
        return imap_user.split("@", 1)[1]
    email = str(row.get("email") or "").strip().lower()
    if email.startswith("custom@") and "@" in email:
        return email.split("@", 1)[1]
    return ""


@app.get(f"{API_PREFIX}/domains", response_model=DomainsResponse, dependencies=[Depends(require_admin)])
async def list_domains(request: Request):
    helper_available = False
    maddy_domains: list[str] = []
    try:
        res = await asyncio.to_thread(
            call_maddy_helper, MADDY_ADMIN_SOCKET, {"action": "list_domains"}, 10.0
        )
        if res.get("ok"):
            helper_available = True
            maddy_domains = [
                d for d in (str(x).strip().lower() for x in (res.get("domains") or [])) if d
            ]
    except Exception:
        helper_available = False

    pool = request.app.state.pg_pool
    async with pool.connection() as conn:
        async with conn.cursor() as cur:
            await cur.execute(ACCOUNTS_DOMAIN_SQL)
            account_rows = await cur.fetchall()
            await cur.execute(ALIAS_COUNT_BY_DOMAIN_SQL)
            count_rows = await cur.fetchall()

    alias_counts = {
        str(r["domain"] or ""): int(r["c"]) for r in count_rows if r.get("domain")
    }
    accounts_by_domain: dict[str, list[DomainAccountInfo]] = {}
    pg_domains: set[str] = set()
    for row in account_rows:
        domain = _account_domain(row)
        if not domain:
            continue
        pg_domains.add(domain)
        accounts_by_domain.setdefault(domain, []).append(
            DomainAccountInfo(
                account_id=int(row["id"]),
                name=str(row.get("name") or ""),
                email=str(row.get("email") or ""),
                alias_count=alias_counts.get(domain, 0),
                last_sync_status=str(row.get("last_sync_status") or ""),
                enabled=bool(row.get("enabled")),
            )
        )

    watcher: MaddyIdleWatcher | None = request.app.state.idle_watcher
    mailboxes = watcher.status_dict()["mailboxes"] if watcher else {}

    all_domains = sorted(set(maddy_domains) | pg_domains)
    entries: list[DomainEntry] = []
    for domain in all_domains:
        mailbox = f"inbox@{domain}"
        mb = mailboxes.get(mailbox) or {}
        entries.append(
            DomainEntry(
                domain=domain,
                in_maddy=domain in maddy_domains,
                accounts=accounts_by_domain.get(domain, []),
                idle=DomainIdleStatus(
                    mailbox=mailbox,
                    connected=bool(mb.get("connected")),
                    last_error=str(mb.get("last_error") or ""),
                ),
            )
        )

    return _no_store_json(
        DomainsResponse(
            domains=entries,
            mail_host=MADDY_IMAP_SNI,
            helper_available=helper_available,
        ).model_dump()
    )


@app.get(
    f"{API_PREFIX}/domains/check-mx",
    response_model=DomainCheckMxResponse,
    dependencies=[Depends(require_admin)],
)
async def check_domain_mx(domain: str = Query(..., min_length=1)):
    try:
        normalized = validate_domain(domain)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    result = await asyncio.to_thread(check_mx_records, normalized, MADDY_IMAP_SNI)
    return _no_store_json(DomainCheckMxResponse(**result).model_dump())


@app.post(f"{API_PREFIX}/domains", response_model=DomainCreateResponse, dependencies=[Depends(require_admin_write)])
async def create_domain(request: Request, body: DomainCreateRequest):
    try:
        domain = validate_domain(body.domain)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))

    watcher: MaddyIdleWatcher | None = request.app.state.idle_watcher
    if watcher is None:
        raise HTTPException(status_code=503, detail="idle watcher not configured")

    try:
        helper_resp = await asyncio.to_thread(
            call_maddy_helper,
            MADDY_ADMIN_SOCKET,
            {"action": "add_domain", "domain": domain},
        )
    except Exception as exc:
        raise HTTPException(status_code=503, detail=f"maddy helper unavailable: {exc}")
    if not helper_resp.get("ok"):
        raise HTTPException(
            status_code=502, detail=str(helper_resp.get("error") or "add_domain failed")
        )
    mailbox = str(helper_resp.get("mailbox") or f"inbox@{domain}")

    try:
        account = await watcher.create_custom_account(domain, body.name)
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"create account failed: {exc}")

    idle_triggered = False
    try:
        await watcher.trigger_discover()
        idle_triggered = True
    except Exception as exc:
        # shortcut: the discover loop retries within IDLE_DISCOVER_INTERVAL_S.
        logger.warning("trigger_discover failed after creating %s: %s", domain, exc)

    mx = await asyncio.to_thread(check_mx_records, domain, MADDY_IMAP_SNI)

    return _no_store_json(
        DomainCreateResponse(
            ok=True,
            domain=domain,
            mailbox=mailbox,
            account_id=int(account["id"]),
            already_existed=bool(account.get("already_existed")),
            mx_ok=bool(mx.get("mx_ok")),
            mx_records=[MxRecord(**r) for r in (mx.get("records") or [])],
            maddy_ok=True,
            account_ok=True,
            idle_triggered=idle_triggered,
            mx_status=str(mx.get("mx_status") or ""),
        ).model_dump()
    )


VIEW_HTML_HEADERS = {
    "Cache-Control": "no-store",
    "X-Frame-Options": "SAMEORIGIN",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": (
        "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; "
        "connect-src 'self'; frame-src 'self' blob:; img-src * data:; base-uri 'none'"
    ),
}

MAIL_BODY_HTML_HEADERS = {
    "Content-Security-Policy": (
        "sandbox allow-popups allow-popups-to-escape-sandbox; default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; "
        "img-src * data:; font-src data:; base-uri 'none'; form-action 'none'; "
        "frame-ancestors 'self'"
    ),
    "Cache-Control": "no-store",
    "X-Frame-Options": "SAMEORIGIN",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
}


async def require_alias_token(
    request: Request,
    token: str = Query(..., min_length=1),
) -> dict[str, Any]:
    parsed = parse_direct_link_token(token)
    if parsed is None:
        raise HTTPException(status_code=401, detail="unauthorized")
    _version, alias_id, _mac = parsed

    pool = request.app.state.pg_pool
    async with pool.connection() as conn:
        async with conn.cursor() as cur:
            await cur.execute(
                "SELECT id, account_id, address::text AS address, api_key_hash, enabled "
                "FROM aliases WHERE id = %s LIMIT 1",
                (alias_id,),
            )
            row = await cur.fetchone()

    master_key = getattr(request.app.state, "master_key", None)
    if not row or not master_key or not row.get("enabled"):
        raise HTTPException(status_code=401, detail="unauthorized")
    try:
        api_key_hash = bytes(row.get("api_key_hash") or b"")
    except (TypeError, ValueError):
        raise HTTPException(status_code=401, detail="unauthorized")
    if not verify_direct_link_token(master_key, token, alias_id, api_key_hash):
        raise HTTPException(status_code=401, detail="unauthorized")

    return {
        "id": int(row["id"]),
        "account_id": int(row["account_id"]),
        "address": str(row["address"]),
        "token": token,
    }


async def _fetch_view_message(pool, alias_id: int, msg_id: int) -> dict[str, Any]:
    async with pool.connection() as conn:
        async with conn.cursor() as cur:
            await cur.execute(
                """
                SELECT a.id AS alias_id, a.address::text AS address,
                       m.id, m.subject, m.from_json, m.to_json, m.internal_date,
                       m.content_path, m.content_state, am.otp
                FROM alias_messages am
                JOIN aliases a ON a.id = am.alias_id
                JOIN archived_messages m ON m.id = am.message_id
                WHERE am.alias_id = %s AND m.id = %s
                LIMIT 1
                """,
                (alias_id, msg_id),
            )
            row = await cur.fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="message not found")
    return row


async def _lookup_short_alias(request: Request, code: str) -> dict[str, Any] | None:
    if not isinstance(code, str) or not SHORT_CODE_RE.fullmatch(code):
        return None
    reads = getattr(request.app.state, "reads", None)
    if reads is None:
        return None
    rec = await reads.aget_short_link(code)
    if not rec:
        return None
    pool = request.app.state.pg_pool
    async with pool.connection() as conn:
        async with conn.cursor() as cur:
            await cur.execute(
                "SELECT id, account_id, address::text AS address, api_key_hash, enabled "
                "FROM aliases WHERE id = %s LIMIT 1",
                (int(rec["alias_id"]),),
            )
            row = await cur.fetchone()
    if not row:
        try:
            await reads.adelete_short_links_for_alias(int(rec["alias_id"]))
        except Exception:
            pass
        return None
    if not row.get("enabled"):
        return None
    try:
        api_key_hash = bytes(row.get("api_key_hash") or b"")
    except (TypeError, ValueError):
        return None
    if not hmac.compare_digest(api_key_hash.hex(), str(rec["api_key_hash_hex"])):
        try:
            await reads.adelete_short_code(code)
        except Exception:
            pass
        return None
    return {
        "id": int(row["id"]),
        "account_id": int(row["account_id"]),
        "address": str(row["address"]),
        "api_key_hash": api_key_hash,
        "code": code,
    }


async def require_short_code(
    request: Request,
    code: str,
) -> dict[str, Any]:
    alias = await _lookup_short_alias(request, code)
    if alias is None:
        raise HTTPException(status_code=401, detail="unauthorized")
    return alias


async def _public_messages_payload(request: Request, alias: dict[str, Any]) -> JSONResponse:
    limit_raw = _query_param(request, "limit")
    cursor = _query_param(request, "cursor")
    if limit_raw is not None or cursor is not None:
        limit = int(_safe_int(limit_raw) or 20)
        data = await mail_reader.page(request, alias, limit, cursor)
        return _no_store_json({
            "address": data.get("address", alias["address"]),
            "messages": data.get("messages") or [],
            "next_cursor": data.get("next_cursor"),
        })

    aid = int(alias["id"])
    pool = request.app.state.pg_pool
    async with pool.connection() as conn:
        async with conn.cursor() as cur:
            await cur.execute(
                """
                SELECT m.id, m.subject, m.from_json, m.internal_date,
                       m.content_path, m.content_state, am.otp
                FROM alias_messages am
                JOIN archived_messages m ON m.id = am.message_id
                WHERE am.alias_id = %s
                ORDER BY m.internal_date DESC, m.id DESC
                LIMIT 200
                """,
                (aid,),
            )
            rows = await cur.fetchall()

    reads = getattr(request.app.state, "reads", None)
    read_ids = await reads.aget_read_set(aid) if reads is not None else set()
    msgs: list[dict[str, Any]] = []
    for m in rows:
        try:
            from_list = json.loads(m.get("from_json") or "[]")
        except Exception:
            from_list = []
        msgs.append({
            "id": int(m["id"]),
            "subject": m.get("subject") or "(无主题)",
            "from": format_address_list(from_list) or "-",
            "received_at": format_ts(m.get("internal_date")),
            "otp": await _clean_message_row_otp(m, latest=not msgs),
            "content_state": m.get("content_state") or "",
            "unread": int(m["id"]) not in read_ids,
        })
    return _no_store_json({"address": alias["address"], "messages": msgs})


async def _public_message_detail_payload(
    request: Request,
    alias: dict[str, Any],
    msg_id: int,
    html_url: str,
    preview: bool = False,
) -> JSONResponse:
    address = alias["address"]
    row = await _fetch_view_message(request.app.state.pg_pool, int(alias["id"]), msg_id)
    if preview:
        data = await mail_reader.preview(request, row)
        data["html_url"] = html_url
        return _no_store_json(data)

    html_body, text_body, attachments = await _parse_eml_content(row.get("content_path") or "")
    try:
        from_list = json.loads(row.get("from_json") or "[]")
    except Exception:
        from_list = []
    try:
        to_list = json.loads(row.get("to_json") or "[]")
    except Exception:
        to_list = []

    return _no_store_json({
        "id": msg_id,
        "address": address,
        "subject": row.get("subject") or "(无主题)",
        "from": format_address_list(from_list) or "-",
        "to": format_address_list(to_list) or address,
        "received_at": format_ts(row.get("internal_date")),
        "otp": clean_otp(row.get("otp") or "", row.get("subject") or "", text_body, html_body),
        "has_html": bool(html_body),
        "text": text_body,
        "attachments": attachments,
        "html_url": html_url,
    })


async def _public_message_html_response(
    request: Request,
    alias: dict[str, Any],
    msg_id: int,
) -> HTMLResponse:
    row = await _fetch_view_message(request.app.state.pg_pool, int(alias["id"]), msg_id)
    html_body, text_body, _ = await _parse_eml_content(row.get("content_path") or "")
    doc = build_safe_html_document(html_body, text_body)
    return HTMLResponse(content=doc, status_code=200, headers=MAIL_BODY_HTML_HEADERS)


@app.get(f"{PUBLIC_VIEW_PREFIX}", include_in_schema=False)
async def public_view_page_get(
    request: Request,
    token: str | None = Query(default=None),
):
    if token is None or not token.strip():
        return HTMLResponse(content=render_public_token_entry_page(), headers=VIEW_HTML_HEADERS)
    alias = await require_alias_token(request, token=token.strip())
    page = render_public_view_page(alias["address"], token.strip())
    return HTMLResponse(content=page, headers=VIEW_HTML_HEADERS)


@app.get(f"{PUBLIC_VIEW_PREFIX}/messages")
async def public_view_messages(
    request: Request,
    alias: dict[str, Any] = Depends(require_alias_token),
):
    return await _public_messages_payload(request, alias)


@app.get(f"{PUBLIC_VIEW_PREFIX}/messages/{{msg_id}}")
async def public_view_message_detail(
    request: Request,
    msg_id: int,
    token: str = Query(..., min_length=1),
    preview: str | None = Query(default=None),
    alias: dict[str, Any] = Depends(require_alias_token),
):
    quoted_token = urllib.parse.quote(token, safe="")
    html_url = f"{PUBLIC_VIEW_PREFIX}/messages/{msg_id}/html?token={quoted_token}"
    return await _public_message_detail_payload(
        request, alias, msg_id, html_url, preview=_preview_requested(request, preview)
    )


@app.get(f"{PUBLIC_VIEW_PREFIX}/messages/{{msg_id}}/html")
async def public_view_message_html(
    request: Request,
    msg_id: int,
    alias: dict[str, Any] = Depends(require_alias_token),
):
    return await _public_message_html_response(request, alias, msg_id)


def _sse_format_alias_event(ev: dict[str, Any], address: str, account_id: int) -> str | None:
    """Return a minimal SSE frame for this alias only; never leak other addresses."""
    if ev.get("type") != "new_mail":
        return None
    addrs = {
        str(a).strip().lower()
        for a in (ev.get("addresses") or [])
        if str(a).strip()
    }
    exact = bool(ev.get("exact"))
    target = address.strip().lower()
    matched = target in addrs
    if not matched:
        if exact:
            return None
        if addrs:
            return None
        synced: set[int] = set()
        for a in ev.get("synced_accounts") or []:
            try:
                synced.add(int(a))
            except (TypeError, ValueError):
                continue
        matched = int(account_id) in synced
    if not matched:
        return None
    payload = {"type": "new_mail", "ts": int(ev.get("ts") or time.time())}
    return f"event: new_mail\ndata: {json.dumps(payload)}\n\n"


async def _verify_public_alias_token(request: Request, alias_id: int, token: str) -> bool:
    pool = request.app.state.pg_pool
    try:
        async with pool.connection() as conn:
            async with conn.cursor() as cur:
                await cur.execute(
                    "SELECT id, enabled, api_key_hash FROM aliases WHERE id = %s LIMIT 1",
                    (int(alias_id),),
                )
                row = await cur.fetchone()
    except Exception as exc:
        logger.warning("public SSE auth recheck failed alias=%s: %s", alias_id, exc)
        return None
    master_key = getattr(request.app.state, "master_key", None)
    if not row or not master_key or not row.get("enabled"):
        return False
    try:
        api_key_hash = bytes(row.get("api_key_hash") or b"")
    except (TypeError, ValueError):
        return False
    return verify_direct_link_token(master_key, token, int(alias_id), api_key_hash)


async def _verify_short_alias_access(
    request: Request, code: str, alias_id: int | None = None
) -> bool | None:
    # Fail closed unless the caller pins the target alias: a short link that now
    # resolves to another mailbox must never authorize this stream.
    if alias_id is None:
        return False
    try:
        alias = await _lookup_short_alias(request, code)
        if alias is None:
            return False
        return int(alias["id"]) == int(alias_id)
    except Exception as exc:
        logger.warning("short SSE auth recheck failed code=%s: %s", _mask_code(code), exc)
        return None


async def _public_events_response(
    request: Request,
    alias: dict[str, Any],
    auth_check,
) -> StreamingResponse:
    if bool(getattr(request.app.state, "live_mail_active", False)):
        return live_mail.single_mailbox_stream(
            request,
            alias,
            auth_check,
            heartbeat_s=SSE_HEARTBEAT_S,
            auth_recheck_s=SSE_AUTH_RECHECK_S,
            include_server_timing=False,
            per_frame_auth=True,
        )
    hub: EventHub = request.app.state.event_hub
    address = alias["address"]
    account_id = int(alias["account_id"])
    try:
        q = hub.subscribe(address, account_id)
    except EventHubFull:
        raise HTTPException(status_code=429, detail="too many SSE clients")

    async def event_generator():
        last_sent = time.monotonic()
        last_auth_check = time.monotonic()
        auth_errors = 0
        try:
            yield 'event: ready\ndata: {"ok":true}\n\n'
            last_sent = time.monotonic()
            while True:
                if await request.is_disconnected():
                    break
                now = time.monotonic()
                if now - last_auth_check >= SSE_AUTH_RECHECK_S:
                    try:
                        valid = await auth_check()
                    except Exception:
                        valid = None
                    last_auth_check = time.monotonic()
                    if valid is False:
                        yield "event: revoked\ndata: {}\n\n"
                        return
                    if valid is None:
                        auth_errors += 1
                        if auth_errors >= 3:
                            yield "event: revoked\ndata: {}\n\n"
                            return
                    else:
                        auth_errors = 0
                now = time.monotonic()
                if now - last_sent >= SSE_HEARTBEAT_S:
                    yield ": keepalive\n\n"
                    last_sent = time.monotonic()
                    continue
                remaining_hb = SSE_HEARTBEAT_S - (now - last_sent)
                remaining_auth = SSE_AUTH_RECHECK_S - (now - last_auth_check)
                timeout = max(0.5, min(remaining_hb, remaining_auth))
                timeout = min(SSE_HEARTBEAT_S, timeout)
                try:
                    ev = await asyncio.wait_for(q.get(), timeout=timeout)
                except asyncio.TimeoutError:
                    continue
                frame = _sse_format_alias_event(ev, address, account_id)
                if frame:
                    yield frame
                    last_sent = time.monotonic()
        finally:
            hub.unsubscribe(q)

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-store",
            "X-Accel-Buffering": "no",
            "Connection": "keep-alive",
        },
    )


@app.get(f"{PUBLIC_VIEW_PREFIX}/events")
async def public_view_events(
    request: Request,
    alias: dict[str, Any] = Depends(require_alias_token),
):
    token = str(alias.get("token") or "")

    async def auth_check() -> bool:
        return await _verify_public_alias_token(request, int(alias["id"]), token)

    return await _public_events_response(request, alias, auth_check)


@app.get("/", include_in_schema=False)
@app.get("/html", include_in_schema=False)
async def public_short_entry():
    return HTMLResponse(content=render_public_token_entry_page(), headers=VIEW_HTML_HEADERS)


@app.get("/html/{code}", include_in_schema=False)
async def public_short_view_page(
    code: str,
    alias: dict[str, Any] = Depends(require_short_code),
):
    page = render_public_view_page(alias["address"], short_code=code)
    return HTMLResponse(content=page, headers=VIEW_HTML_HEADERS)


@app.get("/html/{code}/messages")
async def public_short_messages(
    request: Request,
    code: str,
    alias: dict[str, Any] = Depends(require_short_code),
):
    return await _public_messages_payload(request, alias)


@app.get("/html/{code}/messages/{msg_id}")
async def public_short_message_detail(
    request: Request,
    code: str,
    msg_id: int,
    preview: str | None = Query(default=None),
    alias: dict[str, Any] = Depends(require_short_code),
):
    html_url = f"/html/{urllib.parse.quote(code, safe='')}/messages/{msg_id}/html"
    return await _public_message_detail_payload(
        request, alias, msg_id, html_url, preview=_preview_requested(request, preview)
    )


@app.get("/html/{code}/messages/{msg_id}/html")
async def public_short_message_html(
    request: Request,
    code: str,
    msg_id: int,
    alias: dict[str, Any] = Depends(require_short_code),
):
    return await _public_message_html_response(request, alias, msg_id)


@app.get("/html/{code}/events")
async def public_short_events(
    request: Request,
    code: str,
    alias: dict[str, Any] = Depends(require_short_code),
):
    alias_id = int(alias["id"])

    async def auth_check() -> bool | None:
        return await _verify_short_alias_access(request, code, alias_id)

    return await _public_events_response(request, alias, auth_check)


@app.get("/json/{code}", include_in_schema=False)
async def public_short_otp(
    request: Request,
    alias: dict[str, Any] = Depends(require_short_code),
):
    master_key = getattr(request.app.state, "master_key", None)
    if not master_key:
        raise HTTPException(status_code=503, detail="master key not configured")
    token = make_otp_token(master_key, int(alias["id"]), bytes(alias["api_key_hash"]))
    url = f"{UAPI_OTP_INTERNAL_URL}?token={urllib.parse.quote(token, safe='')}"
    client = _get_public_http_client(request)
    owns_client = client is None
    if owns_client:
        client = httpx.AsyncClient(
            timeout=httpx.Timeout(10.0, connect=3.0), cookies=_NoOpCookieJar()
        )
    try:
        resp = await client.get(
            url,
            headers={"Accept": "application/json"},
            timeout=httpx.Timeout(10.0, connect=3.0),
        )
    except Exception as exc:
        logger.warning(
            "short otp proxy failed code=%s: %s", _mask_code(alias.get("code")), exc
        )
        raise HTTPException(status_code=502, detail="upstream error")
    finally:
        if owns_client:
            await client.aclose()
    headers = {"Cache-Control": "no-store"}
    resp_headers = getattr(resp, "headers", None)
    if resp_headers is not None:
        retry_after = resp_headers.get("retry-after") or resp_headers.get("Retry-After")
        if retry_after:
            headers["Retry-After"] = str(retry_after)
    try:
        body = resp.json()
    except ValueError:
        body = {"detail": "upstream error"}
        return JSONResponse(
            content=body,
            status_code=502 if resp.status_code < 400 else resp.status_code,
            headers=headers,
        )
    if resp.status_code == 200:
        body = await otp_fast.sanitize(
            request, int(alias["id"]), body, _sanitize_short_otp_response
        )
    return JSONResponse(
        content=body,
        status_code=resp.status_code,
        headers=headers,
    )


async def _sanitize_short_otp_response(
    request: Request, alias_id: int, body: Any
) -> Any:
    """Filter false-positive OTPs (years/URL IDs/non-OTP notices) from /json/{code}."""
    if not isinstance(body, dict):
        return body
    raw_code = str(body.get("code") or "").strip()
    if not raw_code:
        return body
    pool = getattr(request.app.state, "pg_pool", None)
    if pool is None:
        return body
    try:
        async with pool.connection() as conn:
            async with conn.cursor() as cur:
                await cur.execute(
                    """
                    SELECT m.id, m.subject, m.from_json, m.internal_date,
                           m.content_path, am.otp
                    FROM alias_messages am
                    JOIN archived_messages m ON m.id = am.message_id
                    WHERE am.alias_id = %s
                      AND am.otp IS NOT NULL
                      AND am.otp <> ''
                    ORDER BY m.internal_date DESC, m.id DESC
                    LIMIT 10
                    """,
                    (alias_id,),
                )
                rows = await cur.fetchall() or []
    except Exception:
        return body
    if not rows:
        return body

    # Check whether the latest candidate matching Go's code is valid.
    top = rows[0]
    top_cleaned = await _clean_message_row_otp(top)
    if top_cleaned and top_cleaned == raw_code:
        return body

    # Walk recent candidates to find the latest genuine OTP (or return null if none).
    for idx, row in enumerate(rows):
        cleaned = top_cleaned if idx == 0 else await _clean_message_row_otp(row)
        if cleaned:
            updated = dict(body)
            updated["code"] = cleaned
            if isinstance(updated.get("mail"), dict):
                mail_obj = dict(updated["mail"])
                mail_obj["subject"] = row.get("subject") or mail_obj.get("subject") or ""
                if row.get("internal_date"):
                    mail_obj["received_at"] = format_ts(row.get("internal_date"))
                updated["mail"] = mail_obj
            return updated

    updated = dict(body)
    updated["code"] = None
    updated["mail"] = None
    return updated


class ShortLinksBatchRequest(BaseModel):
    addresses: list[str] = Field(default_factory=list, max_length=500)


@app.post(f"{API_PREFIX}/short-links/batch", dependencies=[Depends(require_admin_write)])
async def batch_short_links(request: Request, payload: ShortLinksBatchRequest):
    normalized = []
    seen: set[str] = set()
    for raw in payload.addresses:
        a = str(raw or "").strip().lower()
        if a and "@" in a and a not in seen:
            seen.add(a)
            normalized.append(a)
    if not normalized:
        return _no_store_json({"items": {}, "skipped_vault_addresses": []})

    pool = request.app.state.pg_pool
    async with pool.connection() as conn:
        async with conn.cursor() as cur:
            await cur.execute(
                "SELECT id, address::text AS address, api_key_hash, enabled "
                "FROM aliases WHERE lower(address::text) = ANY(%s)",
                (normalized,),
            )
            rows = await cur.fetchall()

    reads = request.app.state.reads
    vault_ids = await reads.aget_vault_alias_ids()
    origin = PUBLIC_SHORT_ORIGIN.strip().rstrip("/")
    items: dict[str, dict[str, str]] = {}
    skipped_vault_addresses: list[str] = []
    eligible_rows: list[Any] = []
    for row in rows:
        if int(row["id"]) in vault_ids:
            skipped_vault_addresses.append(str(row["address"]))
            continue
        if not row.get("enabled"):
            continue
        eligible_rows.append(row)
    codes_map = await reads.aget_or_create_short_codes_batch([
        (int(row["id"]), bytes(row.get("api_key_hash") or b""))
        for row in eligible_rows
    ])
    for row in eligible_rows:
        addr = str(row["address"]).lower()
        aid = int(row["id"])
        code = codes_map.get(aid)
        if not code:
            continue
        short_view_path = f"/html/{code}"
        short_otp_path = f"/json/{code}"
        items[addr] = {
            "address": str(row["address"]),
            "short_code": code,
            "short_view_path": short_view_path,
            "short_otp_path": short_otp_path,
            "short_view_url": f"{origin}{short_view_path}" if origin else short_view_path,
            "short_otp_url": f"{origin}{short_otp_path}" if origin else short_otp_path,
        }
    return _no_store_json({
        "items": items,
        "skipped_vault_addresses": skipped_vault_addresses,
    })


@app.get(f"{API_PREFIX}/view-link", dependencies=[Depends(require_admin)])
async def get_view_link(request: Request, address: str = Query(..., min_length=1)):
    addr = address.strip().lower()
    if not addr:
        raise HTTPException(status_code=400, detail="missing address")

    pool = request.app.state.pg_pool
    async with pool.connection() as conn:
        async with conn.cursor() as cur:
            await cur.execute(
                "SELECT id, address::text AS address, api_key_hash, enabled "
                "FROM aliases WHERE lower(address::text) = %s LIMIT 1",
                (addr,),
            )
            row = await cur.fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="alias not found")
    reads = request.app.state.reads
    if await reads.ais_vaulted(int(row["id"])):
        return _go_error_json(
            409,
            "VAULT_PROTECTED",
            "该邮箱已加入「自用收藏」隔离库，请在自用收藏中复制链接",
        )
    if not row.get("enabled"):
        raise HTTPException(status_code=409, detail="alias disabled")

    master_key = getattr(request.app.state, "master_key", None)
    if not master_key:
        raise HTTPException(status_code=503, detail="master key not configured")

    token = make_otp_token(
        master_key,
        int(row["id"]),
        bytes(row.get("api_key_hash") or b""),
    )
    quoted = urllib.parse.quote(token, safe="")
    code = await reads.aget_or_create_short_code(
        int(row["id"]),
        bytes(row.get("api_key_hash") or b""),
    )
    origin = PUBLIC_SHORT_ORIGIN.strip().rstrip("/")
    short_view_path = f"/html/{code}"
    short_otp_path = f"/json/{code}"
    return _no_store_json({
        "address": str(row["address"]),
        "view_path": f"{PUBLIC_VIEW_PREFIX}?token={quoted}",
        "json_path": f"{PUBLIC_VIEW_PREFIX}/messages?token={quoted}",
        "short_code": code,
        "short_view_path": short_view_path,
        "short_otp_path": short_otp_path,
        "short_view_url": f"{origin}{short_view_path}" if origin else short_view_path,
        "short_otp_url": f"{origin}{short_otp_path}" if origin else short_otp_path,
    })


# ---------------------------------------------------------------------------
# Self-use vault ("自用收藏隔离库") + protective proxy routes for icloud-api
# ---------------------------------------------------------------------------

_PROXY_REQ_HEADERS = (
    "host",
    "cookie",
    "accept",
    "content-type",
    "x-csrf-token",
    "origin",
    "referer",
    "user-agent",
    "sec-fetch-site",
    "sec-fetch-mode",
    "sec-fetch-dest",
    "x-forwarded-proto",
    "x-forwarded-host",
    "x-forwarded-port",
    "x-real-ip",
    "x-forwarded-for",
)
PROXY_TIMEOUT = httpx.Timeout(30.0, connect=3.0)

VAULT_ALIAS_SQL = (
    "SELECT a.id, a.account_id, a.address::text AS address, a.label, a.enabled, "
    "a.last_sync_status, a.last_synced_at, a.last_accessed_at, "
    "ac.name AS account_name, ac.email::text AS account_email, "
    "ac.imap_username AS imap_username, a.api_key_hash "
    "FROM aliases a LEFT JOIN accounts ac ON ac.id = a.account_id "
    "WHERE a.id = ANY(%s)"
)


def _count_value(row: Any) -> int:
    if row is None:
        return 0
    if isinstance(row, dict):
        for key in ("c", "count", "cnt"):
            if key in row:
                return int(row[key] or 0)
        values = list(row.values())
        return int(values[0] or 0) if values else 0
    if isinstance(row, (tuple, list)):
        return int(row[0] or 0) if row else 0
    return int(row or 0)


def _vault_account_display(name: Any, email: Any, imap_username: Any = "") -> str:
    em = str(email or "").strip().lower()
    if em.startswith("custom@") and "@" in em:
        return "@" + em.split("@", 1)[1]
    nm = str(name or "").strip()
    if nm:
        return nm
    im = str(imap_username or "").strip().lower()
    if im.startswith("inbox@") and "@" in im:
        return "@" + im.split("@", 1)[1]
    return em


async def _upstream_send(
    request: Request,
    method: str,
    upstream_path: str,
    *,
    params: Any = None,
    body: Any = None,
    timeout: Any = None,
):
    client = _get_proxy_http_client(request)
    headers: dict[str, str] = {}
    req_headers = getattr(request, "headers", None)
    if req_headers is not None:
        for name in _PROXY_REQ_HEADERS:
            val = req_headers.get(name)
            if val:
                headers[name] = val
    if "host" not in headers and UAPI_PUBLIC_HOST:
        headers["host"] = UAPI_PUBLIC_HOST
    if "x-forwarded-proto" not in headers and str(headers.get("origin") or "").startswith("https://"):
        headers["x-forwarded-proto"] = "https"
    url = f"{UAPI_INTERNAL_BASE}{upstream_path}"
    try:
        if client is None:
            raise RuntimeError("http client unavailable")
        resp = await client.request(
            method,
            url,
            headers=headers,
            params=params,
            content=body,
            timeout=timeout if timeout is not None else PROXY_TIMEOUT,
        )
    except Exception as exc:
        logger.warning("upstream proxy failed %s %s: %s", method, upstream_path, exc)
        return None, _go_error_json(502, "UPSTREAM_ERROR", "上游服务暂时不可用")
    return resp, None


def _proxy_response_from_upstream(resp: Any) -> Response:
    headers: dict[str, str] = {}
    set_cookies: list[str] = []
    raw_headers = getattr(resp, "headers", None)
    if raw_headers is not None:
        for key in ("content-type", "cache-control"):
            val = raw_headers.get(key)
            if val:
                headers[key] = str(val)
        get_list = getattr(raw_headers, "get_list", None)
        if callable(get_list):
            try:
                set_cookies = [str(c) for c in get_list("set-cookie")]
            except Exception:
                set_cookies = []
        else:
            single = raw_headers.get("set-cookie")
            if single:
                set_cookies = [str(single)]
    content = getattr(resp, "content", b"")
    if isinstance(content, str):
        content = content.encode("utf-8")
    out = Response(
        content=content if content is not None else b"",
        status_code=int(getattr(resp, "status_code", 502)),
        headers=headers,
    )
    for cookie in set_cookies:
        out.headers.append("set-cookie", cookie)
    return out


async def _proxy_to_uapi(
    request: Request,
    method: str,
    upstream_path: str,
    *,
    params: Any = None,
    body: Any = None,
):
    resp, err = await _upstream_send(
        request, method, upstream_path, params=params, body=body
    )
    if err is not None:
        return err
    return _proxy_response_from_upstream(resp)


class VaultCreateRequest(BaseModel):
    alias_id: int | None = Field(default=None, ge=1)
    address: str = ""
    note: str = ""


class VaultNoteUpdateRequest(BaseModel):
    note: str = ""


@app.get(f"{API_PREFIX}/vault", dependencies=[Depends(require_admin)])
async def list_vault_aliases(
    request: Request,
    account_id: int | None = Query(default=None, ge=1),
    query: str | None = Query(default=None),
):
    reads: ReadStateStore = request.app.state.reads
    vault_rows = await reads.alist_vault_aliases()
    if not vault_rows:
        return _no_store_json({
            "items": [],
            "total_vault_count": 0,
            "account_vault_count": 0,
            "account_counts": {},
        })
    vault_ids = [int(r["alias_id"]) for r in vault_rows]
    pool = request.app.state.pg_pool
    async with pool.connection() as conn:
        async with conn.cursor() as cur:
            await cur.execute(VAULT_ALIAS_SQL, (vault_ids,))
            pg_rows = await cur.fetchall() or []

    pg_by_id = {int(r["id"]): r for r in pg_rows}
    total_vault_count = len(pg_rows)
    account_counts: dict[str, int] = {}
    for r in pg_rows:
        key = str(int(r["account_id"]))
        account_counts[key] = account_counts.get(key, 0) + 1

    query_norm = str(query or "").strip().lower()
    matched_entries: list[tuple[int, dict[str, Any], dict[str, Any]]] = []
    for vrow in vault_rows:
        aid = int(vrow["alias_id"])
        prow = pg_by_id.get(aid)
        if prow is None:
            continue
        address = str(prow.get("address") or "")
        account_email = str(prow.get("account_email") or "")
        account_name = _vault_account_display(
            prow.get("account_name"), account_email, prow.get("imap_username")
        )
        note = str(vrow.get("note") or "")
        if account_id is not None and int(prow["account_id"]) != int(account_id):
            continue
        if query_norm:
            haystack = " ".join([
                address,
                note,
                str(prow.get("label") or ""),
                account_name,
                account_email,
            ]).lower()
            if query_norm not in haystack:
                continue
        matched_entries.append((aid, vrow, prow))

    matched_ids = [aid for aid, _vrow, _prow in matched_entries]
    totals: dict[int, dict[str, int]] = {}
    latest_by_alias: dict[int, Any] = {}
    read_pairs: set[tuple[int, int]] = set()
    codes_map: dict[int, str] = {}
    if matched_ids:
        async with pool.connection() as conn:
            async with conn.cursor() as cur:
                await cur.execute(
                    "SELECT am.alias_id, COUNT(*) AS total, "
                    "MAX(m.internal_date) AS latest_received_at "
                    "FROM alias_messages am "
                    "JOIN archived_messages m ON m.id = am.message_id "
                    "WHERE am.alias_id = ANY(%s) GROUP BY am.alias_id",
                    (matched_ids,),
                )
                stats_rows = await cur.fetchall() or []
                await cur.execute(
                    "SELECT am.alias_id, am.message_id FROM alias_messages am "
                    "WHERE am.alias_id = ANY(%s)",
                    (matched_ids,),
                )
                msg_rows = await cur.fetchall() or []
        stats_ids: set[int] = set()
        for sr in stats_rows:
            aid = int(sr["alias_id"])
            stats_ids.add(aid)
            totals[aid] = {"total": int(sr.get("total") or 0), "unread": 0}
            latest_by_alias[aid] = sr.get("latest_received_at")
        read_pairs = await reads.aget_read_pairs_for_aliases(matched_ids)
        for mr in msg_rows:
            aid = int(mr["alias_id"])
            mid = int(mr["message_id"])
            st = totals.setdefault(aid, {"total": 0, "unread": 0})
            if aid not in stats_ids:
                st["total"] += 1
            if (aid, mid) not in read_pairs:
                st["unread"] += 1
        codes_map = await reads.aget_or_create_short_codes_batch([
            (aid, bytes(prow.get("api_key_hash") or b""))
            for aid, _vrow, prow in matched_entries
        ])

    origin = PUBLIC_SHORT_ORIGIN.strip().rstrip("/")
    items: list[dict[str, Any]] = []
    for aid, vrow, prow in matched_entries:
        code = codes_map.get(aid, "")
        view_path = f"/html/{code}"
        otp_path = f"/json/{code}"
        address = str(prow.get("address") or "")
        account_email = str(prow.get("account_email") or "")
        account_name = _vault_account_display(
            prow.get("account_name"), account_email, prow.get("imap_username")
        )
        counts = totals.get(aid, {"total": 0, "unread": 0})
        items.append({
            "id": aid,
            "alias_id": aid,
            "address": address,
            "account_id": int(prow["account_id"]),
            "account_name": account_name,
            "account_email": account_email,
            "label": str(prow.get("label") or ""),
            "enabled": bool(prow.get("enabled")),
            "last_sync_status": str(prow.get("last_sync_status") or ""),
            "last_synced_at": format_ts(prow.get("last_synced_at")),
            "last_accessed_at": format_ts(prow.get("last_accessed_at")),
            "latest_received_at": format_ts(latest_by_alias.get(aid)),
            "note": str(vrow.get("note") or ""),
            "created_at": int(vrow.get("created_at") or 0),
            "short_code": code,
            "short_view_url": f"{origin}{view_path}" if origin else view_path,
            "short_otp_url": f"{origin}{otp_path}" if origin else otp_path,
            "total": int(counts["total"]),
            "unread": int(counts["unread"]),
        })

    account_vault_count = (
        account_counts.get(str(account_id), 0)
        if account_id is not None
        else total_vault_count
    )
    return _no_store_json({
        "items": items,
        "total_vault_count": total_vault_count,
        "account_vault_count": account_vault_count,
        "account_counts": account_counts,
    })


@app.post(f"{API_PREFIX}/vault", dependencies=[Depends(require_admin_write)])
async def create_vault_alias(request: Request, body: VaultCreateRequest):
    pool = request.app.state.pg_pool
    reads: ReadStateStore = request.app.state.reads
    row = None
    async with pool.connection() as conn:
        async with conn.cursor() as cur:
            if body.alias_id is not None:
                await cur.execute(
                    "SELECT id, account_id, address::text AS address "
                    "FROM aliases WHERE id = %s LIMIT 1",
                    (int(body.alias_id),),
                )
                row = await cur.fetchone()
            else:
                addr = str(body.address or "").strip().lower()
                if addr:
                    await cur.execute(
                        "SELECT id, account_id, address::text AS address "
                        "FROM aliases WHERE lower(address::text) = %s LIMIT 1",
                        (addr,),
                    )
                    row = await cur.fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="alias not found")
    async with _vault_mutex(
        account_id=int(row["account_id"]), alias_id=int(row["id"])
    ):
        item = await reads.aadd_vault_alias(
            int(row["id"]), str(row["address"]), int(row["account_id"]), body.note
        )
        total = len(await reads.aget_vault_alias_ids())
    invalidate_unread_cache(int(row["id"]))
    return _no_store_json({"ok": True, "item": item, "total_vault_count": total})


@app.patch(f"{API_PREFIX}/vault/{{alias_id}}", dependencies=[Depends(require_admin_write)])
async def update_vault_alias_note(
    request: Request, alias_id: int, body: VaultNoteUpdateRequest
):
    reads: ReadStateStore = request.app.state.reads
    updated = await reads.aupdate_vault_note(alias_id, body.note)
    if updated is None:
        raise HTTPException(status_code=404, detail="vault alias not found")
    return _no_store_json({"ok": True, "item": updated})


@app.delete(f"{API_PREFIX}/vault/{{alias_id}}", dependencies=[Depends(require_admin_write)])
async def delete_vault_alias(request: Request, alias_id: int):
    reads: ReadStateStore = request.app.state.reads
    vrow = await reads.aget_vault_alias(alias_id)
    acc_id = int(vrow["account_id"]) if vrow else None
    async with _vault_mutex(account_id=acc_id, alias_id=alias_id):
        removed = await reads.aremove_vault_alias(alias_id)
    invalidate_unread_cache(alias_id)
    return _no_store_json({"ok": True, "removed": removed, "alias_id": alias_id})


async def _fetch_uapi_session_csrf(
    request: Request, client
) -> tuple[dict[str, str] | None, JSONResponse | None]:
    req_headers = getattr(request, "headers", None)
    cookie = req_headers.get("cookie", "") if req_headers else ""
    host = (
        (req_headers.get("x-forwarded-host") if req_headers else None)
        or (req_headers.get("host") if req_headers else None)
        or UAPI_PUBLIC_HOST
    )
    proto = (req_headers.get("x-forwarded-proto") if req_headers else None) or "https"
    origin = (
        (req_headers.get("origin") if req_headers else None)
        or f"{proto}://{host}"
    )
    csrf_token = req_headers.get("x-csrf-token", "") if req_headers else ""
    base_headers: dict[str, str] = {
        "host": host,
        "x-forwarded-proto": proto,
        "origin": origin,
        "accept": "application/json",
    }
    if cookie:
        base_headers["cookie"] = cookie
    for passthrough in (
        "referer",
        "user-agent",
        "x-real-ip",
        "x-forwarded-for",
        "x-forwarded-port",
        "sec-fetch-site",
    ):
        val = req_headers.get(passthrough) if req_headers else None
        if val:
            base_headers[passthrough] = val

    if not csrf_token:
        csrf_error = _go_error_json(
            502, "CSRF_FETCH_FAILED", "获取会话校验令牌失败，请刷新页面后重试"
        )
        try:
            csrf_resp = await client.request(
                "GET",
                f"{UAPI_INTERNAL_BASE}/auth/session",
                headers=base_headers,
                timeout=PROXY_TIMEOUT,
            )
        except Exception as exc:
            logger.warning("csrf fetch failed: %s", exc)
            return None, csrf_error
        if int(getattr(csrf_resp, "status_code", 0)) != 200:
            return None, csrf_error
        try:
            cdata = csrf_resp.json()
        except Exception:
            return None, csrf_error
        data_obj = cdata.get("data") if isinstance(cdata, dict) else None
        csrf_token = str(
            (data_obj.get("csrf_token") if isinstance(data_obj, dict) else "")
            or (cdata.get("csrf_token") if isinstance(cdata, dict) else "")
            or ""
        )
        if not csrf_token:
            return None, csrf_error
        raw_hdrs = getattr(csrf_resp, "headers", None)
        if raw_hdrs is not None:
            get_list = getattr(raw_hdrs, "get_list", None)
            if callable(get_list):
                try:
                    set_cookies = [str(c) for c in get_list("set-cookie")]
                except Exception:
                    set_cookies = []
            else:
                single = raw_hdrs.get("set-cookie")
                set_cookies = [str(single)] if single else []
            if set_cookies:
                jar: dict[str, str] = {}
                for part in str(base_headers.get("cookie") or "").split(";"):
                    if "=" in part:
                        k, v = part.split("=", 1)
                        jar[k.strip()] = v.strip()
                allowlist = {"icloud_admin_session", "icloud_api_login_csrf"}
                for sc in set_cookies:
                    first = str(sc or "").split(";", 1)[0]
                    if "=" in first:
                        k, v = first.split("=", 1)
                        name = k.strip()
                        if name in allowlist:
                            jar[name] = v.strip()
                if jar:
                    base_headers["cookie"] = "; ".join(
                        f"{k}={v}" for k, v in jar.items()
                    )

    base_headers["x-csrf-token"] = csrf_token
    return base_headers, None


@app.delete(f"{API_PREFIX}/vault/{{alias_id}}/alias", dependencies=[Depends(require_admin_write)])
async def purge_vaulted_alias(request: Request, alias_id: int):
    """Permanently delete a vaulted alias directly from inside the Self-Use Vault."""
    reads: ReadStateStore = request.app.state.reads
    vrow = await reads.aget_vault_alias(alias_id)
    acc_id = int(vrow["account_id"]) if vrow else None
    async with _vault_mutex(account_id=acc_id, alias_id=alias_id):
        if not await reads.ais_vaulted(alias_id):
            raise HTTPException(status_code=404, detail="vault alias not found")

        client = _get_proxy_http_client(request)
        if client is None:
            return _go_error_json(502, "UPSTREAM_ERROR", "上游服务暂时不可用")

        base_headers, err = await _fetch_uapi_session_csrf(request, client)
        if err is not None:
            return err

        try:
            resp = await client.request(
                "DELETE",
                f"{UAPI_INTERNAL_BASE}/aliases/{alias_id}",
                headers=base_headers,
                timeout=PROXY_TIMEOUT,
            )
        except Exception as exc:
            logger.warning("vault purge upstream delete failed alias=%s: %s", alias_id, exc)
            return _go_error_json(502, "UPSTREAM_ERROR", "删除请求失败，请稍后重试")

        status = int(getattr(resp, "status_code", 502))
        if status in (200, 204):
            try:
                await reads.adelete_alias_all_state(alias_id)
            except Exception as exc:
                logger.warning("vault purge sqlite cleanup failed alias=%s: %s", alias_id, exc)
            invalidate_unread_cache(alias_id)
            return _no_store_json({"ok": True, "deleted": True, "alias_id": alias_id})
        return _proxy_response_from_upstream(resp)


class VaultBatchDeleteRequest(BaseModel):
    alias_ids: list[int] = Field(..., min_length=1, max_length=200)


@app.post(f"{API_PREFIX}/vault/batch-delete", dependencies=[Depends(require_admin_write)])
async def batch_delete_vaulted_aliases(request: Request, body: VaultBatchDeleteRequest):
    reads: ReadStateStore = request.app.state.reads
    ids = [int(x) for x in dict.fromkeys(body.alias_ids) if int(x) > 0]
    if not ids:
        return _go_error_json(400, "INVALID_ARGUMENT", "缺少有效的邮箱 ID")
    client = _get_proxy_http_client(request)
    if client is None:
        return _go_error_json(502, "UPSTREAM_ERROR", "上游服务暂时不可用")
    base_headers, err = await _fetch_uapi_session_csrf(request, client)
    if err is not None:
        return err
    pool = getattr(request.app.state, "pg_pool", None)
    sem = asyncio.Semaphore(4)

    async def _process(aid: int):
        async with sem:
            acc_id = await _lookup_alias_account_id(pool, aid)
            async with _vault_mutex(account_id=acc_id, alias_id=aid):
                if not await reads.ais_vaulted(aid):
                    return ("skipped", aid, None)
                try:
                    resp = await client.request(
                        "DELETE",
                        f"{UAPI_INTERNAL_BASE}/aliases/{aid}",
                        headers=base_headers,
                        timeout=PROXY_TIMEOUT,
                    )
                except Exception as exc:
                    logger.warning(
                        "vault batch delete upstream failed alias=%s: %s", aid, exc
                    )
                    return (
                        "failed",
                        aid,
                        {
                            "alias_id": aid,
                            "status": 502,
                            "message": "删除请求失败，请稍后重试",
                        },
                    )
                status = int(getattr(resp, "status_code", 502))
                if status in (200, 204):
                    try:
                        await reads.adelete_alias_all_state(aid)
                    except Exception as exc:
                        logger.warning(
                            "vault batch delete sqlite cleanup failed alias=%s: %s", aid, exc
                        )
                        return (
                            "failed",
                            aid,
                            {
                                "alias_id": aid,
                                "status": status,
                                "message": "清理本地记录失败",
                            },
                        )
                    return ("deleted", aid, None)
                msg = ""
                try:
                    payload = resp.json()
                except Exception:
                    payload = None
                if isinstance(payload, dict):
                    err_obj = payload.get("error")
                    if isinstance(err_obj, dict):
                        msg = str(err_obj.get("message") or err_obj.get("code") or "")
                    elif isinstance(err_obj, str):
                        msg = err_obj
                    if not msg:
                        msg = str(payload.get("message") or payload.get("detail") or "")
                if not msg:
                    msg = f"上游返回状态 {status}"
                return (
                    "failed",
                    aid,
                    {"alias_id": aid, "status": status, "message": msg},
                )

    results = await asyncio.gather(*[_process(aid) for aid in ids])
    deleted_ids: list[int] = []
    failed: list[dict[str, Any]] = []
    skipped: list[int] = []
    for kind, aid, info in results:
        if kind == "deleted":
            deleted_ids.append(int(aid))
        elif kind == "failed":
            failed.append(info)
        else:
            skipped.append(int(aid))
    if deleted_ids:
        invalidate_unread_cache()
    return _no_store_json({
        "ok": len(failed) == 0,
        "deleted_ids": deleted_ids,
        "deleted_count": len(deleted_ids),
        "failed": failed,
        "skipped": skipped,
    })


def _alias_list_number(value: Any) -> int:
    if type(value) is int or (
        isinstance(value, str) and value.isascii() and value.isdecimal()
    ):
        number = int(value)
        if 0 <= number <= 2**63 - 1:
            return number
    raise ValueError("Invalid alias list number")


async def _filtered_alias_list(request: Request):
    qp = request.query_params
    mode = qp["filter"]
    if mode not in ("all", "custom", "icloud", "unread"):
        return _go_error_json(400, "INVALID_ARGUMENT", "参数 filter 无效")
    try:
        limit = _alias_list_number(qp.get("limit", "20"))
        offset = _alias_list_number(qp.get("offset", "0"))
        account_id = _alias_list_number(qp["account_id"]) if "account_id" in qp else None
        if not 1 <= limit <= 500 or account_id == 0:
            raise ValueError
    except ValueError:
        return _go_error_json(400, "INVALID_ARGUMENT", "主号或分页参数无效")

    base = [(key, qp[key]) for key in ("account_id", "query") if key in qp]
    deadline = time.monotonic() + 25.0
    # The upstream owns alias ordering, search semantics and credential fields.
    # Keep only the requested page of full records. Never cache upstream secrets.
    reads = request.app.state.reads
    pool = request.app.state.pg_pool
    try:
        vault_ids = set(await reads.aget_vault_alias_ids())
        if _mail_stats is not None:
            unread = await _mail_stats.unread_by_alias()
        else:
            summary = await _compute_unread_summary(pool, reads, None, by_alias=True)
            unread = {aid: stat["unread"] for aid, stat in summary.items() if stat["unread"]}
        async with pool.connection() as conn:
            async with conn.cursor() as cur:
                await cur.execute(
                    "SELECT id, to_jsonb(ac)->>'mailbox_type' AS mailbox_type, email::text AS email, imap_username FROM accounts ac"
                )
                custom = {int(row["id"]): _is_custom_account(row) for row in await cur.fetchall()}
    except Exception as exc:
        logger.warning("Alias statistics unavailable: %s", type(exc).__name__)
        return _go_error_json(503, "ALIAS_STATS_UNAVAILABLE", "暂时无法获取完整邮箱统计")

    counts = {"all": 0, "unread": 0, "custom": 0, "icloud": 0}
    page_items = []
    seen: set[int] = set()
    total = None
    for _ in range(80):
        remaining = deadline - time.monotonic()
        if remaining <= 0.2:
            break
        resp, err = await _upstream_send(
            request, "GET", "/aliases",
            params=base + [("limit", "500"), ("offset", str(len(seen)))],
            timeout=httpx.Timeout(min(15.0, remaining), connect=3.0),
        )
        if err is not None:
            return err
        if resp.status_code != 200:
            if not 200 <= resp.status_code < 300:
                return _proxy_response_from_upstream(resp)
            return _go_error_json(502, "UPSTREAM_INVALID_RESPONSE", "上游列表响应不完整")
        try:
            payload = resp.json()
            data = payload["data"]
            page = data["items"]
            pagination = data["pagination"]
            page_total = _alias_list_number(pagination["total"])
            if total is None:
                total = page_total
            if (page_total != total or not isinstance(page, list) or len(page) > 500
                    or _alias_list_number(pagination["offset"]) != len(seen)):
                raise ValueError
            for item in page:
                aid = _alias_list_number(item["id"])
                owner = _alias_list_number(item["account_id"])
                if not aid or aid in seen or not owner or (
                    account_id is not None and owner != account_id
                ):
                    raise ValueError
                seen.add(aid)
                if aid in vault_ids:
                    continue
                if owner not in custom:
                    raise ValueError
                kind = "custom" if custom[owner] else "icloud"
                count = unread.get(aid, 0)
                counts["all"] += 1
                counts[kind] += 1
                counts["unread"] += int(count > 0)
                if (mode in ("all", kind) or (mode == "unread" and count > 0)) and (
                    offset < counts[mode] <= offset + limit
                ):
                    page_items.append({**item, "unread": count})
            if len(seen) > total or pagination["has_more"] is not (len(seen) < total):
                raise ValueError
            if len(seen) == total:
                break
            if not page:
                raise ValueError
        except (KeyError, TypeError, ValueError):
            return _go_error_json(502, "UPSTREAM_INVALID_RESPONSE", "上游列表响应不完整")

    if len(seen) != total:
        return _go_error_json(
            503, "PAGINATION_BUDGET_EXCEEDED", "分页深度超过上限，请使用关键词或主号筛选"
        )
    try:
        if vault_ids != set(await reads.aget_vault_alias_ids()):
            return _go_error_json(503, "VAULT_CHANGED", "自用收藏已变化，请重试")
    except Exception as exc:
        logger.warning("Alias vault check failed: %s", type(exc).__name__)
        return _go_error_json(503, "VAULT_CHECK_FAILED", "无法校验自用收藏保护状态")
    matched = counts[mode]
    return _no_store_json({"data": {
        "items": page_items,
        "counts": counts,
        "pagination": {
            "limit": limit, "offset": offset,
            "total": matched, "has_more": offset + len(page_items) < matched,
        },
    }})


@app.get(f"{ADMIN_PREFIX}/api/v1/aliases", dependencies=[Depends(require_admin)])
async def proxy_uapi_list_aliases(request: Request):
    reads = request.app.state.reads
    qp = request.query_params
    for key in ("account_id", "query", "limit", "offset", "filter"):
        if len(qp.getlist(key)) > 1:
            return _go_error_json(
                400, "INVALID_ARGUMENT", f"参数 {key} 不允许重复"
            )
    if "filter" in qp:
        return await _filtered_alias_list(request)
    norm_params: list[tuple[str, str]] = []
    seen_keys: set[str] = set()
    for key, val in qp.multi_items():
        if key in seen_keys:
            continue
        seen_keys.add(key)
        norm_params.append((key, val))

    vault_ids = await reads.aget_vault_alias_ids()
    if not vault_ids:
        return await _proxy_to_uapi(
            request, "GET", "/aliases", params=norm_params
        )

    limit = _safe_int(qp.get("limit"), 20)
    if limit is None:
        limit = 20
    limit = max(1, min(500, int(limit)))
    offset = max(0, int(_safe_int(qp.get("offset"), 0) or 0))
    raw_account = qp.get("account_id")
    account_id = _safe_int(raw_account) if raw_account not in (None, "") else None
    query_str = str(qp.get("query") or "").strip()

    vault_id_list = sorted(int(x) for x in vault_ids)
    pool = request.app.state.pg_pool
    try:
        async with pool.connection() as conn:
            async with conn.cursor() as cur:
                if account_id is not None:
                    await cur.execute(
                        "SELECT COUNT(*) AS c FROM aliases "
                        "WHERE id = ANY(%s) AND account_id = %s",
                        (vault_id_list, int(account_id)),
                    )
                else:
                    await cur.execute(
                        "SELECT COUNT(*) AS c FROM aliases WHERE id = ANY(%s)",
                        (vault_id_list,),
                    )
                crow = await cur.fetchone()
        vault_in_scope = _count_value(crow)
    except Exception as exc:
        logger.warning("vault scope lookup failed: %s", exc)
        return _go_error_json(503, "VAULT_CHECK_FAILED", "无法校验自用收藏保护状态")

    if vault_in_scope == 0:
        return await _proxy_to_uapi(
            request, "GET", "/aliases", params=norm_params
        )

    base_params = [
        (k, v) for k, v in norm_params if k not in ("limit", "offset")
    ]
    u_limit = 500 if (offset + limit > 200) else min(500, max(limit + vault_in_scope, 200))
    deadline = time.monotonic() + 25.0
    max_pages = 80
    budget_exceeded = False
    non_vaulted: list[Any] = []
    upstream_total = 0
    reached_end = False
    u_offset = 0
    for _ in range(max_pages):
        rem = deadline - time.monotonic()
        if rem <= 0.2:
            budget_exceeded = True
            break
        params = base_params + [
            ("limit", str(u_limit)),
            ("offset", str(u_offset)),
        ]
        resp, err = await _upstream_send(
            request,
            "GET",
            "/aliases",
            params=params,
            timeout=httpx.Timeout(min(15.0, rem), connect=3.0),
        )
        if err is not None:
            return err
        status = int(getattr(resp, "status_code", 0))
        if status != 200:
            return _proxy_response_from_upstream(resp)
        try:
            payload = resp.json()
        except Exception:
            return _go_error_json(
                502,
                "UPSTREAM_INVALID_RESPONSE",
                "上游列表响应格式异常，已拦截以保护自用收藏",
            )
        data = payload.get("data") if isinstance(payload, dict) else None
        if not isinstance(data, dict) or not isinstance(data.get("items"), list):
            return _go_error_json(
                502,
                "UPSTREAM_INVALID_RESPONSE",
                "上游列表响应格式异常，已拦截以保护自用收藏",
            )
        u_items = data["items"]
        pag = data.get("pagination") if isinstance(data.get("pagination"), dict) else {}
        parsed_total = _safe_int(pag.get("total"))
        if parsed_total is not None:
            upstream_total = int(parsed_total)
        u_has_more = bool(pag.get("has_more"))
        for item in u_items:
            if not isinstance(item, dict):
                continue
            iid = _safe_int(item.get("id"))
            if iid is None or iid <= 0 or iid in vault_ids:
                continue
            non_vaulted.append(item)
        reached_end = (not u_has_more) or len(u_items) == 0
        if len(non_vaulted) >= offset + limit or reached_end:
            break
        new_offset = u_offset + len(u_items)
        if new_offset <= u_offset:
            reached_end = True
            break
        u_offset = new_offset

    if not reached_end and len(non_vaulted) < offset + limit:
        return _go_error_json(
            503,
            "PAGINATION_BUDGET_EXCEEDED",
            "分页深度超过上限，请使用关键词或主号筛选",
        )

    page_items = non_vaulted[offset : offset + limit]
    if reached_end:
        filtered_total = len(non_vaulted)
    elif not query_str:
        filtered_total = max(offset + len(page_items), upstream_total - vault_in_scope)
    else:
        escaped = (
            query_str.replace("\\", "\\\\")
            .replace("%", "\\%")
            .replace("_", "\\_")
        )
        pattern = f"%{escaped}%"
        try:
            async with pool.connection() as conn:
                async with conn.cursor() as cur:
                    if account_id is not None:
                        await cur.execute(
                            "SELECT COUNT(*) AS c FROM aliases WHERE id = ANY(%s) "
                            "AND account_id = %s "
                            "AND (address::text ILIKE %s ESCAPE '\\' OR COALESCE(label, '') ILIKE %s ESCAPE '\\')",
                            (vault_id_list, int(account_id), pattern, pattern),
                        )
                    else:
                        await cur.execute(
                            "SELECT COUNT(*) AS c FROM aliases WHERE id = ANY(%s) "
                            "AND (address::text ILIKE %s ESCAPE '\\' OR COALESCE(label, '') ILIKE %s ESCAPE '\\')",
                            (vault_id_list, pattern, pattern),
                        )
                    mrow = await cur.fetchone()
            matched_vault_count = _count_value(mrow)
        except Exception as exc:
            logger.warning("vault query count failed: %s", exc)
            return _go_error_json(503, "VAULT_CHECK_FAILED", "无法校验自用收藏保护状态")
        filtered_total = max(
            offset + len(page_items), upstream_total - matched_vault_count
        )

    if reached_end:
        has_more = (offset + len(page_items)) < len(non_vaulted)
    else:
        has_more = (offset + len(page_items)) < filtered_total

    return _no_store_json({
        "data": {
            "items": page_items,
            "pagination": {
                "limit": limit,
                "offset": offset,
                "total": filtered_total,
                "has_more": has_more,
            },
        }
    })


@app.delete(
    f"{ADMIN_PREFIX}/api/v1/aliases/{{alias_id}}",
    dependencies=[Depends(require_admin_write)],
)
async def proxy_uapi_delete_alias(request: Request, alias_id: int):
    reads = request.app.state.reads
    pool = getattr(request.app.state, "pg_pool", None)
    acc_id = await _lookup_alias_account_id(pool, alias_id)
    async with _vault_mutex(account_id=acc_id, alias_id=alias_id):
        if await reads.ais_vaulted(alias_id):
            return _go_error_json(
                409,
                "VAULT_PROTECTED",
                "该邮箱已加入「自用收藏」隔离库受保护，请先在自用收藏中移出后再删除",
            )
        resp = await _proxy_to_uapi(request, "DELETE", f"/aliases/{alias_id}")
        if 200 <= int(getattr(resp, "status_code", 0)) < 300:
            try:
                await reads.adelete_alias_all_state(alias_id)
            except Exception as exc:
                logger.warning("post-delete sqlite cleanup failed alias=%s: %s", alias_id, exc)
            invalidate_unread_cache(alias_id)
        return resp


@app.patch(
    f"{ADMIN_PREFIX}/api/v1/aliases/{{alias_id}}",
    dependencies=[Depends(require_admin_write)],
)
async def proxy_uapi_patch_alias(request: Request, alias_id: int):
    reads = request.app.state.reads
    pool = getattr(request.app.state, "pg_pool", None)
    acc_id = await _lookup_alias_account_id(pool, alias_id)
    async with _vault_mutex(account_id=acc_id, alias_id=alias_id):
        if await reads.ais_vaulted(alias_id):
            return _go_error_json(
                409,
                "VAULT_PROTECTED",
                "该邮箱已加入「自用收藏」隔离库受保护，请先移出收藏后再修改状态",
            )
        body = await request.body()
        return await _proxy_to_uapi(
            request, "PATCH", f"/aliases/{alias_id}", body=body
        )


@app.post(
    f"{ADMIN_PREFIX}/api/v1/aliases/{{alias_id}}/{{action}}",
    dependencies=[Depends(require_admin_write)],
)
async def proxy_uapi_alias_action(request: Request, alias_id: int, action: str):
    if action not in ("rotate-credentials", "rotate-key"):
        return _go_error_json(404, "NOT_FOUND", "不支持的操作")
    reads = request.app.state.reads
    pool = getattr(request.app.state, "pg_pool", None)
    acc_id = await _lookup_alias_account_id(pool, alias_id)
    async with _vault_mutex(account_id=acc_id, alias_id=alias_id):
        if await reads.ais_vaulted(alias_id):
            return _go_error_json(
                409,
                "VAULT_PROTECTED",
                "该邮箱已加入「自用收藏」隔离库受保护，请先移出收藏后再轮换凭证",
            )
        body = await request.body()
        safe_action = urllib.parse.quote(action, safe="")
        return await _proxy_to_uapi(
            request, "POST", f"/aliases/{alias_id}/{safe_action}", body=body
        )


async def _account_vault_count(
    request: Request, account_id: int, vault_ids: set[int]
) -> int | None:
    if not vault_ids:
        return 0
    # Match /vault against current ownership, even for partial upstream lists.
    try:
        async with request.app.state.pg_pool.connection() as conn:
            async with conn.cursor() as cur:
                await cur.execute(
                    "SELECT COUNT(*) AS c FROM aliases "
                    "WHERE id = ANY(%s) AND account_id = %s",
                    (list(vault_ids), account_id),
                )
                row = await cur.fetchone()
    except Exception as exc:
        logger.warning("Account vault count unavailable: %s", type(exc).__name__)
        return None
    count = row.get("c") if row else None
    return count if type(count) is int and 0 <= count <= len(vault_ids) else None


@app.get(
    f"{ADMIN_PREFIX}/api/v1/accounts/{{account_id}}",
    dependencies=[Depends(require_admin)],
)
async def proxy_uapi_get_account(request: Request, account_id: int):
    resp, err = await _upstream_send(request, "GET", f"/accounts/{account_id}")
    if err is not None:
        return err
    reads = getattr(request.app.state, "reads", None)
    vault_ids = await reads.aget_vault_alias_ids() if reads is not None else set()
    status = int(getattr(resp, "status_code", 0))
    if status != 200:
        return _proxy_response_from_upstream(resp)
    invalid_msg = "上游主号响应格式异常，已拦截以保护自用收藏"
    try:
        payload = resp.json()
    except Exception:
        if vault_ids:
            return _go_error_json(502, "UPSTREAM_INVALID_RESPONSE", invalid_msg)
        return _proxy_response_from_upstream(resp)
    if not isinstance(payload, dict):
        if vault_ids:
            return _go_error_json(502, "UPSTREAM_INVALID_RESPONSE", invalid_msg)
        return _proxy_response_from_upstream(resp)
    data = payload.get("data")
    if not isinstance(data, dict):
        if vault_ids:
            return _go_error_json(502, "UPSTREAM_INVALID_RESPONSE", invalid_msg)
        return _no_store_json(payload)
    data.pop("account_vault_count", None)
    if "aliases" in data and not isinstance(data.get("aliases"), list):
        if vault_ids:
            return _go_error_json(502, "UPSTREAM_INVALID_RESPONSE", invalid_msg)
        return _no_store_json(payload)
    if vault_ids and isinstance(data.get("aliases"), list):
        orig_aliases = data["aliases"]
        filtered = []
        for item in orig_aliases:
            if not isinstance(item, dict):
                continue
            iid = _safe_int(item.get("id"))
            if iid is None or iid <= 0 or iid in vault_ids:
                continue
            filtered.append(item)
        removed = len(orig_aliases) - len(filtered)
        data["aliases"] = filtered
        account = data.get("account")
        if isinstance(account, dict) and "alias_count" in account:
            try:
                reported = int(account.get("alias_count") or 0)
            except (TypeError, ValueError):
                reported = 0
            account["alias_count"] = max(len(filtered), reported - removed)
    account = data.get("account")
    if (
        reads is not None
        and account_id > 0
        and isinstance(account, dict)
        and type(account.get("id")) is int
        and account["id"] == account_id
    ):
        count = await _account_vault_count(request, account_id, vault_ids)
        if count is not None:
            data["account_vault_count"] = count
    return _no_store_json(payload)


@app.put(
    f"{ADMIN_PREFIX}/api/v1/accounts/{{account_id}}",
    dependencies=[Depends(require_admin_write)],
)
async def proxy_uapi_put_account(request: Request, account_id: int):
    body = await request.body()
    return await _proxy_to_uapi(
        request, "PUT", f"/accounts/{account_id}", body=body
    )


@app.delete(
    f"{ADMIN_PREFIX}/api/v1/accounts/{{account_id}}",
    dependencies=[Depends(require_admin_write)],
)
async def proxy_uapi_delete_account(request: Request, account_id: int):
    reads = request.app.state.reads
    async with _vault_mutex(account_id=account_id):
        vault_ids = await reads.aget_vault_alias_ids()
        if vault_ids:
            try:
                async with request.app.state.pg_pool.connection() as conn:
                    async with conn.cursor() as cur:
                        await cur.execute(
                            "SELECT COUNT(*) AS c FROM aliases "
                            "WHERE account_id = %s AND id = ANY(%s)",
                            (int(account_id), sorted(int(x) for x in vault_ids)),
                        )
                        row = await cur.fetchone()
                protected_count = _count_value(row)
            except Exception as exc:
                logger.warning(
                    "vault protection check failed for account %s: %s", account_id, exc
                )
                return _go_error_json(
                    503,
                    "VAULT_CHECK_FAILED",
                    "无法校验自用收藏保护状态，已取消删除主号",
                )
            if protected_count > 0:
                return _go_error_json(
                    409,
                    "VAULT_PROTECTED",
                    f"该主号下有 {protected_count} 个「自用收藏」邮箱受保护，请先在自用收藏中移出后再删除主号",
                )
        resp = await _proxy_to_uapi(request, "DELETE", f"/accounts/{account_id}")
        if 200 <= int(getattr(resp, "status_code", 0)) < 300:
            invalidate_unread_cache()
        return resp


# ---------------------------------------------------------------------------
# Per-iCloud-account Maddy relay onboarding (provision / verify-code / bind)
# ---------------------------------------------------------------------------

_MONTH_NUM = {
    "jan": 1, "feb": 2, "mar": 3, "apr": 4, "may": 5, "jun": 6,
    "jul": 7, "aug": 8, "sep": 9, "oct": 10, "nov": 11, "dec": 12,
}
_IMAP_MONTHS = (
    "Jan", "Feb", "Mar", "Apr", "May", "Jun",
    "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
)
_IMAP_INTERNALDATE_FIELD_RE = re.compile(rb'INTERNALDATE\s+"([^"]+)"', re.I)
_IMAP_RFC822_SIZE_RE = re.compile(rb"RFC822\.SIZE\s+(\d+)", re.I)
_IMAP_INTERNALDATE_VALUE_RE = re.compile(
    r"^\s*(\d{1,2})-([A-Za-z]{3})-(\d{4})\s+(\d{2}):(\d{2}):(\d{2})"
    r"(?:\s*([+-])(\d{2})(\d{2}))?\s*$"
)
MAX_APPLE_VERIFY_EMAIL_BYTES = 256 * 1024
MAX_APPLE_VERIFY_SCAN_UIDS = 20
_RELAY_URL_RE = re.compile(r"(?:https?://|mailto:|www\.)[^\s<>\"'()]+", re.I)
_RELAY_EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
_RELAY_DATE_NOISE_RE = re.compile(
    r"(?:"
    r"\b(?:19|20)\d{2}[-/.]\d{1,2}[-/.]\d{1,2}(?:[ T]\d{1,2}:\d{2}(?::\d{2})?)?\b|"
    r"\b(?:19|20)\d{2}\s*年|"
    r"(?:©|&copy;|copyright)\s*(?:\d{4}\s*[-–]\s*)?(?:19|20)\d{2}\b|"
    r"\b(?:19\d{2}|20[0-3]\d)\b"
    r")",
    re.I,
)
_APPLE_CODE_CUE_RE = re.compile(
    r"(?:验证码|验证代码|校验码|安全码|动态码|确认码|一次性(?:密码|代码)|"
    r"verification\s*code|verify\s+(?:your|this|email|account)|passcode|"
    r"security\s*code|confirmation\s*code|one[-\s]?time\s*(?:code|passcode)|"
    r"\bcode\b)"
    r"[^\d]{0,40}(?<![A-Za-z0-9#])(\d{6})(?![A-Za-z0-9])",
    re.I,
)
_APPLE_VERIFY_SEMANTIC_RE = re.compile(
    r"(?:验证|校验码|安全码|动态码|确认码|一次性(?:密码|代码)|代码|"
    r"verif(?:y|ication)|passcode|security\s*code|confirmation\s*code|"
    r"one[-\s]?time\s*(?:code|passcode)|\bcode\b)",
    re.I,
)
_STANDALONE_SIX_DIGIT_RE = re.compile(r"^\s*(\d{6})\s*$", re.M)
_SIX_DIGIT_CODE_RE = re.compile(r"(?<![A-Za-z0-9#])\b(\d{6})\b(?![A-Za-z0-9])")
APPLE_VERIFY_CODE_MAX_AGE_S = 15 * 60


class MaddyRelayProvisionRequest(BaseModel):
    domain: str = "yuond.test"
    local_part: str | None = None


class MaddyRelayBindRequest(BaseModel):
    address: str | None = None
    version: str | None = None


@asynccontextmanager
async def _relay_address_lock(address: str):
    key = address.strip().lower()
    lock = _relay_addr_locks.get(key)
    if lock is None:
        if len(_relay_addr_locks) > 512:
            _prune_unlocked_locks(_relay_addr_locks, 256)
        lock = asyncio.Lock()
        _relay_addr_locks[key] = lock
    async with lock:
        yield


def _is_local_maddy_host(host: Any) -> bool:
    h = str(host or "").strip().lower()
    if not h:
        return False
    return h in {
        MADDY_IMAP_SNI.strip().lower(),
        MADDY_IMAP_HOST.strip().lower(),
        "mail.example.org",
        "192.0.2.10",
        "127.0.0.1",
    }


def _is_custom_account(row: dict[str, Any]) -> bool:
    mtype = str(row.get("mailbox_type") or "").strip().lower()
    if mtype == "custom":
        return True
    em = str(row.get("email") or "").strip().lower()
    if em.startswith("custom@") and "@" in em:
        return True
    imap_user = str(row.get("imap_username") or "").strip().lower()
    if imap_user.startswith("inbox@") and "@" in imap_user:
        return True
    return False


def _resolve_master_key(request: Request) -> bytes:
    master_key = getattr(request.app.state, "master_key", None)
    if isinstance(master_key, (bytes, bytearray)) and len(master_key) == 32:
        return bytes(master_key)
    try:
        key = load_master_key(MASTER_KEY_FILE)
    except Exception as exc:
        raise HTTPException(status_code=503, detail="master key not configured") from exc
    request.app.state.master_key = key
    return key


def _decode_rfc2047_header(val: str) -> str:
    if not val:
        return ""
    try:
        parts = email.header.decode_header(val)
        out: list[str] = []
        for part, enc in parts:
            if isinstance(part, bytes):
                charset = (enc or "utf-8").strip().lower()
                if charset in ("gb2312", "gbk", "gb_2312-80", "csgb2312"):
                    charset = "gb18030"
                try:
                    out.append(part.decode(charset, errors="replace"))
                except LookupError:
                    out.append(part.decode("utf-8", errors="replace"))
            else:
                out.append(str(part))
        return "".join(out).strip()
    except Exception:
        return str(val).strip()


def _decode_mime_payload_bytes(raw: bytes | str | None, charset: str | None) -> str:
    if raw is None:
        return ""
    if isinstance(raw, str):
        return raw
    enc = (charset or "utf-8").strip().lower() or "utf-8"
    if enc in ("gb2312", "gbk", "gb_2312-80", "csgb2312"):
        enc = "gb18030"
    try:
        return raw.decode(enc, errors="replace")
    except (LookupError, ValueError):
        return raw.decode("utf-8", errors="replace")


def _strip_html_visible(html_body: str) -> str:
    if not html_body:
        return ""
    s = re.sub(r"<!--.*?-->", " ", html_body, flags=re.S)
    s = re.sub(r"<(style|script|head|title)[^>]*>.*?</\1>", " ", s, flags=re.I | re.S)
    s = re.sub(r"<(?:br|p|div|tr|li|h[1-6])\b[^>]*>", "\n", s, flags=re.I)
    s = re.sub(r"<[^>]+>", " ", s)
    return html_lib.unescape(s)


def _is_apple_sender(from_header: str) -> bool:
    if not from_header:
        return False
    decoded = _decode_rfc2047_header(from_header)
    for _name, addr in email.utils.getaddresses([decoded]):
        clean = (addr or "").strip().lower()
        if "@" not in clean:
            continue
        domain = clean.rsplit("@", 1)[1].rstrip(".")
        if domain == "apple.com" or domain.endswith(".apple.com"):
            return True
    return False


def _parse_relay_received_dt(
    internal_date: str | None, date_header: str | None
) -> datetime | None:
    if internal_date:
        m = _IMAP_INTERNALDATE_VALUE_RE.match(internal_date)
        if m:
            day = int(m.group(1))
            mon = _MONTH_NUM.get(m.group(2).lower())
            year = int(m.group(3))
            hour, minute, second = int(m.group(4)), int(m.group(5)), int(m.group(6))
            if mon is not None:
                if m.group(7):
                    sign = 1 if m.group(7) == "+" else -1
                    off = timedelta(hours=int(m.group(8)), minutes=int(m.group(9)))
                    tz = timezone(sign * off)
                else:
                    tz = timezone.utc
                try:
                    return datetime(year, mon, day, hour, minute, second, tzinfo=tz)
                except ValueError:
                    pass
    if date_header:
        try:
            dt = email.utils.parsedate_to_datetime(date_header)
            if dt is not None:
                if dt.tzinfo is None:
                    dt = dt.replace(tzinfo=timezone.utc)
                return dt
        except Exception:
            pass
    return None


def _format_relay_received_at(
    internal_date: str | None, date_header: str | None
) -> str:
    dt = _parse_relay_received_dt(internal_date, date_header)
    if dt is None:
        return ""
    return dt.astimezone(TZ_CN).strftime("%Y-%m-%d %H:%M:%S")


def _extract_six_digit_code(subject: str, text_body: str, html_body: str) -> str:
    body_parts: list[str] = []
    if text_body:
        body_parts.append(text_body)
    if html_body:
        body_parts.append(_strip_html_visible(html_body))

    def _clean(s: str) -> str:
        s = _RELAY_URL_RE.sub(" ", s)
        s = _RELAY_EMAIL_RE.sub(" ", s)
        s = _RELAY_DATE_NOISE_RE.sub(" ", s)
        return s

    body_clean = _clean("\n".join(body_parts))
    subject_clean = _clean(subject or "")
    combined = f"{body_clean}\n{subject_clean}"

    m = _APPLE_CODE_CUE_RE.search(combined)
    if m:
        return m.group(1)

    has_verify_subject = bool(_APPLE_VERIFY_SEMANTIC_RE.search(subject_clean))
    has_verify_body = bool(_APPLE_VERIFY_SEMANTIC_RE.search(body_clean))
    if has_verify_subject or has_verify_body:
        m = _STANDALONE_SIX_DIGIT_RE.search(body_clean)
        if m:
            return m.group(1)
        if has_verify_subject:
            m = _SIX_DIGIT_CODE_RE.search(combined)
            if m:
                return m.group(1)
    return ""


def parse_apple_verification_email(
    raw_message: bytes,
    *,
    internal_date: str | None = None,
) -> dict[str, str] | None:
    """Parse one raw RFC822 message; return metadata + 6-digit code if From is apple.com."""
    msg = email.message_from_bytes(raw_message)
    from_hdr = msg.get("From") or ""
    if not _is_apple_sender(from_hdr):
        return None

    subject = _decode_rfc2047_header(msg.get("Subject") or "")
    received_at = _format_relay_received_at(internal_date, msg.get("Date"))

    text_parts: list[str] = []
    html_parts: list[str] = []
    if msg.is_multipart():
        for part in msg.walk():
            if part.is_multipart():
                continue
            ctype = (part.get_content_type() or "").lower()
            disp = str(part.get_content_disposition() or "").lower()
            if disp == "attachment" or ctype == "message/rfc822":
                continue
            if ctype == "text/plain":
                text_parts.append(
                    _decode_mime_payload_bytes(
                        part.get_payload(decode=True), part.get_content_charset()
                    )
                )
            elif ctype == "text/html":
                html_parts.append(
                    _decode_mime_payload_bytes(
                        part.get_payload(decode=True), part.get_content_charset()
                    )
                )
    else:
        ctype = (msg.get_content_type() or "").lower()
        decoded = _decode_mime_payload_bytes(
            msg.get_payload(decode=True), msg.get_content_charset()
        )
        if ctype == "text/html":
            html_parts.append(decoded)
        else:
            text_parts.append(decoded)

    code = _extract_six_digit_code(
        subject,
        "\n".join(text_parts).strip(),
        "\n".join(html_parts).strip(),
    )
    return {
        "subject": subject,
        "code": code,
        "received_at": received_at,
    }


def _connect_local_maddy_imaps(
    host: str,
    port: int,
    sni: str,
    timeout: float = 10.0,
) -> imaplib.IMAP4_SSL:
    ctx = ssl.create_default_context()

    class _SniIMAP4SSL(imaplib.IMAP4_SSL):
        def _create_socket(self, timeout=None):
            sock = imaplib.IMAP4._create_socket(self, timeout)
            return self.ssl_context.wrap_socket(sock, server_hostname=sni)

    return _SniIMAP4SSL(host, int(port), ssl_context=ctx, timeout=timeout)


def _verify_local_maddy_imaps(
    address: str,
    password: str,
    host: str,
    port: int,
    sni: str,
    timeout: float = 10.0,
) -> int:
    imap = _connect_local_maddy_imaps(host, port, sni, timeout=timeout)
    try:
        typ, _ = imap.login(address, password)
        if typ != "OK":
            raise RuntimeError(f"IMAP login failed: {typ}")
        typ, _ = imap.select("INBOX", readonly=True)
        if typ != "OK":
            raise RuntimeError(f"IMAP SELECT INBOX failed: {typ}")
        _rtype, uv_data = imap.response("UIDVALIDITY")
        uv = 0
        if uv_data and uv_data[0]:
            raw_uv = uv_data[0]
            if isinstance(raw_uv, (bytes, bytearray)):
                raw_uv = raw_uv.decode("ascii", "ignore")
            uv = int(str(raw_uv).strip())
        if uv <= 0:
            raise RuntimeError("missing or invalid INBOX UIDVALIDITY")
        return uv
    finally:
        try:
            imap.logout()
        except Exception:
            pass


def _imap_since_yesterday(now: datetime | None = None) -> str:
    base = (now or datetime.now(timezone.utc)).astimezone(timezone.utc) - timedelta(days=1)
    return f"{base.day:02d}-{_IMAP_MONTHS[base.month - 1]}-{base.year:04d}"


def _fetch_apple_verification_code_sync(
    address: str,
    password: str,
    host: str,
    port: int,
    sni: str,
    timeout: float = 10.0,
    min_received_ts: int | None = None,
    max_bytes: int = MAX_APPLE_VERIFY_EMAIL_BYTES,
    now: datetime | None = None,
) -> dict[str, Any]:
    imap = _connect_local_maddy_imaps(host, port, sni, timeout=timeout)
    try:
        typ, _ = imap.login(address, password)
        if typ != "OK":
            raise RuntimeError(f"IMAP login failed: {typ}")
        typ, _ = imap.select("INBOX", readonly=True)
        if typ != "OK":
            raise RuntimeError(f"IMAP SELECT INBOX failed: {typ}")
        since_date = _imap_since_yesterday(now)
        typ, data = imap.uid("SEARCH", None, "SINCE", since_date)
        if typ != "OK":
            raise RuntimeError(f"IMAP UID SEARCH failed: {typ}")
        raw_ids = data[0] if data and data[0] else b""
        if isinstance(raw_ids, str):
            raw_ids = raw_ids.encode("ascii", "ignore")
        uids = [tok for tok in raw_ids.split() if tok.isdigit()]

        fallback_apple: dict[str, str] | None = None
        for uid in reversed(uids[-MAX_APPLE_VERIFY_SCAN_UIDS:]):
            htyp, hdata = imap.uid(
                "FETCH",
                uid,
                "(INTERNALDATE RFC822.SIZE BODY.PEEK[HEADER.FIELDS (FROM SUBJECT DATE)])",
            )
            if htyp != "OK" or not hdata:
                continue
            header_bytes: bytes | None = None
            internal_date: str | None = None
            msg_size: int | None = None
            for item in hdata:
                if isinstance(item, tuple) and len(item) >= 2:
                    meta, payload = item[0], item[1]
                    if isinstance(meta, (bytes, bytearray)):
                        meta_b = bytes(meta)
                        m_date = _IMAP_INTERNALDATE_FIELD_RE.search(meta_b)
                        if m_date:
                            internal_date = m_date.group(1).decode("ascii", "ignore")
                        m_size = _IMAP_RFC822_SIZE_RE.search(meta_b)
                        if m_size:
                            msg_size = int(m_size.group(1))
                    if isinstance(payload, (bytes, bytearray)) and payload:
                        header_bytes = bytes(payload)
                        break
            if msg_size is not None and msg_size > max_bytes:
                continue
            if not header_bytes:
                continue

            hdr_msg = email.message_from_bytes(header_bytes)
            if min_received_ts is not None:
                msg_dt = _parse_relay_received_dt(internal_date, hdr_msg.get("Date"))
                if msg_dt is not None and msg_dt.timestamp() < float(min_received_ts):
                    continue
            if not _is_apple_sender(hdr_msg.get("From") or ""):
                continue

            btyp, bdata = imap.uid("FETCH", uid, "(BODY.PEEK[])")
            if btyp != "OK" or not bdata:
                continue
            raw_msg: bytes | None = None
            for item in bdata:
                if isinstance(item, tuple) and len(item) >= 2 and isinstance(item[1], (bytes, bytearray)):
                    if item[1]:
                        raw_msg = bytes(item[1])
                        break
            if not raw_msg or len(raw_msg) > max_bytes:
                continue

            parsed = parse_apple_verification_email(raw_msg, internal_date=internal_date)
            if parsed is None:
                continue
            if parsed["code"]:
                return {
                    "address": address,
                    "found": True,
                    "code": parsed["code"],
                    "subject": parsed["subject"],
                    "received_at": parsed["received_at"],
                }
            if fallback_apple is None:
                fallback_apple = parsed

        return {
            "address": address,
            "found": False,
            "code": "",
            "subject": fallback_apple["subject"] if fallback_apple else "",
            "received_at": fallback_apple["received_at"] if fallback_apple else "",
        }
    finally:
        try:
            imap.logout()
        except Exception:
            pass


@app.post(
    f"{API_PREFIX}/accounts/{{account_id}}/maddy-relay/provision",
    dependencies=[Depends(require_admin_write_csrf)],
)
async def provision_account_maddy_relay(
    request: Request,
    account_id: int,
    body: MaddyRelayProvisionRequest | None = None,
):
    if account_id < 1:
        raise HTTPException(status_code=400, detail="invalid account_id")
    payload = body or MaddyRelayProvisionRequest()
    try:
        domain = validate_domain(payload.domain)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    raw_lp = payload.local_part if (payload.local_part and payload.local_part.strip()) else f"hme{account_id}"
    try:
        local_part = validate_relay_local_part(raw_lp)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    address = f"{local_part}@{domain}"

    master_key = _resolve_master_key(request)
    pool = request.app.state.pg_pool
    reads: ReadStateStore = request.app.state.reads

    reserved_version: str | None = None
    async with _vault_mutex(account_id=int(account_id)):
        async with _relay_address_lock(address):
            async with pool.connection() as conn:
                async with conn.cursor() as cur:
                    await cur.execute(
                        "SELECT id, name, email::text AS email, enabled, mailbox_type, "
                        "lower(imap_host) AS imap_host, imap_port, "
                        "lower(imap_username) AS imap_username "
                        "FROM accounts WHERE id = %s LIMIT 1",
                        (int(account_id),),
                    )
                    acct = await cur.fetchone()
                    if not acct:
                        raise HTTPException(status_code=404, detail="account not found")
                    if _is_custom_account(acct):
                        raise HTTPException(
                            status_code=400,
                            detail="custom domain account does not support maddy relay provisioning",
                        )
                    cur_user = str(acct.get("imap_username") or "").strip().lower()
                    cur_host = str(acct.get("imap_host") or "").strip().lower()
                    cur_port = int(acct.get("imap_port") or MADDY_IMAP_PORT)
                    if cur_user == address and _is_local_maddy_host(cur_host):
                        return _no_store_json({
                            "address": address,
                            "imap_host": cur_host,
                            "imap_port": cur_port,
                            "status": "already_bound",
                            "version": "",
                        })

                    await cur.execute(
                        "SELECT id FROM aliases WHERE lower(address::text) = %s LIMIT 1",
                        (address,),
                    )
                    if await cur.fetchone():
                        raise HTTPException(
                            status_code=409,
                            detail="address conflicts with an existing alias",
                        )
                    await cur.execute(
                        "SELECT id FROM accounts WHERE lower(imap_username) = %s AND id <> %s LIMIT 1",
                        (address, int(account_id)),
                    )
                    if await cur.fetchone():
                        raise HTTPException(
                            status_code=409,
                            detail="address is already used by another account",
                        )

            try:
                reserved_row, reused_ready = await reads.areserve_staged_maddy_relay(
                    int(account_id),
                    address,
                    MADDY_IMAP_SNI,
                    MADDY_IMAP_PORT,
                )
            except StagedRelayConflictError as exc:
                raise HTTPException(status_code=409, detail=str(exc))

            if reused_ready:
                return _no_store_json({
                    "address": str(reserved_row["address"]),
                    "imap_host": str(reserved_row["imap_host"]),
                    "imap_port": int(reserved_row["imap_port"]),
                    "status": "provisioned",
                    "version": str(reserved_row.get("version") or ""),
                })
            reserved_version = str(reserved_row["version"])

        try:
            try:
                helper_resp = await asyncio.to_thread(
                    provision_relay_mailbox,
                    MADDY_ADMIN_SOCKET,
                    local_part,
                    domain,
                )
            except ValueError as exc:
                raise HTTPException(status_code=400, detail=str(exc))
            except Exception as exc:
                raise HTTPException(status_code=503, detail=f"maddy helper unavailable: {exc}")

            if not isinstance(helper_resp, dict) or not helper_resp.get("ok"):
                detail = str((helper_resp or {}).get("error") or "provision_relay_mailbox failed")
                dlow = detail.lower()
                if "mailbox_already_exists" in dlow:
                    status = 409
                elif any(k in dlow for k in ("not configured", "invalid", "reserved")):
                    status = 400
                else:
                    status = 502
                raise HTTPException(status_code=status, detail=detail)

            resp_address = str(helper_resp.get("address") or address).strip().lower()
            imap_host = str(helper_resp.get("imap_host") or MADDY_IMAP_SNI).strip().lower()
            imap_port = int(helper_resp.get("imap_port") or MADDY_IMAP_PORT)
            raw_password = str(helper_resp.get("password") or "")
            if not raw_password:
                raise HTTPException(
                    status_code=502, detail="maddy helper returned empty credentials"
                )

            password_ciphertext = encrypt_imap_password(master_key, raw_password)
            raw_password = ""

            try:
                completed = await reads.acomplete_staged_maddy_relay(
                    int(account_id),
                    resp_address,
                    imap_host,
                    imap_port,
                    password_ciphertext,
                    reserved_version,
                )
            except StagedRelayConflictError as exc:
                raise HTTPException(status_code=409, detail=str(exc))
            reserved_version = None
        except Exception:
            if reserved_version is not None:
                try:
                    await reads.adelete_staged_maddy_relay(
                        int(account_id),
                        version=reserved_version,
                        state="provisioning",
                    )
                except Exception as cleanup_exc:
                    logger.warning(
                        "failed to clean up provisioning reservation account=%s: %s",
                        account_id,
                        cleanup_exc,
                    )
            raise

    return _no_store_json({
        "address": str(completed["address"]),
        "imap_host": str(completed["imap_host"]),
        "imap_port": int(completed["imap_port"]),
        "status": "provisioned",
        "version": str(completed["version"]),
    })


@app.get(
    f"{API_PREFIX}/accounts/{{account_id}}/maddy-relay/verification-code",
    dependencies=[Depends(require_admin)],
)
async def get_account_maddy_relay_verification_code(
    request: Request,
    account_id: int,
    address: str | None = None,
    version: str | None = None,
):
    if account_id < 1:
        raise HTTPException(status_code=400, detail="invalid account_id")

    req_address = address.strip().lower() if (address and address.strip()) else None
    req_version = version.strip() if (version and version.strip()) else None

    master_key = _resolve_master_key(request)
    reads: ReadStateStore = request.app.state.reads
    staged = await reads.aget_staged_maddy_relay(int(account_id), address=req_address)

    now_ts = int(time.time())
    fresh_floor = now_ts - APPLE_VERIFY_CODE_MAX_AGE_S
    min_received_ts: int | None = fresh_floor
    if staged is not None:
        if str(staged.get("state") or "ready") != "ready":
            raise HTTPException(
                status_code=409,
                detail="maddy relay mailbox is still provisioning",
            )
        target_address = str(staged["address"]).strip().lower()
        staged_version = str(staged.get("version") or "")
        if req_address is not None and req_address != target_address:
            raise HTTPException(
                status_code=409,
                detail="staged maddy relay address mismatch",
            )
        if req_version is not None and req_version != staged_version:
            raise HTTPException(
                status_code=409,
                detail="staged maddy relay version mismatch",
            )
        password_ciphertext = str(staged["password_ciphertext"])
        if staged.get("created_at"):
            min_received_ts = max(int(staged["created_at"]) - 60, fresh_floor)
    else:
        pool = request.app.state.pg_pool
        async with pool.connection() as conn:
            async with conn.cursor() as cur:
                await cur.execute(
                    "SELECT id, lower(imap_host) AS imap_host, imap_port, "
                    "lower(imap_username) AS imap_username, password_ciphertext "
                    "FROM accounts WHERE id = %s LIMIT 1",
                    (int(account_id),),
                )
                acct = await cur.fetchone()
        bound_match = False
        target_address = ""
        password_ciphertext = ""
        if acct and _is_local_maddy_host(acct.get("imap_host")):
            cur_user = str(acct.get("imap_username") or "").strip().lower()
            cur_ct = str(acct.get("password_ciphertext") or "")
            if cur_user and cur_ct and (req_address is None or req_address == cur_user):
                bound_match = True
                target_address = cur_user
                password_ciphertext = cur_ct
        if bound_match:
            if req_version is not None:
                raise HTTPException(
                    status_code=409,
                    detail="staged maddy relay version mismatch",
                )
        else:
            if req_address is not None:
                other_staged = await reads.aget_staged_maddy_relay(int(account_id))
                if other_staged is not None:
                    raise HTTPException(
                        status_code=409,
                        detail="staged maddy relay address mismatch",
                    )
            if not acct:
                raise HTTPException(status_code=404, detail="account not found")
            if not _is_local_maddy_host(acct.get("imap_host")):
                raise HTTPException(
                    status_code=404,
                    detail="no staged or bound maddy relay mailbox for account",
                )
            cur_user = str(acct.get("imap_username") or "").strip().lower()
            cur_ct = str(acct.get("password_ciphertext") or "")
            if not cur_user or not cur_ct:
                raise HTTPException(
                    status_code=404,
                    detail="account relay credentials not available",
                )
            raise HTTPException(
                status_code=409,
                detail="maddy relay address mismatch",
            )

    try:
        password = decrypt_imap_password(master_key, password_ciphertext)
    except Exception as exc:
        raise HTTPException(
            status_code=500, detail="failed to decrypt relay credentials"
        ) from exc

    try:
        result = await asyncio.to_thread(
            _fetch_apple_verification_code_sync,
            target_address,
            password,
            MADDY_IMAP_HOST,
            MADDY_IMAP_PORT,
            MADDY_IMAP_SNI,
            10.0,
            min_received_ts,
        )
    except Exception as exc:
        logger.warning(
            "maddy relay verification-code check failed account=%s address=%s: %s",
            account_id,
            target_address,
            str(exc).replace(password, "***") if password else str(exc),
        )
        raise HTTPException(
            status_code=502,
            detail="failed to read verification code from local maddy mailbox",
        )
    finally:
        password = ""

    return _no_store_json(result)


@app.post(
    f"{API_PREFIX}/accounts/{{account_id}}/maddy-relay/bind",
    dependencies=[Depends(require_admin_write_csrf)],
)
async def bind_account_maddy_relay(
    request: Request,
    account_id: int,
    body: MaddyRelayBindRequest | None = None,
):
    if account_id < 1:
        raise HTTPException(status_code=400, detail="invalid account_id")

    req_address = (
        body.address.strip().lower()
        if (body is not None and body.address is not None and body.address.strip())
        else None
    )
    req_version = (
        body.version.strip()
        if (body is not None and body.version is not None and body.version.strip())
        else None
    )

    master_key = _resolve_master_key(request)
    pool = request.app.state.pg_pool
    reads: ReadStateStore = request.app.state.reads

    async with _vault_mutex(account_id=int(account_id)):
        staged = await reads.aget_staged_maddy_relay(int(account_id), address=req_address)
        if staged is None:
            # Idempotent retry check FIRST: if a previous bind committed PG and
            # cleared this address's staged row (even if another staged address
            # still exists for the same account), succeed when already bound to
            # the requested (or local Maddy) target.
            async with pool.connection() as conn:
                async with conn.cursor() as cur:
                    await cur.execute(
                        "SELECT id, email::text AS email, mailbox_type, "
                        "lower(imap_host) AS imap_host, imap_port, "
                        "lower(imap_username) AS imap_username "
                        "FROM accounts WHERE id = %s LIMIT 1",
                        (int(account_id),),
                    )
                    acct = await cur.fetchone()
            if acct and not _is_custom_account(acct):
                cur_host = str(acct.get("imap_host") or "").strip().lower()
                cur_user = str(acct.get("imap_username") or "").strip().lower()
                cur_port = int(acct.get("imap_port") or MADDY_IMAP_PORT)
                if cur_user and _is_local_maddy_host(cur_host):
                    if req_address is None or req_address == cur_user:
                        return _no_store_json({
                            "bound": True,
                            "account_id": int(account_id),
                            "address": cur_user,
                            "imap_host": cur_host,
                            "imap_port": cur_port,
                        })
                    raise HTTPException(
                        status_code=409,
                        detail="account is already bound to a different relay address",
                    )
            if req_address is not None:
                other_staged = await reads.aget_staged_maddy_relay(int(account_id))
                if other_staged is not None:
                    raise HTTPException(
                        status_code=409,
                        detail="staged maddy relay address mismatch",
                    )
            raise HTTPException(
                status_code=404,
                detail="no staged maddy relay mailbox for account",
            )

        if str(staged.get("state") or "ready") != "ready":
            raise HTTPException(
                status_code=409,
                detail="maddy relay mailbox is still provisioning",
            )

        address = str(staged["address"]).strip().lower()
        staged_version = str(staged.get("version") or "")
        if req_address is not None and req_address != address:
            raise HTTPException(
                status_code=409,
                detail="staged maddy relay address mismatch",
            )
        if req_version is not None and req_version != staged_version:
            raise HTTPException(
                status_code=409,
                detail="staged maddy relay version mismatch",
            )

        imap_host = str(staged.get("imap_host") or MADDY_IMAP_SNI).strip().lower()
        imap_port = int(staged.get("imap_port") or MADDY_IMAP_PORT)
        password_ciphertext = str(staged["password_ciphertext"])

        try:
            password = decrypt_imap_password(master_key, password_ciphertext)
        except Exception as exc:
            raise HTTPException(
                status_code=500, detail="failed to decrypt staged relay credentials"
            ) from exc

        try:
            uid_validity = await asyncio.to_thread(
                _verify_local_maddy_imaps,
                address,
                password,
                MADDY_IMAP_HOST,
                MADDY_IMAP_PORT,
                MADDY_IMAP_SNI,
            )
        except Exception as exc:
            logger.warning(
                "maddy relay bind IMAPS verify failed account=%s address=%s: %s",
                account_id,
                address,
                str(exc).replace(password, "***") if password else str(exc),
            )
            raise HTTPException(
                status_code=502,
                detail="failed to verify local maddy relay mailbox login",
            )
        finally:
            password = ""

        now_ns = time.time_ns()
        already_committed = False
        async with pool.connection() as conn:
            try:
                async with conn.cursor() as cur:
                    await cur.execute(
                        "SELECT id, email::text AS email, mailbox_type, "
                        "lower(imap_host) AS imap_host, imap_port, "
                        "lower(imap_username) AS imap_username, password_ciphertext "
                        "FROM accounts WHERE id = %s FOR UPDATE",
                        (int(account_id),),
                    )
                    acct = await cur.fetchone()
                    if not acct:
                        raise HTTPException(status_code=404, detail="account not found")
                    if _is_custom_account(acct):
                        raise HTTPException(
                            status_code=400,
                            detail="custom domain account cannot be bound to maddy relay",
                        )

                    cur_host = str(acct.get("imap_host") or "").strip().lower()
                    cur_user = str(acct.get("imap_username") or "").strip().lower()
                    cur_ct = str(acct.get("password_ciphertext") or "")
                    if (
                        cur_user == address
                        and _is_local_maddy_host(cur_host)
                        and cur_ct == password_ciphertext
                    ):
                        already_committed = True
                    else:
                        await cur.execute(
                            "SELECT id FROM aliases WHERE lower(address::text) = %s FOR UPDATE",
                            (address,),
                        )
                        if await cur.fetchone():
                            raise HTTPException(
                                status_code=409,
                                detail="address conflicts with an existing alias",
                            )

                        await cur.execute(
                            "SELECT id FROM accounts "
                            "WHERE lower(imap_username) = %s AND id <> %s FOR UPDATE",
                            (address, int(account_id)),
                        )
                        if await cur.fetchone():
                            raise HTTPException(
                                status_code=409,
                                detail="address is already used by another account",
                            )

                        await cur.execute(
                            "SELECT 1 FROM archived_messages "
                            "WHERE account_id = %s AND uid_validity = %s LIMIT 1",
                            (int(account_id), int(uid_validity)),
                        )
                        if await cur.fetchone():
                            raise HTTPException(
                                status_code=409,
                                detail=(
                                    f"uid_validity {uid_validity} conflicts with existing "
                                    "archived_messages for this account"
                                ),
                            )

                        await cur.execute(
                            """
                            UPDATE accounts
                            SET imap_host = %s,
                                imap_port = %s,
                                imap_username = %s,
                                password_ciphertext = %s,
                                last_sync_status = 'pending',
                                last_sync_error = '',
                                updated_at = %s
                            WHERE id = %s
                            """,
                            (
                                imap_host,
                                imap_port,
                                address,
                                password_ciphertext,
                                now_ns,
                                int(account_id),
                            ),
                        )
                        await cur.execute(
                            "DELETE FROM imap_sync_states WHERE account_id = %s",
                            (int(account_id),),
                        )
                        await cur.execute(
                            "DELETE FROM imap_seen_tasks WHERE account_id = %s",
                            (int(account_id),),
                        )
                if not already_committed:
                    await conn.commit()
            except Exception:
                try:
                    await conn.rollback()
                except Exception:
                    pass
                raise

        try:
            await reads.adelete_staged_maddy_relay(
                int(account_id),
                address=address,
                version=staged_version or None,
            )
        except Exception as exc:
            logger.warning(
                "failed to clean up staged maddy relay after bind commit account=%s: %s",
                account_id,
                exc,
            )

        if not already_committed:
            watcher: MaddyIdleWatcher | None = getattr(request.app.state, "idle_watcher", None)
            if watcher is not None:
                try:
                    await watcher.trigger_discover()
                except Exception as exc:
                    logger.warning(
                        "trigger_discover failed after binding account %s: %s",
                        account_id,
                        exc,
                    )
                try:
                    watcher._enqueue_accounts([int(account_id)], [])
                except Exception as exc:
                    logger.warning(
                        "enqueue_accounts failed after binding account %s: %s",
                        account_id,
                        exc,
                    )

    return _no_store_json({
        "bound": True,
        "account_id": int(account_id),
        "address": address,
        "imap_host": imap_host,
        "imap_port": imap_port,
    })

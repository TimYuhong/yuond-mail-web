import asyncio
import hashlib
import logging
import os
import random
import re
import ssl
import time
from typing import Any, Callable

import httpx

from . import perf
from .crypto import decrypt_imap_password

logger = logging.getLogger("maddy_idle")

DISCOVER_SQL = """
SELECT id, lower(email::text) AS email, lower(imap_host) AS imap_host,
       imap_port, lower(imap_username) AS imap_username, password_ciphertext
FROM accounts
WHERE enabled = true
ORDER BY id
"""

SYNC_TIMEOUT = httpx.Timeout(75.0, connect=3.0)
AUTH_TIMEOUT = httpx.Timeout(3.0, connect=2.0)
ADMIN_TIMEOUT = httpx.Timeout(10.0, connect=3.0)

ADAPTIVE_SYNC_MIN_WINDOW_S = 0.05
ADAPTIVE_SYNC_MAX_WINDOW_S = 0.15
ADAPTIVE_SYNC_INTENSITY_STEP_S = 0.02
ADAPTIVE_SYNC_QUIET_S = 0.15
# Absolute offsets from acceptance. Keep the late-commit horizon even when
# the preceding account notification is still being resolved.
RECHECK_WITH_HINTS_S = (0.05, 0.15, 0.45, 1.25, 3.05)
RECHECK_WITHOUT_HINTS_S = (0.15, 0.55, 2.45)

IDLE_SILENCE_PROBE_S = 2.0
IDLE_RECENT_MAIL_QUIET_S = 30.0
IDLE_RECENT_MAIL_PROBE_S = 0.4


def _delivery_channel(email: str, host: str, username: str, local_host: str) -> str:
    """Use explicit discovery settings only, before watcher host defaults."""
    email, host, username, local_host = (
        value.strip().lower() if isinstance(value, str) else ""
        for value in (email, host, username, local_host)
    )
    local, _, domain = email.partition("@")
    user, _, target = username.partition("@")
    if not local or not domain or "@" in domain or not host or not username:
        return "unknown"
    if host in {"imap.mail.me.com", "imap.mail.icloud.com"}:
        return "icloud"
    if host != local_host:
        return "unknown"
    if domain in {"icloud.com", "me.com", "mac.com"}:
        if user and target and "@" not in target and username != email:
            return "relay"
    elif local == "custom" and user == "inbox" and target == domain:
        return "custom"
    return "unknown"


def _record_sync_duration(watcher, account_id, name, started, clock):
    try:
        elapsed = (clock() - started) * 1000
        perf.record_delivery(name, elapsed, watcher.delivery_channel(account_id))
    except Exception:
        # Never replace the HTTP result or the exception already in flight.
        logger.debug("Skipped sync timing sample")


class ImapAuthError(RuntimeError):
    pass


class EventHubFull(RuntimeError):
    """Raised when an SSE subscriber cap is reached."""


def _event_matches_alias(
    event: dict[str, Any],
    alias: str | None,
    account_id: int | None,
) -> bool:
    if alias is None:
        return True
    if event.get("type") != "new_mail":
        return False
    target = alias.strip().lower()
    addrs = {
        str(a).strip().lower()
        for a in (event.get("addresses") or [])
        if str(a).strip()
    }
    exact = bool(event.get("exact"))
    if target in addrs:
        return True
    if exact:
        return False
    if addrs:
        return False
    synced: set[int] = set()
    for a in event.get("synced_accounts") or []:
        try:
            synced.add(int(a))
        except (TypeError, ValueError):
            continue
    return account_id is not None and int(account_id) in synced


_COARSE_MAIL_KEYS = (
    "type", "domains", "addresses", "synced_accounts", "exact", "sync_ms", "ts",
)


class _GlobalEventQueue(asyncio.Queue[dict[str, Any]]):
    """A full queue keeps one resync notice ahead of the newest notifications."""

    def __init__(self) -> None:
        super().__init__(maxsize=128)

    def offer(self, event: dict[str, Any]) -> int:
        if not self.full():
            self.put_nowait(event)
            return 0

        # Replace entries in the full FIFO in place. Its length, unfinished
        # count and waiter state stay unchanged. Only a reader removes the hint.
        dropped = 1
        if self._queue[0]["type"] != "resync_required":
            self._queue[0] = {"type": "resync_required"}
            dropped += 1
        del self._queue[1]
        self._queue.append(event)
        return dropped


class EventHub:
    """In-memory pub/sub hub for SSE connected browser tabs."""

    def __init__(
        self,
        max_clients: int | None = None,
        max_per_alias: int | None = None,
    ) -> None:
        if max_clients is None:
            max_clients = int(os.environ.get("SSE_MAX_CLIENTS", "500"))
        if max_per_alias is None:
            max_per_alias = int(os.environ.get("SSE_MAX_PER_ALIAS", "20"))
        self.max_clients = max(1, int(max_clients))
        self.max_per_alias = max(1, int(max_per_alias))
        self._queues: dict[asyncio.Queue[dict[str, Any]], dict[str, Any]] = {}
        self.dropped_events: int = 0

    def subscribe(
        self,
        alias: str | None = None,
        account_id: int | None = None,
    ) -> asyncio.Queue[dict[str, Any]]:
        if len(self._queues) >= self.max_clients:
            raise EventHubFull("too many SSE clients")
        alias_key = alias.strip().lower() if alias is not None else None
        if alias_key is not None:
            per_alias = sum(
                1 for rec in self._queues.values() if rec.get("alias") == alias_key
            )
            if per_alias >= self.max_per_alias:
                raise EventHubFull("too many SSE clients for alias")
        q: asyncio.Queue[dict[str, Any]] = (
            _GlobalEventQueue() if alias_key is None else asyncio.Queue(maxsize=32)
        )
        self._queues[q] = {
            "alias": alias_key,
            "account_id": int(account_id) if account_id is not None else None,
        }
        return q

    def unsubscribe(self, q: asyncio.Queue[dict[str, Any]]) -> None:
        self._queues.pop(q, None)

    def publish(self, event: dict[str, Any]) -> None:
        if not self._queues:
            return
        kind = event.get("type")
        if kind == "new_mail":
            event = {key: event[key] for key in _COARSE_MAIL_KEYS if key in event}
        elif kind == "vault_changed":
            event = {"type": "vault_changed"}
        else:
            return

        for q, rec in self._queues.items():
            if isinstance(q, _GlobalEventQueue):
                self.dropped_events += q.offer(event)
                continue
            if not _event_matches_alias(event, rec["alias"], rec["account_id"]):
                continue
            if q.full():
                q.get_nowait()
                q.task_done()
                self.dropped_events += 1
            q.put_nowait(event)

    @property
    def subscriber_count(self) -> int:
        return len(self._queues)

    def stats(self) -> dict[str, Any]:
        return {
            "sse_clients": len(self._queues),
            "dropped_events": self.dropped_events,
            "max_clients": self.max_clients,
            "max_per_alias": self.max_per_alias,
        }


class MaddyIdleWatcher:
    """
    Discovers every distinct Maddy relay inbox (imap_username) used by enabled
    accounts and keeps one persistent IMAPS IDLE connection per mailbox.

    Each account has its own independent sync state so a slow account never
    blocks a fast one; transient failures retry with exponential backoff.
    """

    def __init__(
        self,
        *,
        imap_host: str,
        imap_port: int,
        imap_sni: str,
        imap_user: str,
        imap_password: str,
        master_key: bytes | None = None,
        uapi_base_url: str,
        uapi_public_host: str,
        uapi_admin_user: str,
        uapi_admin_password: str,
        pg_pool: Any,
        http_client: httpx.AsyncClient,
        event_hub: EventHub,
        debounce_ms: int = 150,
        sync_concurrency: int = 8,
        discover_interval_s: float = 60.0,
        on_unread_invalidate: Callable[[], None] | None = None,
        publish_new_mail: bool = True,
    ) -> None:
        self.imap_host = imap_host
        self.imap_port = imap_port
        self.imap_sni = imap_sni
        self.imap_user = imap_user
        self.imap_password = imap_password
        self.master_key = master_key
        self.uapi_base_url = uapi_base_url.rstrip("/")
        self.uapi_public_host = uapi_public_host
        self.uapi_admin_user = uapi_admin_user
        self.uapi_admin_password = uapi_admin_password
        self.pg_pool = pg_pool
        self._delivery_channels: dict[int, str] = {}
        self.http_client = http_client
        self.event_hub = event_hub
        self.on_unread_invalidate = on_unread_invalidate
        # In reliable event mode (app.mail_events) the committed feed publishes the
        # precise/coarse push; the watcher keeps syncing but must not emit early
        # (pre-commit) reports. Mutable so a crashed events worker can fall back.
        self.publish_new_mail = bool(publish_new_mail)
        self.idle_adaptive_sync = os.environ.get("IDLE_ADAPTIVE_SYNC", "").strip() == "1"
        self.idle_adaptive_status_check = (
            os.environ.get("IDLE_ADAPTIVE_STATUS_CHECK", "1").strip().lower()
            not in ("0", "false", "off", "no")
        )

        self.debounce_ms = max(0, int(debounce_ms))
        self.sync_concurrency = max(1, int(sync_concurrency))
        self.discover_interval_s = max(0.05, float(discover_interval_s))
        self.retry_backoff = [1.0, 3.0, 10.0, 30.0, 60.0]
        self.max_sync_retries = 8

        self._stop = asyncio.Event()
        self._task: asyncio.Task[None] | None = None
        self._worker_task: asyncio.Task[None] | None = None
        self._retry_task: asyncio.Task[None] | None = None
        self._retry_wakeup = asyncio.Event()
        self._discover_lock = asyncio.Lock()
        self._ssl_context = ssl.create_default_context()
        self._mailboxes: dict[str, dict[str, Any]] = {}
        self._sync_sem = asyncio.Semaphore(self.sync_concurrency)
        self._sync_semaphore = self._sync_sem
        self._pg_recheck_sem = asyncio.Semaphore(4)
        self._auth_lock = asyncio.Lock()
        self._session_cookie: str = ""
        self._session_csrf: str = ""
        self._session_generation: int = 0

        # Per-account independent sync state.
        self._sync_states: dict[int, dict[str, Any]] = {}
        self._last_sync_status: dict[int, int] = {}

        # Compatibility mirrors for callers/tests that inspect pending sets.
        self._pending_account_ids: set[int] = set()
        self._pending_addresses: set[str] = set()

        # Telemetry for /healthz
        self.push_count: int = 0
        self.sync_failures: int = 0
        self.last_push_ts: float = 0.0
        self.last_sync_ms: float = 0.0
        self.last_error: str = ""
        self.coalesced_events: int = 0
        self.sync_batches: int = 0
        self.sync_calls: int = 0

    def _is_local_host(self, imap_host: str) -> bool:
        return imap_host.lower() == self.imap_sni.lower()

    @property
    def connected(self) -> bool:
        local = [st for st in self._mailboxes.values() if self._is_local_host(st["imap_host"])]
        if local:
            return all(st["connected"] for st in local)
        return bool(self._mailboxes) and all(
            st["connected"] for st in self._mailboxes.values()
        )

    def start(self) -> None:
        if self._task is None:
            self._task = asyncio.create_task(self._discover_loop(), name="maddy-idle-discover")

    async def stop(self) -> None:
        self._stop.set()
        if self._task is not None:
            task = self._task
            self._task = None
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass
        for key in list(self._mailboxes):
            await self._cancel_mailbox(key)
        self._mailboxes.clear()

        retry_task = self._retry_task
        self._retry_task = None
        if retry_task is not None:
            retry_task.cancel()
            try:
                await retry_task
            except asyncio.CancelledError:
                pass

        account_tasks = [
            st[key] for st in self._sync_states.values()
            for key in ("task", "recheck") if st.get(key) is not None
        ]
        for st in self._sync_states.values():
            st["dirty"] = False
            st["next_retry_at"] = 0.0
            st["task"] = None
        for task in account_tasks:
            if task is not None and not task.done():
                task.cancel()
        for task in account_tasks:
            if task is not None:
                try:
                    await task
                except (asyncio.CancelledError, Exception):
                    pass

        worker = self._worker_task
        self._worker_task = None
        if worker is not None and not worker.done():
            worker.cancel()
        if worker is not None:
            try:
                await worker
            except (asyncio.CancelledError, Exception):
                pass
        self._sync_states.clear()
        self._pending_account_ids.clear()
        self._pending_addresses.clear()

    def status_dict(self) -> dict[str, Any]:
        mailboxes = {
            key: {
                "host": st["imap_host"],
                "port": st["imap_port"],
                "connected": bool(st["connected"]),
                "account_ids": list(st["account_ids"]),
                "last_error": st["last_error"],
            }
            for key, st in sorted(self._mailboxes.items())
        }
        hub_stats = (
            self.event_hub.stats()
            if hasattr(self.event_hub, "stats")
            else {"sse_clients": self.event_hub.subscriber_count, "dropped_events": 0}
        )
        retrying = sum(
            1
            for st in self._sync_states.values()
            if int(st.get("retry_count") or 0) > 0 and not st.get("retry_exhausted")
        )
        return {
            "connected": self.connected,
            "connected_mailboxes": sum(1 for st in self._mailboxes.values() if st["connected"]),
            "total_mailboxes": len(self._mailboxes),
            "mailboxes": mailboxes,
            "push_count": self.push_count,
            "sync_failures": self.sync_failures,
            "retrying_accounts": retrying,
            "last_sync_ms": round(self.last_sync_ms, 1),
            "sse_clients": int(hub_stats.get("sse_clients", 0)),
            "dropped_events": int(hub_stats.get("dropped_events", 0)),
            "last_error": self.last_error,
            "coalesced_events": self.coalesced_events,
            "sync_batches": self.sync_batches,
            "sync_calls": self.sync_calls,
        }

    async def _discover_loop(self) -> None:
        while not self._stop.is_set():
            try:
                await self.discover_mailboxes()
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                self.last_error = f"discover failed: {exc}"
                logger.warning("Maddy IDLE discovery failed: %s", exc)
            try:
                await asyncio.wait_for(self._stop.wait(), timeout=self.discover_interval_s)
            except asyncio.TimeoutError:
                pass

    def _mailbox_key(self, imap_host: str, imap_port: int, imap_username: str) -> str:
        if self._is_local_host(imap_host):
            base = imap_username
        else:
            base = f"{imap_username}@{imap_host}"
        # Keep legacy keys for the standard IMAPS port while still distinguishing
        # same host/user configured on a non-standard port.
        if int(imap_port) == 993:
            return base
        return f"{base}:{int(imap_port)}"

    def delivery_channel(self, account_id: int) -> str:
        return self._delivery_channels.get(account_id, "unknown")

    async def discover_mailboxes(self) -> None:
        if self._stop.is_set():
            return
        async with self._discover_lock:
            if self._stop.is_set():
                return
            async with self.pg_pool.connection() as conn:
                async with conn.cursor() as cur:
                    await cur.execute(DISCOVER_SQL)
                    rows = await cur.fetchall()

            grouped: dict[tuple[str, int, str], dict[str, Any]] = {}
            collect = perf.delivery_enabled()
            channels: dict[int, str] = {}
            for row in rows:
                imap_user = str(row.get("imap_username") or "").strip().lower()
                if not imap_user:
                    continue
                imap_host = str(row.get("imap_host") or self.imap_sni).strip().lower()
                imap_port = int(row.get("imap_port") or self.imap_port)
                ciphertext = str(row.get("password_ciphertext") or "")
                gkey = (imap_host, imap_port, imap_user)
                entry = grouped.get(gkey)
                if entry is None:
                    entry = {"account_ids": [], "ciphertext": ciphertext}
                    grouped[gkey] = entry
                entry["account_ids"].append(int(row["id"]))
                if collect:
                    try:
                        channels[int(row["id"])] = _delivery_channel(
                            row.get("email"), row.get("imap_host"), imap_user, self.imap_sni
                        )
                    except Exception:
                        logger.debug("Skipped delivery channel classification")
                if ciphertext:
                    entry["ciphertext"] = ciphertext

            self._delivery_channels = channels
            wanted_keys: set[str] = set()
            for (imap_host, imap_port, imap_user), entry in grouped.items():
                key = self._mailbox_key(imap_host, imap_port, imap_user)
                wanted_keys.add(key)
                ciphertext = entry["ciphertext"]
                pw_hash = hashlib.sha256(ciphertext.encode("utf-8")).hexdigest() if ciphertext else ""
                state = self._mailboxes.get(key)
                if state is not None and state["password_hash"] != pw_hash:
                    await self._cancel_mailbox(key)
                    state = None
                if state is None:
                    state = {
                        "imap_host": imap_host,
                        "imap_port": imap_port,
                        "imap_username": imap_user,
                        "password_hash": pw_hash,
                        "password_ciphertext": ciphertext,
                        "account_ids": entry["account_ids"],
                        "connected": False,
                        "last_error": "",
                        "task": None,
                    }
                    self._mailboxes[key] = state
                    state["task"] = asyncio.create_task(
                        self._mailbox_forever(key),
                        name=f"maddy-idle:{key}",
                    )
                else:
                    state["account_ids"] = entry["account_ids"]

            for key in [k for k in self._mailboxes if k not in wanted_keys]:
                await self._cancel_mailbox(key)

    async def _discover_once(self) -> None:
        await self.discover_mailboxes()

    async def trigger_discover(self) -> None:
        """Run one discovery pass immediately (e.g. right after adding a domain)."""
        await self.discover_mailboxes()

    async def create_custom_account(self, domain: str, name: str = "") -> dict[str, Any]:
        """Create (or reuse) the icloud-api custom-domain account for `domain`."""
        email = f"custom@{domain}"
        async with self.pg_pool.connection() as conn:
            async with conn.cursor() as cur:
                await cur.execute(
                    "SELECT id, name, email::text AS email, enabled, mailbox_type "
                    "FROM accounts WHERE lower(email::text) = %s LIMIT 1",
                    (email,),
                )
                row = await cur.fetchone()
        if row:
            if row.get("enabled") is False:
                raise RuntimeError(f"existing account for {email} is disabled")
            mailbox_type = row.get("mailbox_type")
            if mailbox_type is not None and str(mailbox_type).strip().lower() not in ("", "custom"):
                raise RuntimeError(
                    f"existing account for {email} has unexpected mailbox_type: {mailbox_type}"
                )
            return {
                "id": int(row["id"]),
                "name": row.get("name") or "",
                "email": row.get("email") or email,
                "already_existed": True,
            }

        payload = {
            "name": name or domain,
            "mailbox_type": "custom",
            "email_suffix": domain,
            "imap_host": self.imap_sni,
            "imap_port": 993,
            "imap_username": f"inbox@{domain}",
            "imap_password": self.imap_password,
        }
        for attempt in range(2):
            await self._ensure_sync_session()
            generation = self._session_generation
            resp = await self.http_client.post(
                f"{self.uapi_base_url}/accounts",
                json=payload,
                headers={
                    "Host": self.uapi_public_host,
                    "X-Forwarded-Proto": "https",
                    "Origin": f"https://{self.uapi_public_host}",
                    "Referer": f"https://{self.uapi_public_host}/",
                    "Accept": "application/json",
                    "Cookie": self._session_cookie,
                    "X-CSRF-Token": self._session_csrf,
                },
                timeout=ADMIN_TIMEOUT,
            )
            if resp.status_code in (401, 403) and attempt == 0:
                await self._ensure_sync_session(stale_generation=generation)
                continue
            if resp.status_code not in (200, 201):
                raise RuntimeError(f"create custom account failed: HTTP {resp.status_code}")
            try:
                body = resp.json()
            except Exception:
                body = {}
            data = body.get("data") if isinstance(body, dict) else None
            if isinstance(data, dict) and isinstance(data.get("account"), dict):
                acct = data["account"]
            elif isinstance(data, dict):
                acct = data
            else:
                acct = body if isinstance(body, dict) else {}
            acct_id = int(acct.get("id") or acct.get("account_id") or 0)
            if acct_id <= 0:
                raise RuntimeError("create custom account failed: invalid account id in response")
            return {
                "id": acct_id,
                "name": acct.get("name") or payload["name"],
                "email": acct.get("email") or email,
                "already_existed": False,
            }
        raise RuntimeError("create custom account failed: unauthorized")

    async def create_custom_domain_account(self, domain: str, name: str = "") -> dict[str, Any]:
        return await self.create_custom_account(domain, name)

    async def _cancel_mailbox(self, key: str) -> None:
        state = self._mailboxes.get(key)
        if state is None:
            return
        task = state.get("task")
        state["connected"] = False
        state["task"] = None
        if task is not None:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        self._mailboxes.pop(key, None)
        active_ids: set[int] = set()
        for st in self._mailboxes.values():
            active_ids.update(st.get("account_ids") or [])
        self._pending_account_ids.intersection_update(active_ids)

    def _resolve_password(self, state: dict[str, Any]) -> str:
        is_local = self._is_local_host(state["imap_host"])
        ciphertext = state.get("password_ciphertext") or ""
        if ciphertext and self.master_key:
            try:
                return decrypt_imap_password(self.master_key, ciphertext)
            except Exception as exc:
                if not is_local:
                    raise RuntimeError(f"cannot decrypt imap password: {exc}") from exc
                if self.imap_password:
                    return self.imap_password
                raise RuntimeError(f"cannot decrypt imap password: {exc}") from exc
        if is_local and self.imap_password:
            return self.imap_password
        if not is_local and not self.master_key:
            raise RuntimeError("master key not configured for external mailbox")
        raise RuntimeError("missing imap password")

    async def _mailbox_forever(self, key: str) -> None:
        backoff = 1.0
        while not self._stop.is_set():
            writer: asyncio.StreamWriter | None = None
            state = self._mailboxes.get(key)
            if state is None:
                return
            is_external = not self._is_local_host(state["imap_host"])
            try:
                password = self._resolve_password(state)
                writer = await self._idle_session(key, state, password)
                backoff = 1.0
            except asyncio.CancelledError:
                state["connected"] = False
                raise
            except Exception as exc:
                state["connected"] = False
                state["last_error"] = str(exc)
                self.last_error = f"{key}: {exc}"
                if isinstance(exc, ImapAuthError) and is_external:
                    wait_s = max(backoff, 60.0)
                    backoff = min(wait_s * 2.0, 300.0)
                else:
                    wait_s = backoff
                    backoff = min(backoff * 2.0, 15.0)
                wait_s = wait_s * random.uniform(0.8, 1.2)
                logger.warning(
                    "Maddy IDLE disconnected (%s): %s (retry in %.1fs)",
                    key, exc, wait_s,
                )
                try:
                    await asyncio.wait_for(self._stop.wait(), timeout=wait_s)
                except asyncio.TimeoutError:
                    pass
            finally:
                cur_state = self._mailboxes.get(key)
                if cur_state is not None:
                    cur_state["connected"] = False
                if writer is not None:
                    try:
                        writer.close()
                        await writer.wait_closed()
                    except Exception:
                        pass

    async def _read_until_tag(
        self,
        reader: asyncio.StreamReader,
        tag: str,
        total_timeout: float = 30.0,
        max_bytes: int = 2 * 1024 * 1024,
    ) -> list[str]:
        lines: list[str] = []
        prefix = f"{tag} "
        deadline = time.monotonic() + total_timeout
        total_bytes = 0
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise asyncio.TimeoutError(f"IMAP command {tag} timed out")
            raw = await asyncio.wait_for(reader.readline(), timeout=min(20.0, remaining))
            if not raw:
                raise ConnectionError("IMAP EOF while reading command response")
            total_bytes += len(raw)
            if total_bytes > max_bytes:
                raise RuntimeError("IMAP command response exceeded max size")
            line = raw.decode("utf-8", errors="replace").rstrip("\r\n")
            lines.append(line)
            if line.startswith(prefix):
                if not line.startswith(f"{tag} OK"):
                    raise RuntimeError(f"IMAP command failed: {line}")
                return lines

    async def _idle_session(self, key: str, state: dict[str, Any], password: str) -> asyncio.StreamWriter:
        imap_user = state["imap_username"]
        is_local = self._is_local_host(state["imap_host"])
        connect_host = self.imap_host if is_local else state["imap_host"]
        connect_port = self.imap_port if is_local else int(state["imap_port"])
        connect_sni = self.imap_sni if is_local else state["imap_host"]
        reader, writer = await asyncio.wait_for(
            asyncio.open_connection(
                host=connect_host,
                port=connect_port,
                ssl=self._ssl_context,
                server_hostname=connect_sni,
            ),
            timeout=10.0,
        )
        try:
            greeting = await asyncio.wait_for(reader.readline(), timeout=10.0)
            if not greeting.startswith(b"* OK"):
                raise RuntimeError(f"Unexpected IMAP greeting: {greeting!r}")

            tag_num = 1

            def next_tag() -> str:
                nonlocal tag_num
                t = f"a{tag_num:04d}"
                tag_num += 1
                return t

            t = next_tag()
            safe_user = imap_user.replace("\\", "\\\\").replace('"', '\\"')
            safe_pass = password.replace("\\", "\\\\").replace('"', '\\"')
            writer.write(f'{t} LOGIN "{safe_user}" "{safe_pass}"\r\n'.encode("utf-8"))
            await writer.drain()
            try:
                await self._read_until_tag(reader, t)
            except RuntimeError as exc:
                raise ImapAuthError(str(exc)) from exc

            t = next_tag()
            writer.write(f"{t} SELECT INBOX\r\n".encode("utf-8"))
            await writer.drain()
            sel_lines = await self._read_until_tag(reader, t)
            exists_count = 0
            uidvalidity = 0
            known_next_uid = 0
            for ln in sel_lines:
                m = re.match(r"^\*\s+(\d+)\s+EXISTS\b", ln, re.I)
                if m:
                    exists_count = int(m.group(1))
                    continue
                m = re.match(r"^\*\s+UIDVALIDITY\s+(\d+)\b", ln, re.I)
                if not m:
                    m = re.match(r"^\*\s+OK\s+\[UIDVALIDITY\s+(\d+)\]", ln, re.I)
                if m:
                    uidvalidity = int(m.group(1))
                    continue
                m = re.match(r"^\*\s+UIDNEXT\s+(\d+)\b", ln, re.I)
                if not m:
                    m = re.match(r"^\*\s+OK\s+\[UIDNEXT\s+(\d+)\]", ln, re.I)
                if m:
                    known_next_uid = int(m.group(1))

            cur_state = self._mailboxes.get(key)
            if cur_state is None or self._stop.is_set():
                return writer
            cur_state["connected"] = True
            cur_state["last_error"] = ""
            logger.info("Maddy IMAP IDLE ready (%s INBOX exists=%d)", key, exists_count)

            self._enqueue_accounts(list(cur_state["account_ids"]), [])

            last_mail_at = 0.0
            new_range: tuple[int, int] | None = None

            def apply_idle_line(line: str, *, accept_smaller_exists: bool) -> None:
                nonlocal exists_count, new_range, known_next_uid, last_mail_at
                m = re.match(r"^\*\s+(\d+)\s+EXISTS\b", line, re.I)
                if m:
                    val = int(m.group(1))
                    if val > exists_count:
                        if known_next_uid > 0:
                            known_next_uid += val - exists_count
                        if new_range is None:
                            new_range = (exists_count + 1, val)
                        else:
                            new_range = (new_range[0], val)
                        exists_count = val
                        last_mail_at = time.monotonic()
                    elif accept_smaller_exists:
                        exists_count = val
                    return
                if re.match(r"^\*\s+\d+\s+EXPUNGE\b", line, re.I):
                    if exists_count > 0:
                        exists_count -= 1

            while not self._stop.is_set():
                idle_tag = next_tag()
                adaptive_sync = self._adaptive_sync_enabled()
                probe_enabled = (
                    is_local
                    and adaptive_sync
                    and self.idle_adaptive_status_check
                )
                writer.write(f"{idle_tag} IDLE\r\n".encode("utf-8"))
                await writer.drain()

                new_range = None
                while True:
                    raw = await asyncio.wait_for(reader.readline(), timeout=10.0)
                    if not raw:
                        raise ConnectionError("IMAP EOF entering IDLE")
                    if raw.startswith(b"+"):
                        break
                    line = raw.decode("utf-8", errors="replace").rstrip("\r\n")
                    if line.startswith(f"{idle_tag} "):
                        raise RuntimeError(f"IDLE rejected: {raw!r}")
                    if adaptive_sync:
                        apply_idle_line(line, accept_smaller_exists=True)

                idle_deadline = time.monotonic() + 540.0
                silence_probe = False

                if new_range is None:
                    while not self._stop.is_set():
                        rem = idle_deadline - time.monotonic()
                        if rem <= 0:
                            silence_probe = probe_enabled
                            break
                        read_timeout = min(rem, 30.0)
                        if probe_enabled:
                            recent_mail = (
                                last_mail_at > 0.0
                                and time.monotonic() - last_mail_at
                                <= IDLE_RECENT_MAIL_QUIET_S
                            )
                            window = (
                                IDLE_RECENT_MAIL_PROBE_S
                                if recent_mail
                                else IDLE_SILENCE_PROBE_S
                            )
                            read_timeout = min(rem, window)
                        try:
                            raw = await asyncio.wait_for(
                                reader.readline(),
                                timeout=read_timeout,
                            )
                        except asyncio.TimeoutError:
                            if probe_enabled:
                                silence_probe = True
                                break
                            continue
                        if not raw:
                            raise ConnectionError("IMAP EOF during IDLE")
                        line = raw.decode("utf-8", errors="replace").rstrip("\r\n")
                        apply_idle_line(line, accept_smaller_exists=True)
                        if new_range is not None:
                            break

                # Reliable sync needs no FETCH. Start while DONE is in transit,
                # and let any further growth in its response trigger catch-up.
                if adaptive_sync and new_range is not None:
                    latest = self._mailboxes.get(key)
                    if latest is not None:
                        self._enqueue_accounts(list(latest["account_ids"]), [])
                    new_range = None
                writer.write(b"DONE\r\n")
                await writer.drain()
                done_lines = await self._read_until_tag(reader, idle_tag)
                for ln in done_lines:
                    apply_idle_line(ln, accept_smaller_exists=False)

                if probe_enabled and silence_probe and new_range is None:
                    st = next_tag()
                    writer.write(
                        f"{st} STATUS INBOX (MESSAGES UIDNEXT UIDVALIDITY)\r\n".encode("utf-8")
                    )
                    await writer.drain()
                    status_lines = await self._read_until_tag(reader, st)
                    status_messages: int | None = None
                    status_uidnext: int | None = None
                    status_uidvalidity: int | None = None
                    for ln in status_lines:
                        if not re.match(r"^\*\s+STATUS\b", ln, re.I):
                            continue
                        m = re.search(r"\bMESSAGES\s+(\d+)\b", ln, re.I)
                        if m:
                            status_messages = int(m.group(1))
                        m = re.search(r"\bUIDNEXT\s+(\d+)\b", ln, re.I)
                        if m:
                            status_uidnext = int(m.group(1))
                        m = re.search(r"\bUIDVALIDITY\s+(\d+)\b", ln, re.I)
                        if m:
                            status_uidvalidity = int(m.group(1))
                    if (
                        status_uidvalidity is not None
                        and uidvalidity > 0
                        and status_uidvalidity != uidvalidity
                    ):
                        raise ConnectionError("IMAP UIDVALIDITY changed during IDLE")
                    if status_uidvalidity is not None and uidvalidity <= 0:
                        uidvalidity = status_uidvalidity
                    status_advanced = False
                    if status_messages is not None:
                        if status_messages > exists_count:
                            status_advanced = True
                        exists_count = status_messages
                    if status_uidnext is not None and status_uidnext > 0:
                        if known_next_uid > 0 and status_uidnext > known_next_uid:
                            status_advanced = True
                        known_next_uid = status_uidnext
                    if status_advanced:
                        last_mail_at = time.monotonic()
                        latest = self._mailboxes.get(key)
                        if latest is not None:
                            self._enqueue_accounts(list(latest["account_ids"]), [])

                if new_range is not None:
                    if adaptive_sync:
                        latest = self._mailboxes.get(key)
                        if latest is not None:
                            self._enqueue_accounts(list(latest["account_ids"]), [])
                    else:
                        start_seq, end_seq = new_range
                        ft = next_tag()
                        writer.write(
                            f"{ft} FETCH {start_seq}:{end_seq} (BODY.PEEK[HEADER.FIELDS (TO CC DELIVERED-TO)])\r\n".encode("utf-8")
                        )
                        await writer.drain()
                        fetch_lines = await self._read_until_tag(reader, ft)
                        blob = "\n".join(fetch_lines)
                        addrs = sorted({
                            a.lower()
                            for a in re.findall(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}", blob)
                        })
                        latest = self._mailboxes.get(key)
                        if latest is not None:
                            self._enqueue_accounts(
                                list(latest["account_ids"]),
                                [a for a in addrs if a != imap_user.lower()],
                            )

            return writer
        except BaseException:
            try:
                writer.close()
                await writer.wait_closed()
            except Exception:
                pass
            raise

    async def _ensure_sync_session(
        self,
        force: bool = False,
        stale_generation: int | None = None,
    ) -> None:
        if self._session_cookie and self._session_csrf and not force and stale_generation is None:
            return
        async with self._auth_lock:
            if stale_generation is not None and not force:
                if self._session_generation != stale_generation and self._session_cookie and self._session_csrf:
                    return
            elif self._session_cookie and self._session_csrf and not force:
                return

            common_headers = {
                "Host": self.uapi_public_host,
                "X-Forwarded-Proto": "https",
                "Origin": f"https://{self.uapi_public_host}",
                "Referer": f"https://{self.uapi_public_host}/",
                "Accept": "application/json",
            }

            def _extract_cookies(resp: httpx.Response) -> dict[str, str]:
                out: dict[str, str] = {}
                for hdr in resp.headers.get_list("set-cookie"):
                    first = hdr.split(";", 1)[0].strip()
                    if "=" in first:
                        k, v = first.split("=", 1)
                        if v:
                            out[k.strip()] = v.strip()
                return out

            r_csrf = await self.http_client.get(
                f"{self.uapi_base_url}/auth/csrf",
                headers=common_headers,
                timeout=AUTH_TIMEOUT,
            )
            r_csrf.raise_for_status()
            csrf_token = (r_csrf.json().get("data") or {}).get("csrf_token") or ""
            csrf_cookies = _extract_cookies(r_csrf)
            login_cookies = "; ".join(f"{k}={v}" for k, v in csrf_cookies.items())

            r_login = await self.http_client.post(
                f"{self.uapi_base_url}/auth/login",
                json={"username": self.uapi_admin_user, "password": self.uapi_admin_password},
                headers={
                    **common_headers,
                    "Content-Type": "application/json",
                    "Cookie": login_cookies,
                    "X-CSRF-Token": csrf_token,
                },
                timeout=AUTH_TIMEOUT,
            )
            r_login.raise_for_status()
            body = r_login.json()
            sess_csrf = (body.get("data") or {}).get("csrf_token") or csrf_token
            merged = dict(csrf_cookies)
            merged.update(_extract_cookies(r_login))
            self._session_cookie = "; ".join(f"{k}={v}" for k, v in merged.items())
            self._session_csrf = sess_csrf
            self._session_generation += 1

    async def _sync_account(self, account_id: int) -> bool:
        for attempt in range(2):
            await self._ensure_sync_session()
            generation = self._session_generation
            cookie = self._session_cookie
            csrf = self._session_csrf
            self.sync_calls += 1
            headers = {
                "Host": self.uapi_public_host,
                "X-Forwarded-Proto": "https",
                "Origin": f"https://{self.uapi_public_host}",
                "Referer": f"https://{self.uapi_public_host}/",
                "Accept": "application/json",
                "Cookie": cookie,
                "X-CSRF-Token": csrf,
            }
            if self._adaptive_sync_enabled():
                headers["X-Mail-IDLE"] = "1"
            requested = None
            if perf.delivery_enabled():
                try:
                    requested = time.perf_counter()
                except Exception:
                    logger.debug("Skipped sync request start time")
            try:
                resp = await self.http_client.post(
                    f"{self.uapi_base_url}/accounts/{account_id}/sync",
                    headers=headers,
                    timeout=SYNC_TIMEOUT,
                )
            finally:
                if requested is not None:
                    _record_sync_duration(
                        self, account_id, "server.sync_request_ms", requested, time.perf_counter
                    )
            if resp.status_code in (401, 403) and attempt == 0:
                await self._ensure_sync_session(stale_generation=generation)
                continue
            self._last_sync_status[int(account_id)] = int(resp.status_code)
            return 200 <= resp.status_code < 300
        return False

    def _adaptive_sync_enabled(self) -> bool:
        return self.idle_adaptive_sync and not self.publish_new_mail

    def _adaptive_window_seconds(self, burst_count: int) -> float:
        if burst_count <= 1:
            return 0.0
        steps = min(max(burst_count - 2, 0), 5)
        return min(
            ADAPTIVE_SYNC_MAX_WINDOW_S,
            ADAPTIVE_SYNC_MIN_WINDOW_S + steps * ADAPTIVE_SYNC_INTENSITY_STEP_S,
        )

    def _record_adaptive_event(self, st: dict[str, Any], now: float) -> None:
        last = float(st.get("adaptive_last_event_at") or 0.0)
        if last <= 0.0 or now - last > ADAPTIVE_SYNC_QUIET_S:
            st["adaptive_burst_count"] = 0
        st["adaptive_last_event_at"] = now
        burst_count = int(st.get("adaptive_burst_count") or 0) + 1
        st["adaptive_burst_count"] = burst_count
        pending_since = float(st.get("adaptive_pending_since") or 0.0)
        if pending_since <= 0.0:
            # Time spent in the current POST already counts towards the
            # burst window. A slow request need not pay it again on return.
            pending_since = st.get("dispatch_at", now)
            st["adaptive_pending_since"] = pending_since
        elif st["adaptive_due_at"] <= now:
            # A ready batch stays ready even if more events arrive before
            # its task gets CPU time or while the previous POST completes.
            return
        if burst_count <= 1:
            due = pending_since
        else:
            due = pending_since + self._adaptive_window_seconds(burst_count)
        st["adaptive_due_at"] = max(0.0, due)

    def _state_for(self, account_id: int) -> dict[str, Any]:
        st = self._sync_states.get(account_id)
        if st is None:
            st = {
                "dirty": False,
                "running": False,
                "retry_count": 0,
                "next_retry_at": 0.0,
                "pending_recipients": set(),
                "task": None,
                "last_error": "",
                "retry_exhausted": False,
                "adaptive_last_event_at": 0.0,
                "adaptive_burst_count": 0,
                "adaptive_pending_since": 0.0,
                "adaptive_due_at": 0.0,
            }
            self._sync_states[account_id] = st
        return st

    def _ensure_worker(self) -> None:
        if self._worker_task is None or self._worker_task.done():
            self._worker_task = asyncio.create_task(
                self._supervise_sync(), name="maddy-idle-sync"
            )

    def _ensure_retry_task(self) -> None:
        if self._stop.is_set():
            return
        if self._retry_task is None or self._retry_task.done():
            self._retry_task = asyncio.create_task(
                self._retry_loop(), name="maddy-idle-retry"
            )

    def _wake_retry_loop(self) -> None:
        self._retry_wakeup.set()

    async def _supervise_sync(self) -> None:
        try:
            while not self._stop.is_set():
                tasks = [
                    st[key]
                    for st in self._sync_states.values()
                    for key in ("task", "recheck")
                    if st.get(key) is not None and not st[key].done()
                ]
                if not tasks:
                    break
                await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        except asyncio.CancelledError:
            raise
        finally:
            self._worker_task = None

    async def _account_sync_loop(self, account_id: int) -> None:
        st = self._state_for(account_id)
        try:
            if not self._adaptive_sync_enabled() and self.debounce_ms > 0 and not st["retry_count"]:
                await asyncio.sleep(self.debounce_ms / 1000.0)
            while not self._stop.is_set():
                st = self._state_for(account_id)
                now = time.monotonic()
                if float(st.get("next_retry_at") or 0.0) > now:
                    break
                if not st.get("dirty"):
                    break
                if self._adaptive_sync_enabled():
                    due = float(st.get("adaptive_due_at") or 0.0)
                    if due > now:
                        await asyncio.sleep(
                            min(due - now, ADAPTIVE_SYNC_MAX_WINDOW_S)
                        )
                        continue
                st["running"] = True
                try:
                    await self._run_account_sync(account_id, set())
                finally:
                    st["running"] = False
                    if not st.get("dirty"):
                        self._pending_account_ids.discard(account_id)
                    pending_now = set()
                    for other in self._sync_states.values():
                        pending_now.update(other.get("pending_recipients") or set())
                    self._pending_addresses.intersection_update(pending_now)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            self.last_error = f"sync worker failed account={account_id}: {exc}"
            logger.warning("IDLE sync worker error account=%s: %s", account_id, exc)
        finally:
            cur = self._sync_states.get(account_id)
            if cur is not None:
                cur["task"] = None

    def _enqueue_accounts(self, account_ids: list[int], addresses: list[str]) -> None:
        if self._stop.is_set():
            return
        if not account_ids:
            return
        self.coalesced_events += 1
        lower_addrs = [a.strip().lower() for a in (addresses or []) if a and "@" in a]
        if lower_addrs:
            self._pending_addresses.update(lower_addrs)
        now = time.monotonic()
        adaptive = self._adaptive_sync_enabled()
        collect = perf.delivery_enabled()
        for aid in dict.fromkeys(map(int, account_ids)):
            st = self._state_for(aid)
            if collect:
                st.setdefault("delivery_enqueued", now)
            st["dirty"] = True
            if lower_addrs:
                st["pending_recipients"].update(lower_addrs)
            if adaptive:
                self._record_adaptive_event(st, now)
            self._pending_account_ids.add(aid)
            # Only the retry loop consumes a scheduled deadline, even if
            # an arrival runs just before the timer callback.
            if st.get("next_retry_at"):
                continue
            if st.get("task") is None or st["task"].done():
                st["task"] = asyncio.create_task(
                    self._account_sync_loop(aid), name=f"maddy-sync:{aid}"
                )
        self._ensure_worker()

    def _retry_delay(self, retry_count: int) -> float:
        idx = min(max(retry_count - 1, 0), len(self.retry_backoff) - 1)
        base = float(self.retry_backoff[idx])
        delay = base * random.uniform(0.8, 1.2)
        return max(0.0, min(60.0, delay))

    def _schedule_retry(self, account_id: int, st: dict[str, Any], reason: str) -> None:
        st["retry_count"] = int(st.get("retry_count") or 0) + 1
        st["dirty"] = False
        st["adaptive_pending_since"] = 0.0
        st["adaptive_due_at"] = 0.0
        if st["retry_count"] > self.max_sync_retries:
            st["next_retry_at"] = 0.0
            st["retry_exhausted"] = True
            self.last_error = (
                f"sync failed account {account_id}: retries exhausted after "
                f"{self.max_sync_retries} retries ({reason}); falling back to periodic reconcile"
            )
            logger.error(
                "IDLE sync retries exhausted account=%s: %s", account_id, reason
            )
            return
        delay = self._retry_delay(st["retry_count"])
        st["next_retry_at"] = time.monotonic() + delay
        st["retry_exhausted"] = False
        logger.warning(
            "IDLE sync failed account=%s: %s (retry #%d in %.2fs)",
            account_id, reason, st["retry_count"], delay,
        )
        self._ensure_retry_task()
        self._wake_retry_loop()

    async def _retry_loop(self) -> None:
        try:
            while not self._stop.is_set():
                now = time.monotonic()
                due: list[int] = []
                next_at: float | None = None
                for aid, st in list(self._sync_states.items()):
                    nr = float(st.get("next_retry_at") or 0.0)
                    if nr <= 0.0:
                        continue
                    if nr <= now:
                        due.append(aid)
                    elif next_at is None or nr < next_at:
                        next_at = nr
                for aid in due:
                    st = self._sync_states.get(aid)
                    if st is None:
                        continue
                    st["next_retry_at"] = 0.0
                    st["dirty"] = True
                    st["adaptive_pending_since"] = 0.0
                    st["adaptive_due_at"] = 0.0
                    self._pending_account_ids.add(aid)
                    if st.get("task") is None or st["task"].done():
                        st["task"] = asyncio.create_task(
                            self._account_sync_loop(aid), name=f"maddy-sync:{aid}"
                        )
                    self._ensure_worker()
                if due:
                    continue
                if next_at is None:
                    break
                wait = max(0.0, next_at - time.monotonic())
                self._retry_wakeup.clear()
                try:
                    await asyncio.wait_for(self._retry_wakeup.wait(), timeout=wait)
                except asyncio.TimeoutError:
                    pass
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.warning("IDLE retry loop error: %s", exc)
        finally:
            self._retry_task = None

    async def _snapshot_max_msg_id(self, account_id: int) -> int | None:
        try:
            async with self.pg_pool.connection() as conn:
                async with conn.cursor() as cur:
                    await cur.execute(
                        """
                        SELECT COALESCE(MAX(am.message_id), 0) AS max_id
                        FROM alias_messages am
                        JOIN aliases al ON al.id = am.alias_id
                        WHERE al.account_id = %s
                        """,
                        (int(account_id),),
                    )
                    rows = await cur.fetchall()
            row = rows[0] if rows else None
            if not row:
                return 0
            if isinstance(row, dict):
                return int(row.get("max_id") or 0)
            return int(row[0] or 0)
        except Exception as exc:
            logger.warning("snapshot max message id failed account=%s: %s", account_id, exc)
            return None

    async def _fetch_new_addresses_since(self, account_id: int, since_id: int) -> set[str]:
        async with self.pg_pool.connection() as conn:
            async with conn.cursor() as cur:
                await cur.execute(
                    """
                    SELECT DISTINCT lower(al.address::text) AS address
                    FROM alias_messages am
                    JOIN aliases al ON al.id = am.alias_id
                    WHERE al.account_id = %s AND am.message_id > %s
                    """,
                    (int(account_id), int(since_id)),
                )
                rows = await cur.fetchall()
        out: set[str] = set()
        for r in rows or []:
            if isinstance(r, dict):
                addr = r.get("address")
            elif isinstance(r, (tuple, list)) and r:
                addr = r[0]
            else:
                addr = None
            if addr:
                val = str(addr).strip().lower()
                if "@" in val:
                    out.add(val)
        return out

    async def _run_account_sync(self, account_id: int, hint_addresses: set[str]) -> None:
        t0 = time.perf_counter()
        self.sync_batches += 1
        st = self._state_for(account_id)
        # The committed event feed already identifies each affected alias.
        max_before = await self._snapshot_max_msg_id(account_id) if self.publish_new_mail else None
        ok = False
        err = ""
        try:
            async with self._sync_sem:
                # Include arrivals during snapshot and semaphore contention.
                # Only arrivals after dispatch need another serial POST.
                hint_addresses.update(st.get("pending_recipients", ()))
                st["pending_recipients"] = set()
                st["dirty"] = False
                st["adaptive_pending_since"] = 0.0
                st["adaptive_due_at"] = 0.0
                enqueued = st.pop("delivery_enqueued", None)
                if self._adaptive_sync_enabled():
                    st["dispatch_at"] = time.monotonic()
                if enqueued is not None and perf.delivery_enabled():
                    _record_sync_duration(
                        self, account_id, "server.idle_wait_ms", enqueued, time.monotonic
                    )
                ok = await self._sync_account(account_id)
            if not ok:
                err = "non-2xx response"
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            ok = False
            err = str(exc)
        finally:
            st.pop("dispatch_at", None)

        if not ok:
            self.sync_failures += 1
            st["last_error"] = err
            self.last_error = f"sync failed account {account_id}: {err}"
            if hint_addresses:
                st["pending_recipients"].update(
                    a.strip().lower() for a in hint_addresses if a and "@" in a
                )
            self._schedule_retry(account_id, st, err)
            return

        # HTTP success ends retry ownership immediately. A delayed publication
        # must never reset a newer failure's backoff.
        st["retry_count"] = 0
        st["next_retry_at"] = 0.0
        st["retry_exhausted"] = False
        st["last_error"] = ""
        accepted = max_before is not None and self._last_sync_status.get(account_id) == 202
        accepted_at = time.monotonic() if accepted else None
        # One outstanding archive check per account. Allow one follow-up POST
        # ahead of it, then apply backpressure outside the global sync slot.
        previous = st.pop("recheck", None)
        if previous is not None:
            await previous
        if accepted:
            st["recheck"] = asyncio.create_task(
                self._finish_sync(account_id, hint_addresses, max_before, t0, accepted_at),
                name=f"maddy-recheck:{account_id}",
            )
        else:
            await self._finish_sync(account_id, hint_addresses, max_before, t0, None)

    async def _finish_sync(
        self, account_id: int, hint_addresses: set[str], max_before: int | None,
        t0: float, accepted_at: float | None,
    ) -> None:
        db_addrs: set[str] = set()
        exact = False
        if max_before is not None:
            offsets = ()
            if accepted_at is not None:
                offsets = RECHECK_WITH_HINTS_S if hint_addresses else RECHECK_WITHOUT_HINTS_S
            for offset in (0.0, *offsets):
                if self._stop.is_set():
                    return
                if offset and accepted_at is not None:
                    delay = accepted_at + offset - time.monotonic()
                    if delay <= 0 and offset != offsets[-1]:
                        continue
                    if delay > 0:
                        await asyncio.sleep(delay)
                try:
                    async with self._pg_recheck_sem:
                        db_addrs = await self._fetch_new_addresses_since(account_id, max_before)
                except Exception as exc:
                    # A failed read consumes this attempt, never another POST.
                    logger.warning("new-mail address query failed account=%s: %s", account_id, exc)
                    exact = False
                    continue
                exact = accepted_at is None or bool(db_addrs or hint_addresses)
                if db_addrs:
                    break
        affected = set(db_addrs)
        affected.update(a.strip().lower() for a in hint_addresses if a and "@" in a)

        dt_ms = (time.perf_counter() - t0) * 1000.0
        self.push_count += 1
        self.last_push_ts = time.time()
        self.last_sync_ms = dt_ms
        domains = sorted({
            a.split("@", 1)[1] for a in affected if "@" in a
        })
        logger.info(
            "IDLE push synced account=%s addresses=%s exact=%s in %.1fms",
            account_id, sorted(affected), exact, dt_ms,
        )
        if self.on_unread_invalidate is not None:
            try:
                self.on_unread_invalidate()
            except Exception:
                pass
        if self.publish_new_mail:
            self.event_hub.publish({
                "type": "new_mail",
                "domains": domains,
                "addresses": sorted(affected),
                "synced_accounts": [int(account_id)],
                "exact": bool(exact),
                "sync_ms": round(dt_ms, 1),
                "ts": int(time.time()),
            })

"""Resolve a message's OTP without sharing results across archive revisions."""

import asyncio
import time
from collections import OrderedDict
from collections.abc import Awaitable, Callable
from typing import Any, NamedTuple
from weakref import WeakKeyDictionary

from .mail_parser import EmlVersion, clean_otp, eml_file_version, has_traditional_otp_hint, parse_eml_version

_ParseEml = Callable[[str], Awaitable[tuple[str, str, list[dict[str, Any]]]]]
_TTL_SECONDS = 30.0
_MAX_ENTRIES = 512
_MAX_KEY_CHARS = 2048


class _Key(NamedTuple):
    message_id: str
    root: str
    path: str
    version: EmlVersion | None
    raw: str
    subject: str


def _clean(key: _Key, html: str, text: str) -> tuple[str | None, bool]:
    code = clean_otp(key.raw, key.subject, text, html)
    if eml_file_version(key.root, key.path) != key.version:
        return None, False  # Changed during the read. Discard even a positive match.
    # A missing archive still has the legacy subject-only fallback. Never retain it.
    cacheable = (
        key.version is not None
        and bool(key.message_id)
        and 4 <= len(code) <= 8
        and code.isdecimal()
        and bool((text or "").strip() or (html or "").strip())
        and sum(map(len, (key.message_id, key.root, key.path, key.version[0], key.raw, key.subject)))
        <= _MAX_KEY_CHARS
    )
    return code, cacheable


class _Resolver:
    def __init__(self) -> None:
        self.cache: OrderedDict[_Key, tuple[float, str]] = OrderedDict()
        self.pending: dict[_Key, asyncio.Task[str | None]] = {}
        self.versions: dict[tuple[str, str], asyncio.Task[EmlVersion | None]] = {}

    async def version(self, root: str, path: str) -> EmlVersion | None:
        lookup = (root, path)
        task = self.versions.get(lookup)
        if task is None or task.done():
            task = asyncio.create_task(asyncio.to_thread(eml_file_version, root, path))
            self.versions[lookup] = task

            def finished(done: asyncio.Task[EmlVersion | None]) -> None:
                if self.versions.get(lookup) is done:
                    self.versions.pop(lookup, None)
                if not done.cancelled():
                    done.exception()

            task.add_done_callback(finished)
        return await asyncio.shield(task)

    async def _parse(self, key: _Key, parse_eml: _ParseEml, gate: asyncio.Semaphore | None) -> str | None:
        if gate is not None and key.version is not None:
            # A single work item covers file parsing + cleaning, sharing the MIME budget.
            def read_and_clean():
                html, text, _ = parse_eml_version(key.version)
                return _clean(key, html, text)
            async with gate:
                code, cacheable = await asyncio.to_thread(read_and_clean)
        else:
            html, text, _ = await parse_eml(key.path)
            code, cacheable = await asyncio.to_thread(_clean, key, html, text)
        if cacheable and code:
            self.cache[key] = (time.monotonic() + _TTL_SECONDS, code)
            if len(self.cache) > _MAX_ENTRIES:
                self.cache.popitem(last=False)
        return code

    async def resolve(self, key: _Key, parse_eml: _ParseEml, gate: asyncio.Semaphore | None) -> str | None:
        # Fixed TTL, in insertion order. Hits never extend a code's lifetime.
        now = time.monotonic()
        while self.cache and next(iter(self.cache.values()))[0] <= now:
            self.cache.popitem(last=False)
        cached = self.cache.get(key)
        if cached is not None:
            return cached[1]

        task = self.pending.get(key)
        if task is None:
            task = asyncio.create_task(self._parse(key, parse_eml, gate))
            self.pending[key] = task

            def finished(done: asyncio.Task[str | None]) -> None:
                self.pending.pop(key, None)
                if not done.cancelled():
                    done.exception()  # Observe failures even if all waiters disconnected.

            task.add_done_callback(finished)
        return await asyncio.shield(task)


_resolvers: WeakKeyDictionary[asyncio.AbstractEventLoop, _Resolver] = WeakKeyDictionary()


async def resolve_otp(
    row: dict, *, latest: bool, root: str, parse_eml: _ParseEml, gate: asyncio.Semaphore | None = None
) -> str:
    raw = str(row.get("otp") or "").strip()
    subject = str(row.get("subject") or "")
    if not raw and not latest:
        if subject.isascii() or not await asyncio.to_thread(has_traditional_otp_hint, subject):
            return ""
    path = str(row.get("content_path") or "")
    if not path:
        return await asyncio.to_thread(clean_otp, raw, subject)

    loop = asyncio.get_running_loop()
    resolver = _resolvers.get(loop)
    if resolver is None:
        resolver = _resolvers[loop] = _Resolver()
    message_id = str(row.get("id") or row.get("message_id") or "")
    if message_id:
        message_id = str(row.get("alias_id") or "") + ":" + message_id
    # Retry once on replacement or deletion. An unstable read is never a hit.
    for _ in range(2):
        version = await resolver.version(root, path)
        key = _Key(message_id, root, path, version, raw, subject)
        code = await resolver.resolve(key, parse_eml, gate)
        if code is not None:
            return code
    return ""

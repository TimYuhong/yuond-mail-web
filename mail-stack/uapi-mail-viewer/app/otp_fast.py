"""Safe fast-path wrapper for post-200 /json/{code} OTP response sanitization.

Upstream Go /api/v1/otp supports both legacy dict payloads (with `code`) and v2
list payloads (`[{otp, time}]`), and performs sync, access updates, auth, and
rate limiting. Without a reliable mailbox version token, OTP results must not
be cached per-alias across requests.

This fast-path only skips sanitization when the payload unambiguously needs no
filtering:
- Non-dict payloads (including v2 lists) pass through untouched.
- Dict payloads with missing, falsy, or whitespace-only `code` return untouched.
- All other dict payloads delegate directly to `await fallback(request, alias_id, body)`.
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from typing import Any


async def sanitize(
    request: Any,
    alias_id: int,
    body: Any,
    fallback: Callable[[Any, int, Any], Awaitable[Any]],
) -> Any:
    if not isinstance(body, dict):
        return body
    raw_code = body.get("code")
    if not raw_code or not str(raw_code).strip():
        return body
    return await fallback(request, alias_id, body)

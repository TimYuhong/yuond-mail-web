from time import time_ns
from typing import Any

_SECOND_NS = 1_000_000_000
_HOUR_NS = 3600 * _SECOND_NS
_UTC_OFFSET_HOURS = 8

_TREND_SQL = """
SELECT (m.internal_date - %s) / %s AS hour_index, COUNT(*) AS total
FROM archived_messages m
WHERE m.internal_date >= %s AND m.internal_date <= %s
  AND EXISTS (SELECT 1 FROM alias_messages am WHERE am.message_id = m.id)
GROUP BY 1
"""


async def get_arrival_trend(pool: Any, *, now_ns: int | None = None) -> dict:
    if now_ns is None:
        now_ns = time_ns()
    current_hour = now_ns // _HOUR_NS
    midnight = current_hour - (current_hour + _UTC_OFFSET_HOURS) % 24
    first_hour = midnight - 6 * 24
    start_ns = first_hour * _HOUR_NS

    async with pool.connection() as conn:
        async with conn.cursor() as cur:
            await cur.execute(_TREND_SQL, (start_ns, _HOUR_NS, start_ns, now_ns))
            rows = await cur.fetchall()

    # Both windows use whole hours since the first Beijing midnight.
    hourly = [0] * 24
    daily = [0] * 7
    hourly_start = current_hour - 23 - first_hour
    for row in rows:
        index = row["hour_index"]
        daily[index // 24] += row["total"]
        if index >= hourly_start:
            hourly[index - hourly_start] = row["total"]
    return {"as_of": now_ns // _SECOND_NS, "hourly": hourly, "daily": daily}

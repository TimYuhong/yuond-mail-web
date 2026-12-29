import asyncio
import bisect
import threading
import time
from dataclasses import dataclass
from typing import Any, Callable

_PG_GROUPED_ALL_SQL = """
SELECT a.id AS alias_id,
       lower(a.address::text) AS address,
       COUNT(*) AS total
FROM alias_messages am
JOIN aliases a ON a.id = am.alias_id
GROUP BY a.id, lower(a.address::text)
"""

_PG_GROUPED_BY_IDS_SQL = """
SELECT a.id AS alias_id,
       lower(a.address::text) AS address,
       COUNT(*) AS total
FROM alias_messages am
JOIN aliases a ON a.id = am.alias_id
WHERE am.alias_id = ANY(%s)
GROUP BY a.id, lower(a.address::text)
"""

_PG_MATCHING_READS_SQL = """
SELECT am.alias_id, COUNT(*) AS read_count
FROM alias_messages am
JOIN unnest(%s::bigint[], %s::bigint[]) AS r(alias_id, message_id)
  ON am.alias_id = r.alias_id AND am.message_id = r.message_id
GROUP BY am.alias_id
"""

_PG_ALIAS_PAIRS_FIRST_SQL = """
SELECT alias_id, message_id
FROM alias_messages
WHERE alias_id = ANY(%s)
ORDER BY alias_id, message_id
LIMIT %s
"""

_PG_ALIAS_PAIRS_AFTER_SQL = """
SELECT alias_id, message_id
FROM alias_messages
WHERE alias_id = ANY(%s)
  AND (alias_id, message_id) > (%s, %s)
ORDER BY alias_id, message_id
LIMIT %s
"""


@dataclass(frozen=True, slots=True)
class _AliasStat:
    address: str
    total: int
    unread: int


class MailStats:
    """In-process per-alias incremental unread statistics with SQLite reads as source of truth.

    - Single-flight refresh serialized via an asyncio lock.
    - Synchronous, thread-safe generation-tracked invalidation so concurrent writes
      during an in-flight refresh can never be lost.
    - Batched read-only grouped queries in PG & SQLite; excludes Vault aliases and
      empty mailboxes to preserve the existing `{address: {total, unread}}` contract.
    """

    def __init__(
        self,
        pool: Any,
        reads: Any,
        *,
        reconcile_interval_s: float | None = 60.0,
        read_batch_size: int = 5000,
        alias_batch_size: int = 500,
        max_refresh_passes: int = 8,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._pool = pool
        self._reads = reads
        self._reconcile_interval_s = (
            None if reconcile_interval_s is None else max(0.0, float(reconcile_interval_s))
        )
        self._read_batch_size = max(1, int(read_batch_size))
        self._alias_batch_size = max(1, int(alias_batch_size))
        self._max_refresh_passes = max(1, int(max_refresh_passes))
        self._clock = clock

        self._state_lock = threading.Lock()
        self._refresh_lock = asyncio.Lock()

        self._seq: int = 0
        self._full_dirty: bool = True
        self._full_gen: int = 0
        self._dirty_aliases: dict[int, int] = {}

        self._initialized: bool = False
        self._last_full_reconcile: float = 0.0
        self._by_alias: dict[int, _AliasStat] = {}
        self._vault_ids: set[int] = set()

    def invalidate(self, alias_id: int | None = None) -> None:
        """Synchronously mark one alias (or all aliases when None) dirty."""
        with self._state_lock:
            self._seq += 1
            seq = self._seq
            if alias_id is None:
                self._full_dirty = True
                self._full_gen = seq
                self._dirty_aliases.clear()
            else:
                self._dirty_aliases[int(alias_id)] = seq

    async def reconcile(self) -> None:
        """Force a full single-flight reconciliation."""
        self.invalidate(None)
        async with self._refresh_lock:
            await self._ensure_fresh_locked()

    async def summary(self, addresses: list[str] | None = None) -> dict[str, dict[str, int]]:
        """Return `{address: {"total": int, "unread": int}}`, excluding Vault and empty aliases."""
        filter_addrs: set[str] | None = None
        if addresses is not None:
            filter_addrs = {
                str(addr).strip().lower()
                for addr in addresses
                if str(addr).strip()
            }
            if not filter_addrs:
                return {}

        async with self._refresh_lock:
            await self._ensure_fresh_locked()
            return self._build_summary_locked(filter_addrs)

    async def unread_by_alias(self) -> dict[int, int]:
        async with self._refresh_lock:
            await self._ensure_fresh_locked()
            return {
                aid: stat.unread
                for aid, stat in self._by_alias.items()
                if stat.unread > 0 and aid not in self._vault_ids
            }

    def _build_summary_locked(
        self, filter_addrs: set[str] | None
    ) -> dict[str, dict[str, int]]:
        out: dict[str, dict[str, int]] = {}
        for aid, stat in self._by_alias.items():
            if aid in self._vault_ids or stat.total <= 0:
                continue
            if filter_addrs is not None and stat.address not in filter_addrs:
                continue
            existing = out.get(stat.address)
            if existing is None:
                out[stat.address] = {"total": stat.total, "unread": stat.unread}
            else:
                existing["total"] += stat.total
                existing["unread"] += stat.unread
        return out

    async def _ensure_fresh_locked(self) -> None:
        for pass_idx in range(self._max_refresh_passes):
            now = self._clock()
            need_full = False
            start_seq = 0
            start_full_gen = 0
            target_gens: dict[int, int] = {}

            with self._state_lock:
                periodic_due = (
                    pass_idx == 0
                    and self._initialized
                    and self._reconcile_interval_s is not None
                    and (now - self._last_full_reconcile) >= self._reconcile_interval_s
                )
                if not self._initialized or self._full_dirty or periodic_due:
                    need_full = True
                    start_seq = self._seq
                    start_full_gen = self._full_gen
                elif self._dirty_aliases:
                    target_gens = dict(self._dirty_aliases)
                    start_full_gen = self._full_gen
                else:
                    return

            if need_full:
                new_stats, new_vault_ids = await self._compute_full()
                done_at = self._clock()
                with self._state_lock:
                    self._by_alias = new_stats
                    self._vault_ids = set(new_vault_ids)
                    self._initialized = True
                    self._last_full_reconcile = done_at
                    if self._full_gen == start_full_gen:
                        self._full_dirty = False
                    stale_dirty = [
                        aid
                        for aid, gen in self._dirty_aliases.items()
                        if gen <= start_seq
                    ]
                    for aid in stale_dirty:
                        self._dirty_aliases.pop(aid, None)
                    if not self._full_dirty and not self._dirty_aliases:
                        return
            else:
                prev_vault_ids = set(self._vault_ids)
                refreshed, new_vault_ids, effective_ids = await self._compute_aliases(
                    list(target_gens.keys()), prev_vault_ids
                )
                with self._state_lock:
                    if self._full_gen != start_full_gen:
                        continue
                    for aid in effective_ids:
                        stat = refreshed.get(aid)
                        if stat is not None and stat.total > 0 and aid not in new_vault_ids:
                            self._by_alias[aid] = stat
                        else:
                            self._by_alias.pop(aid, None)
                    for aid in new_vault_ids:
                        self._by_alias.pop(aid, None)
                    self._vault_ids = set(new_vault_ids)
                    for aid, gen in target_gens.items():
                        if self._dirty_aliases.get(aid) == gen:
                            self._dirty_aliases.pop(aid, None)
                    if not self._full_dirty and not self._dirty_aliases:
                        return

    async def _compute_full(self) -> tuple[dict[int, _AliasStat], set[int]]:
        vault_ids = {int(aid) for aid in await self._reads.aget_vault_alias_ids()}
        rows = await self._fetch_pg_grouped_totals(None)
        pg_totals = self._collect_pg_totals(rows, vault_ids)
        if not pg_totals:
            return {}, vault_ids
        verified_reads = await self._compute_verified_reads(pg_totals, is_full=True)
        return self._assemble_stats(pg_totals, verified_reads), vault_ids

    async def _compute_aliases(
        self, alias_ids: list[int], prev_vault_ids: set[int]
    ) -> tuple[dict[int, _AliasStat], set[int], list[int]]:
        vault_ids = {int(aid) for aid in await self._reads.aget_vault_alias_ids()}
        unvaulted = prev_vault_ids - vault_ids
        effective_ids = sorted({int(aid) for aid in alias_ids} | unvaulted)
        query_ids = [aid for aid in effective_ids if aid not in vault_ids]
        if not query_ids:
            return {}, vault_ids, effective_ids
        rows = await self._fetch_pg_grouped_totals(query_ids)
        pg_totals = self._collect_pg_totals(rows, vault_ids)
        if not pg_totals:
            return {}, vault_ids, effective_ids
        verified_reads = await self._compute_verified_reads(pg_totals, is_full=False)
        return self._assemble_stats(pg_totals, verified_reads), vault_ids, effective_ids

    @staticmethod
    def _collect_pg_totals(
        rows: list[dict[str, Any]], vault_ids: set[int]
    ) -> dict[int, tuple[str, int]]:
        totals: dict[int, tuple[str, int]] = {}
        for row in rows:
            aid = int(row["alias_id"])
            if aid in vault_ids:
                continue
            total = int(row["total"] or 0)
            if total <= 0:
                continue
            addr = str(row.get("address") or "").strip().lower()
            if not addr:
                continue
            totals[aid] = (addr, total)
        return totals

    @staticmethod
    def _assemble_stats(
        pg_totals: dict[int, tuple[str, int]], verified_reads: dict[int, int]
    ) -> dict[int, _AliasStat]:
        stats: dict[int, _AliasStat] = {}
        for aid, (addr, total) in pg_totals.items():
            read_cnt = verified_reads.get(aid, 0)
            unread = max(0, total - read_cnt)
            stats[aid] = _AliasStat(address=addr, total=total, unread=unread)
        return stats

    async def _fetch_pg_grouped_totals(
        self, alias_ids: list[int] | None
    ) -> list[dict[str, Any]]:
        if alias_ids is None:
            async with self._pool.connection() as conn:
                async with conn.cursor() as cur:
                    await cur.execute(_PG_GROUPED_ALL_SQL)
                    return list(await cur.fetchall() or [])

        ids = sorted({int(a) for a in alias_ids})
        if not ids:
            return []
        all_rows: list[dict[str, Any]] = []
        async with self._pool.connection() as conn:
            async with conn.cursor() as cur:
                for start in range(0, len(ids), self._alias_batch_size):
                    chunk = ids[start:start + self._alias_batch_size]
                    await cur.execute(_PG_GROUPED_BY_IDS_SQL, (chunk,))
                    all_rows.extend(await cur.fetchall() or [])
        return all_rows

    async def _compute_verified_reads(
        self,
        pg_totals: dict[int, tuple[str, int]],
        *,
        is_full: bool,
    ) -> dict[int, int]:
        active_ids = sorted(pg_totals.keys())
        if not active_ids:
            return {}

        has_fast_helpers = (
            hasattr(self._reads, "aget_read_counts_by_alias")
            and hasattr(self._reads, "alist_read_pairs_for_aliases_after")
            and hasattr(self._reads, "acount_read_pairs_by_alias")
        )
        if not has_fast_helpers:
            return await self._compute_verified_reads_fallback(active_ids)

        if is_full and len(active_ids) > self._alias_batch_size:
            raw_counts = await self._reads.aget_read_counts_by_alias(None)
            read_counts = {
                int(aid): int(cnt)
                for aid, cnt in raw_counts.items()
                if int(aid) in pg_totals and int(cnt) > 0
            }
        else:
            read_counts = await self._reads.aget_read_counts_by_alias(active_ids)
            read_counts = {
                int(aid): int(cnt)
                for aid, cnt in read_counts.items()
                if int(aid) in pg_totals and int(cnt) > 0
            }

        if not read_counts:
            return {}

        bucket_a: list[int] = []
        bucket_b: list[int] = []
        for aid, rc in read_counts.items():
            pg_total = pg_totals[aid][1]
            if rc <= pg_total:
                bucket_a.append(aid)
            else:
                bucket_b.append(aid)

        verified: dict[int, int] = {}

        if bucket_a:
            bucket_a.sort()
            start_idx = 0
            after_aid: int | None = None
            after_mid: int | None = None
            while start_idx < len(bucket_a):
                if after_aid is not None:
                    start_idx = bisect.bisect_left(bucket_a, after_aid, lo=start_idx)
                    if start_idx >= len(bucket_a):
                        break
                pairs = await self._reads.alist_read_pairs_for_aliases_after(
                    bucket_a[start_idx:],
                    after_alias_id=after_aid,
                    after_message_id=after_mid,
                    limit=self._read_batch_size,
                )
                if not pairs:
                    break
                await self._accumulate_pg_matching_reads(pairs, verified)
                if len(pairs) < self._read_batch_size:
                    break
                after_aid, after_mid = int(pairs[-1][0]), int(pairs[-1][1])

        if bucket_b:
            bucket_b.sort()
            for start in range(0, len(bucket_b), self._alias_batch_size):
                chunk_ids = bucket_b[start:start + self._alias_batch_size]
                after_aid = None
                after_mid = None
                while True:
                    pairs = await self._fetch_pg_alias_pairs_after(
                        chunk_ids,
                        after_alias_id=after_aid,
                        after_message_id=after_mid,
                        limit=self._read_batch_size,
                    )
                    if not pairs:
                        break
                    batch_counts = await self._reads.acount_read_pairs_by_alias(pairs)
                    for aid, cnt in batch_counts.items():
                        c = int(cnt)
                        if c > 0:
                            verified[int(aid)] = verified.get(int(aid), 0) + c
                    if len(pairs) < self._read_batch_size:
                        break
                    after_aid, after_mid = pairs[-1]

        return verified

    async def _compute_verified_reads_fallback(
        self, active_ids: list[int]
    ) -> dict[int, int]:
        raw_pairs = await self._reads.aget_read_pairs_for_aliases(active_ids)
        if not raw_pairs:
            return {}
        pairs = sorted({(int(a), int(m)) for a, m in raw_pairs})
        verified: dict[int, int] = {}
        for start in range(0, len(pairs), self._read_batch_size):
            chunk = pairs[start:start + self._read_batch_size]
            await self._accumulate_pg_matching_reads(chunk, verified)
        return verified

    async def _accumulate_pg_matching_reads(
        self,
        pairs: list[tuple[int, int]],
        verified: dict[int, int],
    ) -> None:
        if not pairs:
            return
        alias_col = [int(a) for a, _ in pairs]
        msg_col = [int(m) for _, m in pairs]
        async with self._pool.connection() as conn:
            async with conn.cursor() as cur:
                await cur.execute(_PG_MATCHING_READS_SQL, (alias_col, msg_col))
                rows = await cur.fetchall() or []
        for row in rows:
            aid = int(row["alias_id"])
            cnt = int(row["read_count"] or 0)
            if cnt > 0:
                verified[aid] = verified.get(aid, 0) + cnt

    async def _fetch_pg_alias_pairs_after(
        self,
        alias_ids: list[int],
        *,
        after_alias_id: int | None,
        after_message_id: int | None,
        limit: int,
    ) -> list[tuple[int, int]]:
        async with self._pool.connection() as conn:
            async with conn.cursor() as cur:
                if after_alias_id is None:
                    await cur.execute(_PG_ALIAS_PAIRS_FIRST_SQL, (alias_ids, int(limit)))
                else:
                    cursor_mid = 0 if after_message_id is None else int(after_message_id)
                    await cur.execute(
                        _PG_ALIAS_PAIRS_AFTER_SQL,
                        (alias_ids, int(after_alias_id), cursor_mid, int(limit)),
                    )
                rows = await cur.fetchall() or []
        return [(int(r["alias_id"]), int(r["message_id"])) for r in rows]

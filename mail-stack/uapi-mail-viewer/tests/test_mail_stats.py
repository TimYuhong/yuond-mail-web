import asyncio
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Any, Callable

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app.db import ReadStateStore  # noqa: E402
from app.mail_stats import MailStats  # noqa: E402


def _norm(sql: str) -> str:
    return " ".join(sql.lower().split())


class FakePgPool:
    """In-memory PostgreSQL stand-in supporting MailStats grouped & keyset queries."""

    def __init__(
        self,
        aliases: dict[int, str] | None = None,
        alias_messages: set[tuple[int, int]] | None = None,
    ) -> None:
        self.aliases: dict[int, str] = dict(aliases or {})
        self.alias_messages: set[tuple[int, int]] = {
            (int(a), int(m)) for a, m in (alias_messages or set())
        }
        self.executed: list[tuple[str, Any]] = []
        self.fail_next: bool = False
        self.query_delay: float = 0.0
        self.on_query: Callable[[str, Any], Any] | None = None

    def connection(self):
        return _FakePgConn(self)


class _FakePgConn:
    def __init__(self, pool: FakePgPool) -> None:
        self._pool = pool

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    def cursor(self):
        return _FakePgCursor(self._pool)


class _FakePgCursor:
    def __init__(self, pool: FakePgPool) -> None:
        self._pool = pool
        self._rows: list[dict[str, Any]] = []

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    async def execute(self, sql: str, params: Any = None) -> None:
        s = _norm(sql)
        self._pool.executed.append((s, params))
        self._rows = []

        if self._pool.on_query is not None:
            res = self._pool.on_query(s, params)
            if asyncio.iscoroutine(res):
                await res
        if self._pool.query_delay > 0:
            await asyncio.sleep(self._pool.query_delay)
        if self._pool.fail_next:
            self._pool.fail_next = False
            raise RuntimeError("simulated pg failure")

        # 1) Grouped totals (all or filtered by alias_id = ANY(%s))
        if s.startswith("select a.id as alias_id, lower(a.address::text) as address, count(*) as total"):
            filter_ids: set[int] | None = None
            if "where am.alias_id = any(%s)" in s:
                filter_ids = {int(x) for x in params[0]}
            counts: dict[int, int] = {}
            for aid, _mid in self._pool.alias_messages:
                if aid not in self._pool.aliases:
                    continue
                if filter_ids is not None and aid not in filter_ids:
                    continue
                counts[aid] = counts.get(aid, 0) + 1
            self._rows = [
                {
                    "alias_id": aid,
                    "address": self._pool.aliases[aid].lower(),
                    "total": cnt,
                }
                for aid, cnt in sorted(counts.items())
            ]
            return

        # 2) Bucket A grouped matching read counts via unnest
        if "join unnest(%s::bigint[], %s::bigint[])" in s:
            alias_col, msg_col = params
            counts = {}
            for aid, mid in zip(alias_col, msg_col):
                pair = (int(aid), int(mid))
                if pair in self._pool.alias_messages:
                    counts[pair[0]] = counts.get(pair[0], 0) + 1
            self._rows = [
                {"alias_id": aid, "read_count": cnt}
                for aid, cnt in sorted(counts.items())
            ]
            return

        # 3) Bucket B keyset-paginated PG pairs
        if s.startswith("select alias_id, message_id from alias_messages where alias_id = any(%s)"):
            wanted = {int(x) for x in params[0]}
            if "(alias_id, message_id) > (%s, %s)" in s:
                after = (int(params[1]), int(params[2]))
                limit = int(params[3])
                pairs = sorted(
                    (a, m) for a, m in self._pool.alias_messages
                    if a in wanted and (a, m) > after
                )[:limit]
            else:
                limit = int(params[1])
                pairs = sorted(
                    (a, m) for a, m in self._pool.alias_messages
                    if a in wanted
                )[:limit]
            self._rows = [
                {"alias_id": a, "message_id": m} for a, m in pairs
            ]
            return

        raise AssertionError(f"Unexpected SQL in FakePgPool: {s}")

    async def fetchall(self) -> list[dict[str, Any]]:
        return list(self._rows)


class MinimalReadsMock:
    """Minimal async reads stub lacking new helper methods (tests fallback path)."""

    def __init__(
        self,
        read_pairs: set[tuple[int, int]] | None = None,
        vault_ids: set[int] | None = None,
    ) -> None:
        self.read_pairs = set(read_pairs or set())
        self.vault_ids = set(vault_ids or set())

    async def aget_vault_alias_ids(self, account_id: int | None = None) -> set[int]:
        return set(self.vault_ids)

    async def aget_read_pairs_for_aliases(self, alias_ids) -> set[tuple[int, int]]:
        ids = {int(a) for a in alias_ids}
        return {(a, m) for a, m in self.read_pairs if a in ids}


class ReadStateStoreStatsHelpersTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.tmp = tempfile.mkdtemp(prefix="mail-stats-db-")
        self.store = ReadStateStore(os.path.join(self.tmp, "reads.db"))

    async def asyncTearDown(self) -> None:
        try:
            await asyncio.to_thread(self.store.close)
        finally:
            shutil.rmtree(self.tmp, ignore_errors=True)

    async def test_get_read_counts_by_alias_full_filtered_and_chunked(self) -> None:
        self.assertEqual(await self.store.aget_read_counts_by_alias(), {})
        self.assertEqual(await self.store.aget_read_counts_by_alias([]), {})

        # Seed >500 distinct aliases to exercise chunking (> SQLite 500-param chunk).
        await self.store.abootstrap_from_pairs(
            [(aid, aid * 10) for aid in range(1, 520)]
            + [(1, 11), (1, 12), (519, 5191)]
        )
        all_counts = await self.store.aget_read_counts_by_alias()
        self.assertEqual(len(all_counts), 519)
        self.assertEqual(all_counts[1], 3)
        self.assertEqual(all_counts[2], 1)
        self.assertEqual(all_counts[519], 2)

        subset = await self.store.aget_read_counts_by_alias([1, 1, 519, 9999])
        self.assertEqual(subset, {1: 3, 519: 2})

        chunked = await self.store.aget_read_counts_by_alias(range(1, 525))
        self.assertEqual(chunked, all_counts)

    async def test_list_read_pairs_for_aliases_after_cursor_pagination(self) -> None:
        await self.store.abootstrap_from_pairs([
            (1, 10), (1, 20), (1, 30),
            (2, 5),
            (5, 1), (5, 2),
            (9, 99),
        ])
        collected: list[tuple[int, int]] = []
        after_aid = None
        after_mid = None
        while True:
            page = await self.store.alist_read_pairs_for_aliases_after(
                [5, 1, 2, 100],
                after_alias_id=after_aid,
                after_message_id=after_mid,
                limit=2,
            )
            if not page:
                break
            collected.extend(page)
            if len(page) < 2:
                break
            after_aid, after_mid = page[-1]

        self.assertEqual(
            collected,
            [(1, 10), (1, 20), (1, 30), (2, 5), (5, 1), (5, 2)],
        )
        self.assertEqual(
            await self.store.alist_read_pairs_for_aliases_after([]), []
        )

    async def test_count_read_pairs_by_alias_exact_and_chunked(self) -> None:
        await self.store.amark_read(1, range(1, 520))
        await self.store.amark_read(2, [10, 20])
        self.assertEqual(await self.store.acount_read_pairs_by_alias([]), {})

        # Includes duplicates and non-existent message_ids (>500 items for alias 1).
        probe = (
            [(1, m) for m in range(1, 550)]
            + [(1, 1), (1, 2)]
            + [(2, 10), (2, 99)]
            + [(3, 1)]
        )
        counts = await self.store.acount_read_pairs_by_alias(probe)
        self.assertEqual(counts, {1: 519, 2: 1})


class MailStatsTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.tmp = tempfile.mkdtemp(prefix="mail-stats-test-")
        self.store = ReadStateStore(os.path.join(self.tmp, "reads.db"))
        self.now = 100.0

    async def asyncTearDown(self) -> None:
        try:
            await asyncio.to_thread(self.store.close)
        finally:
            shutil.rmtree(self.tmp, ignore_errors=True)

    def _clock(self) -> float:
        return self.now

    async def test_initial_summary_excludes_vault_and_caches_clean_reads(self) -> None:
        pool = FakePgPool(
            aliases={
                1: "Alice@Example.Test",
                2: "bob@example.test",
                3: "vaulted@example.test",
                4: "empty@example.test",
            },
            alias_messages={(1, 10), (1, 11), (2, 20), (3, 30)},
        )
        await self.store.amark_read(1, [10])
        await self.store.aadd_vault_alias(3, "vaulted@example.test", 1, "private")

        stats = MailStats(pool, self.store, reconcile_interval_s=60.0, clock=self._clock)
        first = await stats.summary()
        self.assertEqual(
            first,
            {
                "alice@example.test": {"total": 2, "unread": 1},
                "bob@example.test": {"total": 1, "unread": 1},
            },
        )
        queries_after_first = len(pool.executed)
        self.assertGreaterEqual(queries_after_first, 1)

        # Mutating caller's returned dict must not corrupt internal cache.
        first["alice@example.test"]["unread"] = 999
        first["injected@example.test"] = {"total": 1, "unread": 1}

        # Clean cache hit must execute zero PG queries.
        second = await stats.summary()
        self.assertEqual(len(pool.executed), queries_after_first)
        self.assertEqual(
            second,
            {
                "alice@example.test": {"total": 2, "unread": 1},
                "bob@example.test": {"total": 1, "unread": 1},
            },
        )

        # Filtered summary uses cache, normalizes case/whitespace, excludes vault & unknown.
        filtered = await stats.summary([
            " ALICE@example.test ",
            "vaulted@example.test",
            "missing@example.test",
        ])
        self.assertEqual(len(pool.executed), queries_after_first)
        self.assertEqual(filtered, {"alice@example.test": {"total": 2, "unread": 1}})
        self.assertEqual(await stats.summary([]), {})
        self.assertEqual(await stats.summary(["   "]), {})

    async def test_incremental_invalidation_only_recomputes_affected_alias(self) -> None:
        pool = FakePgPool(
            aliases={1: "a@example.test", 2: "b@example.test"},
            alias_messages={(1, 10), (1, 11), (2, 20)},
        )
        stats = MailStats(pool, self.store, reconcile_interval_s=60.0, clock=self._clock)
        self.assertEqual(
            await stats.summary(),
            {
                "a@example.test": {"total": 2, "unread": 2},
                "b@example.test": {"total": 1, "unread": 1},
            },
        )

        # Mark one message read on alias 1 and invalidate only alias 1.
        pool.executed.clear()
        await self.store.amark_read(1, [10])
        stats.invalidate(1)
        res = await stats.summary()
        self.assertEqual(
            res,
            {
                "a@example.test": {"total": 2, "unread": 1},
                "b@example.test": {"total": 1, "unread": 1},
            },
        )
        # Must use targeted WHERE am.alias_id = ANY([1]), not full table scan.
        grouped_queries = [
            (sql, params) for sql, params in pool.executed
            if sql.startswith("select a.id as alias_id")
        ]
        self.assertEqual(len(grouped_queries), 1)
        self.assertIn("where am.alias_id = any(%s)", grouped_queries[0][0])
        self.assertEqual(grouped_queries[0][1], ([1],))

        # Double mark_read + invalidate is idempotent (no drift).
        await self.store.amark_read(1, [10])
        stats.invalidate(1)
        self.assertEqual((await stats.summary())["a@example.test"], {"total": 2, "unread": 1})

        # Unmark read restores unread count.
        await self.store.aunmark_read(1, 10)
        stats.invalidate(1)
        self.assertEqual((await stats.summary())["a@example.test"], {"total": 2, "unread": 2})

        # Brand-new alias receiving its first message.
        pool.aliases[3] = "new@example.test"
        pool.alias_messages.add((3, 30))
        stats.invalidate(3)
        res3 = await stats.summary()
        self.assertEqual(res3["new@example.test"], {"total": 1, "unread": 1})

    async def test_empty_mailbox_deletion_and_address_change(self) -> None:
        pool = FakePgPool(
            aliases={1: "a@example.test", 2: "b@example.test"},
            alias_messages={(1, 10), (2, 20), (2, 21)},
        )
        await self.store.amark_read(2, [20])
        stats = MailStats(pool, self.store, reconcile_interval_s=60.0, clock=self._clock)
        self.assertEqual(
            await stats.summary(),
            {
                "a@example.test": {"total": 1, "unread": 1},
                "b@example.test": {"total": 2, "unread": 1},
            },
        )

        # Delete the unread message from alias 2 -> total=1, unread=0.
        pool.alias_messages.remove((2, 21))
        stats.invalidate(2)
        self.assertEqual(
            (await stats.summary())["b@example.test"],
            {"total": 1, "unread": 0},
        )

        # Clear remaining message on alias 1 -> empty mailbox removed from summary.
        pool.alias_messages.remove((1, 10))
        await self.store.adelete_alias(1)
        stats.invalidate(1)
        res = await stats.summary()
        self.assertNotIn("a@example.test", res)
        self.assertEqual(res, {"b@example.test": {"total": 1, "unread": 0}})

        # Address reclassification on alias 2 replaces old address cleanly.
        pool.aliases[2] = "b-renamed@example.test"
        stats.invalidate(2)
        res = await stats.summary()
        self.assertNotIn("b@example.test", res)
        self.assertEqual(res, {"b-renamed@example.test": {"total": 1, "unread": 0}})

        # Alias deleted completely from PG.
        pool.aliases.pop(2)
        pool.alias_messages.clear()
        stats.invalidate(2)
        self.assertEqual(await stats.summary(), {})

    async def test_vault_classification_changes_add_and_remove(self) -> None:
        pool = FakePgPool(
            aliases={1: "a@example.test", 2: "b@example.test"},
            alias_messages={(1, 10), (2, 20), (2, 21)},
        )
        await self.store.amark_read(2, [20])
        stats = MailStats(pool, self.store, reconcile_interval_s=60.0, clock=self._clock)
        self.assertEqual(
            await stats.summary(),
            {
                "a@example.test": {"total": 1, "unread": 1},
                "b@example.test": {"total": 2, "unread": 1},
            },
        )

        # Move alias 2 into Vault + invalidate(2) -> excluded without querying PG.
        pool.executed.clear()
        await self.store.aadd_vault_alias(2, "b@example.test", 1, "vault")
        stats.invalidate(2)
        self.assertEqual(
            await stats.summary(),
            {"a@example.test": {"total": 1, "unread": 1}},
        )
        self.assertEqual(pool.executed, [])

        # Remove alias 2 from Vault + invalidate(2) -> restored with exact counts.
        await self.store.aremove_vault_alias(2)
        stats.invalidate(2)
        self.assertEqual(
            await stats.summary(),
            {
                "a@example.test": {"total": 1, "unread": 1},
                "b@example.test": {"total": 2, "unread": 1},
            },
        )

    async def test_orphan_reads_intersection_bucket_a_and_bucket_b_batched(self) -> None:
        # Alias 1 (Bucket A: 0 < sqlite_reads <= pg_total, with orphan read row 999):
        #   PG={10, 11, 12}, SQLite={10, 999} -> total=3, unread=2 (1 matching read).
        # Alias 2 (Bucket B: sqlite_reads > pg_total, heavy orphans):
        #   PG={200, 201}, SQLite={200, 1, 2, 3, 4, 5, 6} -> total=2, unread=1.
        # Alias 3 (0 reads):
        #   PG={300, 301}, SQLite={} -> total=2, unread=2 (no read-pair query needed).
        pool = FakePgPool(
            aliases={
                1: "a@example.test",
                2: "b@example.test",
                3: "c@example.test",
            },
            alias_messages={(1, 10), (1, 11), (1, 12), (2, 200), (2, 201), (3, 300), (3, 301)},
        )
        await self.store.amark_read(1, [10, 999])
        await self.store.amark_read(2, [200, 1, 2, 3, 4, 5, 6])

        # Tiny batch sizes force multi-page pagination in both Bucket A and Bucket B.
        stats = MailStats(
            pool,
            self.store,
            reconcile_interval_s=60.0,
            read_batch_size=1,
            alias_batch_size=1,
            clock=self._clock,
        )
        res = await stats.summary()
        self.assertEqual(
            res,
            {
                "a@example.test": {"total": 3, "unread": 2},
                "b@example.test": {"total": 2, "unread": 1},
                "c@example.test": {"total": 2, "unread": 2},
            },
        )

        # Verify zero-read fast path: alias 3 alone does not trigger unnest or pair scan.
        pool.executed.clear()
        stats.invalidate(3)
        await stats.summary()
        self.assertEqual(len(pool.executed), 1)
        self.assertIn("where am.alias_id = any(%s)", pool.executed[0][0])

    async def test_periodic_full_reconcile_and_full_invalidation(self) -> None:
        pool = FakePgPool(
            aliases={1: "a@example.test"},
            alias_messages={(1, 10)},
        )
        stats = MailStats(pool, self.store, reconcile_interval_s=30.0, clock=self._clock)
        self.assertEqual(await stats.summary(), {"a@example.test": {"total": 1, "unread": 1}})

        # External PG mutation without invalidate(): cached until reconcile_interval_s.
        pool.alias_messages.add((1, 11))
        self.now += 29.0
        self.assertEqual(await stats.summary(), {"a@example.test": {"total": 1, "unread": 1}})

        # Once interval elapses, periodic full reconcile self-heals.
        self.now += 1.0
        self.assertEqual(await stats.summary(), {"a@example.test": {"total": 2, "unread": 2}})

        # invalidate(None) forces immediate full reconcile on next summary().
        pool.aliases[2] = "b@example.test"
        pool.alias_messages.add((2, 20))
        stats.invalidate(None)
        self.assertEqual(
            await stats.summary(),
            {
                "a@example.test": {"total": 2, "unread": 2},
                "b@example.test": {"total": 1, "unread": 1},
            },
        )

    async def test_single_flight_concurrent_callers_share_one_refresh(self) -> None:
        pool = FakePgPool(
            aliases={1: "a@example.test"},
            alias_messages={(1, 10), (1, 11)},
        )
        pool.query_delay = 0.03
        stats = MailStats(pool, self.store, reconcile_interval_s=60.0, clock=self._clock)

        results = await asyncio.gather(*(stats.summary() for _ in range(10)))
        self.assertEqual(len(pool.executed), 1)
        for r in results:
            self.assertEqual(r, {"a@example.test": {"total": 2, "unread": 2}})

        # Concurrent callers after targeted invalidation also single-flight.
        pool.executed.clear()
        pool.alias_messages.add((1, 12))
        stats.invalidate(1)
        results2 = await asyncio.gather(*(stats.summary() for _ in range(10)))
        self.assertEqual(len(pool.executed), 1)
        for r in results2:
            self.assertEqual(r, {"a@example.test": {"total": 3, "unread": 3}})

    async def test_no_lost_invalidation_during_inflight_full_reconcile(self) -> None:
        pool = FakePgPool(
            aliases={1: "a@example.test", 2: "b@example.test"},
            alias_messages={(1, 10), (2, 20)},
        )
        stats = MailStats(pool, self.store, reconcile_interval_s=60.0, clock=self._clock)
        injected = {"done": False}
        orig_read_counts = self.store.aget_read_counts_by_alias

        async def hooked_read_counts(alias_ids=None):
            res = await orig_read_counts(alias_ids)
            if not injected["done"]:
                injected["done"] = True
                # Mutate PG + SQLite AFTER the initial full PG scan already returned stale total=1.
                pool.alias_messages.add((1, 11))
                await self.store.amark_read(1, [10])
                stats.invalidate(1)
            return res

        self.store.aget_read_counts_by_alias = hooked_read_counts  # type: ignore[method-assign]
        try:
            res = await stats.summary()
        finally:
            self.store.aget_read_counts_by_alias = orig_read_counts  # type: ignore[method-assign]

        self.assertEqual(
            res,
            {
                "a@example.test": {"total": 2, "unread": 1},
                "b@example.test": {"total": 1, "unread": 1},
            },
        )
        # First query was full scan, second query was targeted follow-up for alias 1.
        grouped = [
            (sql, params) for sql, params in pool.executed
            if sql.startswith("select a.id as alias_id")
        ]
        self.assertEqual(len(grouped), 2)
        self.assertNotIn("where am.alias_id = any(%s)", grouped[0][0])
        self.assertEqual(grouped[1][1], ([1],))

    async def test_no_lost_invalidation_during_inflight_incremental_refresh(self) -> None:
        pool = FakePgPool(
            aliases={1: "a@example.test", 2: "b@example.test"},
            alias_messages={(1, 10), (1, 11), (2, 20)},
        )
        stats = MailStats(pool, self.store, reconcile_interval_s=60.0, clock=self._clock)
        await stats.summary()

        # First incremental refresh reads PG while (1, 10) is unread; then BEFORE
        # it finishes SQLite read check, (1, 10) is marked read & invalidate(1) fires,
        # AND (1, 12) arrives in PG after PG grouped total was already returned!
        stage = {"step": 0}
        orig_read_counts = self.store.aget_read_counts_by_alias

        async def hooked_read_counts(alias_ids=None):
            res = await orig_read_counts(alias_ids)
            if stage["step"] == 0:
                stage["step"] = 1
                # Mutate BOTH PG and SQLite after PG grouped query already returned stale total!
                pool.alias_messages.add((1, 12))
                await self.store.amark_read(1, [10])
                stats.invalidate(1)
            return res

        self.store.aget_read_counts_by_alias = hooked_read_counts  # type: ignore[method-assign]
        try:
            pool.executed.clear()
            stats.invalidate(1)
            res = await stats.summary()
        finally:
            self.store.aget_read_counts_by_alias = orig_read_counts  # type: ignore[method-assign]

        # Must reflect post-race state: 3 messages (10, 11, 12), 1 read (10) -> unread=2.
        self.assertEqual(res["a@example.test"], {"total": 3, "unread": 2})
        # And cache is now clean (no extra query on next summary).
        after_count = len(pool.executed)
        self.assertEqual((await stats.summary())["a@example.test"], {"total": 3, "unread": 2})
        self.assertEqual(len(pool.executed), after_count)

    async def test_full_invalidation_during_incremental_refresh_upgrades_to_full(self) -> None:
        pool = FakePgPool(
            aliases={1: "a@example.test", 2: "b@example.test"},
            alias_messages={(1, 10), (2, 20)},
        )
        stats = MailStats(pool, self.store, reconcile_interval_s=60.0, clock=self._clock)
        await stats.summary()

        triggered = {"done": False}
        orig_read_counts = self.store.aget_read_counts_by_alias

        async def hooked_read_counts(alias_ids=None):
            res = await orig_read_counts(alias_ids)
            if not triggered["done"]:
                triggered["done"] = True
                pool.alias_messages.add((2, 21))
                stats.invalidate(None)
            return res

        self.store.aget_read_counts_by_alias = hooked_read_counts  # type: ignore[method-assign]
        try:
            stats.invalidate(1)
            res = await stats.summary()
        finally:
            self.store.aget_read_counts_by_alias = orig_read_counts  # type: ignore[method-assign]

        self.assertEqual(
            res,
            {
                "a@example.test": {"total": 1, "unread": 1},
                "b@example.test": {"total": 2, "unread": 2},
            },
        )

    async def test_db_error_preserves_dirty_state_for_retry(self) -> None:
        pool = FakePgPool(
            aliases={1: "a@example.test"},
            alias_messages={(1, 10)},
        )
        stats = MailStats(pool, self.store, reconcile_interval_s=60.0, clock=self._clock)
        self.assertEqual(await stats.summary(), {"a@example.test": {"total": 1, "unread": 1}})

        pool.alias_messages.add((1, 11))
        stats.invalidate(1)
        pool.fail_next = True
        with self.assertRaises(RuntimeError):
            await stats.summary()

        # Next call retries the preserved dirty alias and returns accurate counts.
        self.assertEqual(await stats.summary(), {"a@example.test": {"total": 2, "unread": 2}})

    async def test_fallback_with_minimal_reads_mock(self) -> None:
        pool = FakePgPool(
            aliases={1: "a@example.test", 2: "vault@example.test"},
            alias_messages={(1, 10), (1, 11), (2, 20)},
        )
        reads = MinimalReadsMock(read_pairs={(1, 10), (1, 999)}, vault_ids={2})
        stats = MailStats(pool, reads, reconcile_interval_s=60.0, read_batch_size=1, clock=self._clock)
        self.assertEqual(
            await stats.summary(),
            {"a@example.test": {"total": 2, "unread": 1}},
        )


if __name__ == "__main__":
    unittest.main()

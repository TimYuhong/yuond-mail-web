import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app.db import ReadStateStore  # noqa: E402


class InboxFlagsTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.store = ReadStateStore(":memory:")
        self.addCleanup(self.store.close)

    async def test_empty_input_issues_no_query(self):
        queries = []
        self.store._require_conn().set_trace_callback(queries.append)
        self.assertEqual(await self.store.ainbox_flags([]), (set(), {}))
        self.assertEqual(queries, [])

    async def test_shared_message_has_separate_read_state_per_alias(self):
        self.store.mark_read(1, [11, 12])
        self.store.mark_read(2, [12])
        self.store.add_vault_alias(2, "  Team@Mail.Example ", 7, "private")
        self.store.add_vault_alias(3, "not-requested@example.org", 8)
        pairs = [(1, 11), (2, 11), (1, 11), (1, 13)]
        self.assertEqual(
            await self.store.ainbox_flags(iter(pairs)),
            ({(1, 11)}, {2: (7, "team@mail.example")}),
        )
        await self.store.aunmark_read(1, 11)
        self.store.add_vault_alias(2, "new@example.org", 9)
        self.assertEqual(
            await self.store.ainbox_flags(pairs),
            (set(), {2: (9, "new@example.org")}),
        )
        self.store.remove_vault_alias(2)
        self.assertEqual(await self.store.ainbox_flags(pairs), (set(), {}))

    async def test_large_candidate_set_uses_bounded_batches(self):
        pairs = [(i, i + 5000) for i in range(1, 1002)]
        self.store.seed_old_reads(pairs[::2])
        self.store.add_vault_alias(1001, "end@example.org", 5)
        queries = []
        self.store._require_conn().set_trace_callback(queries.append)
        read, vault = await self.store.ainbox_flags(pairs)
        self.assertEqual(read, set(pairs[::2]))
        self.assertEqual(vault, {1001: (5, "end@example.org")})
        self.assertEqual(len(queries), 3)

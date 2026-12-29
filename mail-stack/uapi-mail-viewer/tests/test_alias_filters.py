"""Admin filter contract. Exercise the real FastAPI handler with local fixtures."""
from unittest import mock

import test_vault as vault
from app import main
from app.mail_stats import MailStats
from test_mail_stats import FakePgPool as StatsPool


class FilterTests(vault.VaultRoutesTestBase):
    def setUp(self):
        super().setUp()
        self.rows = vault._alias_items(605)
        for item in self.rows:
            item["account_id"] = 2 if item["id"] % 2 == 0 else 1
        self.client_up = vault.FakeUpstreamClient(vault._aliases_upstream_handler(self.rows))
        self.pool = self.make_pool()
        self.set_state(self.pool, self.client_up)
        self.path = f"{main.ADMIN_PREFIX}/api/v1/aliases"
        self.store.add_vault_alias(3, self.rows[2]["address"], 1, "")
        self.counts = {1: 2, 3: 1, 62: 1, 603: 1}
        self.stats = mock.Mock(unread_by_alias=mock.AsyncMock(return_value=self.counts))
        self.enterContext(mock.patch.object(main, "_mail_stats", self.stats))
        original = vault.FakePoolCursor.execute

        async def execute(cursor, sql, params=None):
            if "imap_username from accounts" in vault._norm(sql):
                cursor._rows = list(cursor.pool.accounts.values())
                return
            await original(cursor, sql, params)

        self.enterContext(mock.patch.object(vault.FakePoolCursor, "execute", execute))

    def page(self, mode, **params):
        response = self.client.get(self.path, params={"filter": mode, **params})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["cache-control"], "no-store")
        return response.json()["data"]

    def test_across_upstream_pages_and_unread_counts(self):
        for mode, ids in [
            ("all", [1, 2, 4, 5]), ("custom", [1, 5, 7, 9]),
            ("icloud", [2, 4, 6, 8]), ("unread", [1, 62, 603]),
        ]:
            data = self.page(mode, limit=4)
            self.assertEqual([x["id"] for x in data["items"]], ids)
            self.assertEqual(data["counts"], dict(all=604, unread=3, custom=302, icloud=302))
            self.assertEqual(data["pagination"]["total"], data["counts"][mode])
            self.assertEqual(data["pagination"]["has_more"], mode != "unread")
            self.assertEqual([x["unread"] for x in data["items"]], [self.counts.get(i, 0) for i in ids])
        self.assertEqual(self.page("unread", offset=2, limit=2)["items"][0]["id"], 603)
        self.assertFalse(self.page("icloud", offset=302)["items"])
        self.assertTrue(all("filter" not in dict(c["params"]) for c in self.client_up.calls))

    def test_search_and_account_scope(self):
        data = self.page("custom", account_id=2, query="label 62")
        self.assertEqual(data["items"], [])
        self.assertEqual(data["counts"], dict(all=1, unread=1, custom=0, icloud=1))
        self.assertEqual(self.page("unread", query="no-such-entry")["pagination"]["total"], 0)
        self.assertEqual(self.page("icloud", account_id=2, offset=300)["pagination"]["total"], 302)

    def test_legacy_account_and_empty_unread(self):
        self.pool.accounts[2]["imap_username"] = "inbox@example.test"
        self.counts.clear()
        data = self.page("unread")
        self.assertEqual(data["counts"], dict(all=604, unread=0, custom=604, icloud=0))
        self.assertEqual(data["items"], [])

    def test_reject_invalid_or_partial_pages(self):
        for query in ["filter=other", "filter=", "filter=all&filter=custom", "filter=all&limit=0",
                      "filter=unread&offset=-1", "filter=icloud&account_id=0"]:
            self.assertEqual(self.client.get(self.path + "?" + query).status_code, 400)
        self.assertFalse(self.client_up.calls)
        self.rows[-1] = self.rows[0]
        self.assertEqual(self.client.get(self.path + "?filter=all").status_code, 502)

    def test_reject_vault_change_mid_query(self):
        with mock.patch.object(self.store, "aget_vault_alias_ids", side_effect=[{3}, {3, 62}]):
            self.assertEqual(self.client.get(self.path + "?filter=unread").status_code, 503)

    def test_no_event_cache(self):
        with mock.patch.object(main, "_mail_stats", None):
            data = self.page("unread")
            self.assertEqual([(i["id"], i["unread"]) for i in data["items"]], [(1, 1)])

    def test_cache_reused_and_read_refresh(self):
        pool = StatsPool(aliases={r["id"]: r["address"] for r in self.rows},
                         alias_messages={(1, 10), (1, 11), (3, 17), (603, 35)})
        stats = MailStats(pool, self.store)
        with mock.patch.object(main, "_mail_stats", stats):
            self.assertEqual(self.page("unread")["counts"]["unread"], 2)
            n = len(pool.executed)
            self.assertEqual(self.page("custom")["counts"]["unread"], 2)
            self.assertEqual(len(pool.executed), n)
            self.store.mark_read(1, [11])
            stats.invalidate(1)
            self.assertEqual(self.page("unread")["counts"]["unread"], 1)

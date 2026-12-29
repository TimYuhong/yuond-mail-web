import os
import sys
import unittest
from pathlib import Path
from unittest import mock

from fastapi import FastAPI
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app import perf  # noqa: E402


class DeliveryPerfTests(unittest.TestCase):
    API_PREFIX = "/test-admin"
    PERF_PATH = f"{API_PREFIX}/performance"

    def setUp(self):
        self.now = 10000.0
        self.store = perf.PerfStore(clock=lambda: self.now)
        for patch in (
            mock.patch.dict(os.environ, MAIL_DELIVERY_TIMING="1"),
            mock.patch.object(perf, "_DEFAULT_STORE", self.store),
            mock.patch.object(perf, "collect_resources", side_effect=lambda app: {"uptime_s": 1}),
        ):
            patch.start()
            self.addCleanup(patch.stop)
        app = FastAPI()
        self.app = app
        self.unix_offset = 1_700_000_002.125
        perf.install_metrics(
            app, self.API_PREFIX, lambda: None, lambda: None,
            clock=lambda: self.unix_offset + self.now,
        )
        self.client = TestClient(app, follow_redirects=False)
        self.addCleanup(self.client.close)

    def snapshot(self, window=300):
        response = self.client.get(self.PERF_PATH, params={"window": window})
        self.assertEqual(response.status_code, 200)
        return response.json()

    def test_trend_gaps_zero_and_single_measurement(self):
        name = "server.event_wait_ms"
        self.assertNotIn("trend", self.snapshot())
        perf.record_delivery(name, 0)
        self.now += 10.25
        for value in (90, 10, 20, 30):
            perf.record_delivery(name, value)
        result = self.snapshot()
        trend = result["trend"]
        self.assertEqual(trend["step_s"], 5)
        self.assertEqual(trend["end_ms"], 1_700_010_017_125)
        self.assertEqual(trend["series"][name], [None] * 57 + [
            {"count": 1, "p50": 0, "p95": 0},
            None,
            {"count": 4, "p50": 20, "p95": 90},
        ])
        self.assertEqual(result["metrics"][name]["count"], 5)

    def test_trend_windows_right_boundary_and_old_slots(self):
        name = "server.event_dispatch_ms"
        for window, step, size in ((300, 5, 60), (3600, 60, 60), (86400, 1800, 48)):
            with self.subTest(window=window):
                perf.reset_metrics()
                boundary = 172800
                self.now = boundary - (size + 2) * step
                perf.record_delivery(name, 77)
                self.now = boundary - window + 0.25
                perf.record_delivery(name, 88)
                self.now = boundary
                # Still inside the rolling window, outside the plotted buckets.
                result = self.snapshot(window)
                self.assertEqual(result["metrics"][name]["count"], 1)
                self.assertNotIn("trend", result)
                self.now = boundary - 0.125
                perf.record_delivery(name, 12)
                before = self.snapshot(window)["trend"]
                edge_ms = int((self.unix_offset + boundary) * 1000)
                self.assertEqual(before["end_ms"], edge_ms)
                self.assertEqual(before["series"][name][0]["p50"], 88)
                self.assertEqual(before["series"][name][-1]["p50"], 12)
                self.now = boundary
                trend = self.snapshot(window)["trend"]
                self.assertEqual(trend["step_s"], step)
                self.assertEqual(trend["end_ms"], edge_ms + step * 1000)
                self.assertEqual(trend["series"][name], [None] * (size - 2) + [
                    {"count": 1, "p50": 12, "p95": 12}, None,
                ])

    def test_trend_allowlist_and_disabled_collection(self):
        perf.record_delivery("server.mail_to_dispatch_ms", 300)
        perf.record("server.otp_ms", 1)
        self.assertNotIn("trend", self.snapshot())
        perf.record_delivery("server.archive_lag_ms", 120, "icloud")
        perf.record_delivery("server.event_wait_ms", 10)
        perf.record_delivery("server.event_dispatch_ms", 20)
        names = ("island_fetch_ms", "island_render_ms", "island_ready_ms", "mail_to_island_ms")
        batch = {"samples": [{"name": name, "ms": 25} for name in names]}
        self.assertEqual(self.client.post(self.PERF_PATH, json=batch).status_code, 200)
        result = self.snapshot()
        self.assertEqual(set(result["trend"]["series"]), {
            "server.archive_lag_ms", "server.event_wait_ms", "server.event_dispatch_ms",
            "client.island_ready_ms", "client.mail_to_island_ms",
        })
        os.environ["MAIL_DELIVERY_TIMING"] = "0"
        disabled = self.snapshot()
        self.assertNotIn("trend", disabled)
        self.assertEqual(disabled["metrics"], result["metrics"])
        self.assertFalse(disabled["delivery"]["enabled"])

    def test_monitoring_routes_do_not_record_themselves(self):
        self.assertEqual(self.snapshot()["metrics"], {})
        response = self.client.get(f"{self.PERF_PATH}/clock")
        self.assertEqual(response.status_code, 200)
        self.assertIn("server_ms", response.json())
        self.assertEqual(self.snapshot()["metrics"], {})
        self.assertEqual(self.store.snapshot(300), {})

    def pending_cursor(self, row):
        pool = mock.MagicMock()
        connection = mock.MagicMock()
        pool.connection.return_value.__aenter__.return_value = connection
        cursor = mock.MagicMock()
        connection.cursor.return_value.__aenter__.return_value = cursor
        cursor.execute = mock.AsyncMock()
        cursor.fetchone = mock.AsyncMock(return_value=row)
        self.app.state.pg_pool = pool
        self.app.state.live_mail_active = True
        return cursor

    def test_pending_count_and_oldest_valid_insert_share_one_query(self):
        cursor = self.pending_cursor({"c": 9, "oldest_pending_insert_ms": 5811920.25})
        result = self.snapshot()
        self.assertIs(result["delivery"]["enabled"], True)
        self.assertEqual(result["resources"]["pending_events"], 9)
        self.assertEqual(result["resources"]["oldest_pending_insert_ms"], 5811920.25)
        cursor.execute.assert_awaited_once()
        cursor.fetchone.assert_awaited_once()
        sql = " ".join(cursor.execute.await_args.args[0].lower().split())
        self.assertIn("count(*)", sql)
        self.assertIn("left join archived_messages", sql)
        self.assertIn("e.kind = 'insert'", sql)
        self.assertIn("m.id = e.message_id", sql)
        self.assertIn("min(m.created_at)", sql)
        self.assertIn("m.created_at > 0", sql)
        self.assertIn("m.created_at <= extract(epoch from statement_timestamp())", sql)
        self.assertTrue(sql.endswith("where processed = false"))
        cursor.fetchone.return_value = (2, 0)
        resources = self.snapshot()["resources"]
        self.assertEqual(resources["pending_events"], 2)
        self.assertEqual(resources["oldest_pending_insert_ms"], 0)

    def test_pending_missing_or_invalid_age_is_omitted(self):
        cursor = self.pending_cursor(None)
        for row in ({"c": 3}, {"c": 3, "oldest_pending_insert_ms": None},
                    (0, 0), (3, None), (3, -1), (3, False), (3, float("nan")),
                    (3, float("inf")), (3, "0")):
            with self.subTest(row=row):
                cursor.fetchone.return_value = row
                resources = self.snapshot()["resources"]
                self.assertEqual(resources["pending_events"], row["c"] if isinstance(row, dict) else row[0])
                self.assertNotIn("oldest_pending_insert_ms", resources)

    def test_disabled_timing_keeps_pending_count_without_archive_join(self):
        os.environ["MAIL_DELIVERY_TIMING"] = "0"
        cursor = self.pending_cursor({"c": 5, "oldest_pending_insert_ms": 200})
        result = self.snapshot()
        self.assertIs(result["delivery"]["enabled"], False)
        self.assertEqual(result["resources"]["pending_events"], 5)
        self.assertNotIn("oldest_pending_insert_ms", result["resources"])
        cursor.execute.assert_awaited_once_with(perf._PENDING_EVENTS_SQL)
        self.assertNotIn("archived_messages", perf._PENDING_EVENTS_SQL)

    def test_pending_query_failure_preserves_metrics_without_retry(self):
        cursor = self.pending_cursor(None)
        cursor.execute.side_effect = RuntimeError("unavailable")
        perf.record("server.otp_ms", 12)
        result = self.snapshot()
        cursor.execute.assert_awaited_once()
        cursor.fetchone.assert_not_awaited()
        self.assertEqual(result["resources"], {"uptime_s": 1})
        self.assertEqual(result["metrics"]["server.otp_ms"]["count"], 1)
        self.assertIs(result["delivery"]["enabled"], True)

    def test_mail_to_dispatch_single_anonymous_stage_and_switch(self):
        name = "server.mail_to_dispatch_ms"
        limit = 30 * 86_400_000
        for value in (-1, True, float("nan"), float("inf"), limit + 1, limit + 0.5):
            perf.record_delivery(name, value, "icloud")
        perf.record_delivery(name, limit, "untrusted")
        result = self.snapshot()
        self.assertEqual(set(result["metrics"]), {name})
        self.assertEqual(result["metrics"][name]["count"], 1)
        self.assertEqual(result["metrics"][name]["p99"], limit)
        self.assertEqual(result["delivery"]["sampled"], 1)
        self.assertEqual(result["delivery"]["samples"], [])
        row, = result["delivery"]["slow"]
        self.assertEqual(set(row), {"at_ms", "stage", "channel", "ms"})
        self.assertEqual((row["stage"], row["channel"], row["ms"]), (name, "unknown", limit))
        os.environ["MAIL_DELIVERY_TIMING"] = "0"
        perf.record_delivery(name, 5811920, "icloud")
        disabled = self.snapshot()
        self.assertIs(disabled["delivery"]["enabled"], False)
        self.assertEqual(disabled["metrics"], result["metrics"])
        self.assertEqual(disabled["delivery"]["slow"], [row])
        self.assertEqual(disabled["delivery"]["sampled"], 1)

    def test_archive_channels_and_anonymous_rows(self):
        for channel in ("custom", "icloud", "relay", "untrusted"):
            perf.record_delivery("server.archive_lag_ms", 1500, channel)
        result = self.snapshot()
        self.assertEqual(result["resources"], {"uptime_s": 1})
        metrics = result["metrics"]
        self.assertEqual(metrics["server.archive_lag_ms"]["count"], 4)
        for channel in ("custom", "icloud", "relay", "unknown"):
            self.assertEqual(metrics[f"server.archive_{channel}_ms"]["count"], 1)
        delivery = result["delivery"]
        self.assertEqual(delivery["sampled"], 4)
        self.assertEqual(len(delivery["slow"]), 4)
        row = delivery["slow"][0]
        self.assertEqual(set(row), {"stage", "ms", "channel", "at_ms"})
        self.assertEqual(row["stage"], "server.archive_lag_ms")
        self.assertEqual(row["channel"], "unknown")
        self.assertNotIn("untrusted", str(result))

    def test_long_archive_lag_preserved_in_both_series_and_one_slow_row(self):
        perf.record_delivery("server.archive_lag_ms", 5_811_920, "icloud")
        result = self.snapshot()
        for name in ("server.archive_lag_ms", "server.archive_icloud_ms"):
            self.assertEqual(result["metrics"][name], {
                "count": 1, "p50": 5_811_920, "p95": 5_811_920, "p99": 5_811_920,
            })
        delivery = result["delivery"]
        self.assertEqual(delivery["sampled"], 1)
        self.assertEqual(delivery["samples"], [])
        self.assertEqual(len(delivery["slow"]), 1)
        row = delivery["slow"][0]
        self.assertEqual(row["stage"], "server.archive_lag_ms")
        self.assertEqual(row["channel"], "icloud")
        self.assertEqual(row["ms"], 5_811_920)

    def test_only_backlog_metrics_allow_thirty_days(self):
        limit = 30 * 86_400_000
        for name in (
            "server.archive_lag_ms", "server.archive_custom_ms", "server.archive_icloud_ms",
            "server.archive_relay_ms", "server.archive_unknown_ms", "server.event_wait_ms",
        ):
            with self.subTest(name=name):
                self.assertTrue(self.store.record(name, 7 * 86_400_000))
                self.assertTrue(self.store.record(name, float(limit)))
                self.assertFalse(self.store.record(name, limit + 1))
                self.assertFalse(self.store.record(name, limit + 0.5))
        for name in (
            "server.otp_ms", "server.sync_request_ms", "server.idle_wait_ms",
            "server.event_dispatch_ms", "server.archive_other_ms", "client.mail_to_island_ms",
        ):
            with self.subTest(name=name):
                self.assertTrue(self.store.record(name, 3_600_000))
                self.assertFalse(self.store.record(name, 3_600_001))
        for name in ("list_ms", "island_fetch_ms", "island_render_ms", "island_ready_ms", "mail_to_island_ms"):
            for ms, status in ((600_000, 200), (600_001, 422)):
                response = self.client.post(self.PERF_PATH, json={"name": name, "ms": ms})
                self.assertEqual(response.status_code, status)
        perf.record_delivery("server.event_wait_ms", limit)
        perf.record_delivery("server.archive_lag_ms", limit + 1, "custom")
        self.assertEqual([r["ms"] for r in self.snapshot()["delivery"]["slow"]], [limit])

    def test_sampling_is_independent_of_percentiles(self):
        stage = "server.event_dispatch_ms"
        with mock.patch.object(perf.random, "random", side_effect=[0.049, 0.05, 0.99]):
            for ms in (10, 20, 30, 1000):
                perf.record_delivery(stage, ms)
        result = self.snapshot()
        self.assertEqual(result["metrics"][stage], {
            "count": 4, "p50": 20, "p95": 1000, "p99": 1000,
        })
        self.assertEqual(result["delivery"]["sampled"], 2)
        self.assertEqual(len(result["delivery"]["slow"]), 1)
        samples = result["delivery"]["samples"]
        self.assertEqual(len(samples), 1)
        self.assertEqual(set(samples[0]), {"at_ms", "stage", "ms", "channel"})
        self.assertEqual(samples[0]["stage"], stage)
        self.assertEqual(samples[0]["ms"], 10)
        self.assertEqual(samples[0]["channel"], "unknown")
        self.now += 301
        self.assertEqual(self.snapshot()["delivery"]["samples"], [])
        self.assertEqual(self.snapshot(3600)["delivery"]["samples"], samples)

    def test_shared_diagnostic_capacity_prefers_slow_rows(self):
        with mock.patch.object(perf.random, "random", return_value=0):
            for ms in range(205):
                perf.record_delivery("server.idle_wait_ms", ms, "untrusted")
            perf.record_delivery("server.event_wait_ms", 2000)
            perf.record_delivery("server.idle_wait_ms", 205)
        delivery = self.snapshot()["delivery"]
        self.assertEqual(len(delivery["slow"]), 1)
        self.assertEqual(len(delivery["samples"]), 199)
        self.assertEqual(delivery["samples"][0]["ms"], 205)
        self.assertEqual(delivery["samples"][-1]["ms"], 7)
        self.assertNotIn("untrusted", str(delivery))

    def test_slow_priority_window_and_process_counts(self):
        perf.count_delivery(processed=2, failed=1)
        perf.count_delivery(processed=1, retried=1)
        for i in range(201):
            perf.record_delivery("server.event_wait_ms", 1000 + i)
        with mock.patch.object(perf.random, "random", return_value=0):
            perf.record_delivery("server.idle_wait_ms", 1)
        self.now += 301
        self.assertEqual(self.snapshot()["delivery"], {
            "enabled": True, "processed": 3, "failed": 1, "retried": 1,
            "sampled": 202, "slow": [], "samples": [],
        })
        delivery = self.snapshot(3600)["delivery"]
        self.assertEqual(delivery["samples"], [])
        slow = delivery["slow"]
        self.assertEqual(len(slow), 200)
        self.assertEqual((slow[0]["ms"], slow[-1]["ms"]), (1200, 1001))
        perf.reset_metrics()
        self.assertEqual(self.snapshot()["delivery"]["sampled"], 0)
        self.assertEqual(self.snapshot()["metrics"], {})

    def test_client_allowlist_and_disable_switch(self):
        names = ("island_fetch_ms", "island_render_ms", "island_ready_ms", "mail_to_island_ms")
        batch = {"samples": [{"name": name, "ms": 12} for name in names]}
        self.assertEqual(self.client.post(self.PERF_PATH, json=batch).status_code, 200)
        self.assertEqual(set(self.snapshot()["metrics"]), {f"client.{name}" for name in names})
        bad = {"name": "server.event_wait_ms", "ms": 1}
        self.assertEqual(self.client.post(self.PERF_PATH, json=bad).status_code, 422)
        perf.reset_metrics()
        os.environ["MAIL_DELIVERY_TIMING"] = "0"
        self.assertIs(perf.delivery_enabled(), False)
        perf.record_delivery("server.sync_request_ms", 2000)
        perf.count_delivery(processed=1, failed=1, retried=1)
        perf.record("server.otp_ms", 3)
        batch["samples"].append({"name": "list_ms", "ms": 4})
        self.assertEqual(self.client.post(self.PERF_PATH, json=batch).status_code, 200)
        self.assertEqual(self.client.post(self.PERF_PATH, json=batch["samples"][0]).status_code, 200)
        result = self.snapshot()
        self.assertEqual(set(result["metrics"]), {"server.otp_ms", "client.list_ms"})
        self.assertEqual(result["delivery"], {
            "enabled": False, "processed": 0, "failed": 0, "retried": 0,
            "sampled": 0, "slow": [], "samples": [],
        })

    def test_invalid_data_and_instrumentation_failures(self):
        stage = "server.event_wait_ms"
        for ms in (True, -1, float("nan"), float("inf"), 10**500, "5", None):
            perf.record_delivery(stage, ms)
        perf.record_delivery("server.untrusted_ms", 2500)
        perf.count_delivery(processed=True, failed=-1, retried=float("inf"))
        with mock.patch.object(self.store, "record", side_effect=RuntimeError):
            perf.record_delivery(stage, 5000)
        with mock.patch.object(self.store, "_count_delivery", side_effect=RuntimeError):
            perf.count_delivery(processed=1)
        result = self.snapshot()
        self.assertEqual(result["metrics"], {})
        self.assertEqual(result["delivery"], {
            "enabled": True, "processed": 0, "failed": 0, "retried": 0,
            "sampled": 0, "slow": [], "samples": [],
        })

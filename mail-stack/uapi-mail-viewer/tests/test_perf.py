import asyncio
import math
import sys
import threading
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from fastapi import FastAPI, HTTPException, Request  # noqa: E402
from fastapi.responses import JSONResponse, StreamingResponse  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from app import perf  # noqa: E402
from app.idle_watcher import EventHub  # noqa: E402
from app.live_mail import LiveMailHub  # noqa: E402

TEST_API_PREFIX = "/test-admin/api/v1/mail-box"


class _FakeIdleWatcher:
    def status_dict(self):
        return {
            "connected": True,
            "connected_mailboxes": 2,
            "total_mailboxes": 3,
            "mailboxes": {
                "inbox@example.test": {
                    "host": "mail.example.test",
                    "port": 993,
                    "connected": True,
                    "account_ids": [1],
                    "last_error": "secret-mailbox-error",
                }
            },
            "push_count": 14,
            "sync_failures": 1,
            "retrying_accounts": 0,
            "last_sync_ms": 23.456,
            "sse_clients": 5,
            "dropped_events": 2,
            "last_error": "sensitive-error-detail-example.test",
            "coalesced_events": 7,
            "sync_batches": 4,
            "sync_calls": 9,
        }


class _FakePgCursor:
    def __init__(self, pool):
        self.pool = pool

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    async def execute(self, sql, params=None):
        self.pool.queries.append(sql)
        if self.pool.delay_s > 0:
            await asyncio.sleep(self.pool.delay_s)
        if self.pool.fail_exc is not None:
            raise self.pool.fail_exc

    async def fetchone(self):
        return self.pool.pending_row


class _FakePgConn:
    def __init__(self, pool):
        self.pool = pool

    async def __aenter__(self):
        self.pool.conn_calls += 1
        return self

    async def __aexit__(self, *exc):
        return False

    def cursor(self):
        return _FakePgCursor(self.pool)


class _FakePgPool:
    def __init__(self, pending_row=None, fail_exc=None, delay_s: float = 0.0):
        self.pending_row = pending_row if pending_row is not None else {"c": 0}
        self.fail_exc = fail_exc
        self.delay_s = delay_s
        self.conn_calls = 0
        self.queries = []

    def connection(self):
        return _FakePgConn(self)

    def get_stats(self):
        return {
            "pool_size": 4,
            "pool_available": 3,
            "requests_waiting": 0,
            "dsn": "postgres://secret@example.test/db",
        }


def _make_auth_deps():
    async def require_admin(request: Request) -> None:
        if request.headers.get("x-test-admin") != "1":
            raise HTTPException(status_code=401, detail="unauthorized")

    async def require_admin_write(request: Request) -> None:
        if request.headers.get("x-test-admin") != "1":
            raise HTTPException(status_code=401, detail="unauthorized")
        if request.headers.get("x-test-csrf") != "ok":
            raise HTTPException(status_code=403, detail="forbidden")

    return require_admin, require_admin_write


def _build_test_app(
    store: perf.PerfStore | None = None,
    clock=None,
) -> FastAPI:
    app = FastAPI()
    require_admin, require_admin_write = _make_auth_deps()
    perf.install_metrics(
        app,
        TEST_API_PREFIX,
        require_admin,
        require_admin_write,
        store=store,
        clock=clock,
    )

    @app.get(f"{TEST_API_PREFIX}/messages")
    async def admin_messages(address: str = ""):
        return JSONResponse({"ok": True})

    @app.get(f"{TEST_API_PREFIX}/messages/{{msg_id}}")
    async def admin_message_detail(msg_id: int, address: str = ""):
        return JSONResponse({"id": msg_id})

    @app.get(f"{TEST_API_PREFIX}/messages/{{msg_id}}/html")
    async def admin_message_html(msg_id: int, address: str = ""):
        return JSONResponse({"id": msg_id})

    @app.post(f"{TEST_API_PREFIX}/messages/{{msg_id}}/read")
    async def admin_message_read(msg_id: int, address: str = ""):
        return JSONResponse({"ok": True})

    @app.get(f"{TEST_API_PREFIX}/events")
    async def admin_events():
        async def gen():
            yield 'event: ready\ndata: {"ok":true}\n\n'
            yield 'event: new_mail\ndata: {"type":"new_mail"}\n\n'

        return StreamingResponse(gen(), media_type="text/event-stream")

    @app.get("/custom-stream")
    async def custom_stream():
        async def gen():
            yield 'event: ready\ndata: {"ok":true}\n\n'

        return StreamingResponse(gen(), media_type="text/event-stream")

    @app.get("/html/{code}/messages")
    async def short_messages(code: str):
        return JSONResponse({"messages": []})

    @app.get("/html/{code}/messages/{msg_id}")
    async def short_detail(code: str, msg_id: int):
        return JSONResponse({"id": msg_id})

    @app.get("/json/{code}")
    async def short_otp(code: str):
        return JSONResponse({"code": None})

    return app


class PerfStoreTests(unittest.TestCase):
    def test_empty_snapshot_does_not_fabricate_metrics(self):
        clock = [1000.0]
        store = perf.PerfStore(clock=lambda: clock[0])
        for window in (300, 3600, 86400):
            self.assertEqual(store.snapshot(window), {})

    def test_percentiles_and_window_expiration(self):
        clock = [1000.0]
        # Use bucket capacity >= 100 so all 100 samples are retained deterministically.
        store = perf.PerfStore(max_samples_per_bucket=200, clock=lambda: clock[0])
        for i in range(1, 101):
            self.assertTrue(store.record("server.messages_list", float(i)))

        snap = store.snapshot(300)
        self.assertIn("server.messages_list", snap)
        st = snap["server.messages_list"]
        self.assertEqual(st["count"], 100)
        self.assertEqual(st["p50"], 50.0)
        self.assertEqual(st["p95"], 95.0)
        self.assertEqual(st["p99"], 99.0)

        # Expire 300s window, keep 3600s and 86400s.
        clock[0] = 1301.0
        self.assertEqual(store.snapshot(300), {})
        self.assertEqual(store.snapshot(3600)["server.messages_list"]["count"], 100)
        self.assertEqual(store.snapshot(86400)["server.messages_list"]["count"], 100)

        # Expire 3600s window, keep 86400s.
        clock[0] = 4601.0
        self.assertEqual(store.snapshot(3600), {})
        self.assertEqual(store.snapshot(86400)["server.messages_list"]["count"], 100)

        # Expire 86400s window.
        clock[0] = 87401.0
        self.assertEqual(store.snapshot(86400), {})

    def test_bounded_samples_and_bounded_series_cardinality(self):
        clock = [2000.0]
        store = perf.PerfStore(
            max_series=3,
            max_samples_per_bucket=16,
            clock=lambda: clock[0],
        )
        for i in range(500):
            self.assertTrue(store.record("server.unread", float(i % 50)))

        snap = store.snapshot(300)
        self.assertEqual(snap["server.unread"]["count"], 500)
        series = store._series["server.unread"]
        for ring in series.rings.values():
            for bucket in ring.buckets:
                self.assertLessEqual(len(bucket.samples), 16)

        self.assertTrue(store.record("client.list_ms", 10.0))
        self.assertTrue(store.record("client.detail_ms", 20.0))
        # Fourth distinct series exceeds max_series=3 while active.
        self.assertFalse(store.record("client.cached_ms", 3.0))
        self.assertEqual(len(store._series), 3)

        # After 24h expiration, stale series are pruned so new ones can be recorded.
        clock[0] = 90000.0
        self.assertTrue(store.record("client.cached_ms", 3.0))
        self.assertIn("client.cached_ms", store.snapshot(300))

    def test_record_rejects_invalid_names_and_non_finite_values(self):
        store = perf.PerfStore()
        bad_names = [
            "",
            "user@example.test",
            "/html/secret123/messages",
            "Uppercase",
            "with space",
            "a" * 65,
            None,
        ]
        for name in bad_names:
            self.assertFalse(store.record(name, 10.0))  # type: ignore[arg-type]

        bad_values = [
            float("nan"),
            float("inf"),
            float("-inf"),
            -0.01,
            True,
            False,
            "12.5",
            None,
            perf.MAX_RECORD_MS + 1.0,
            10**400,
            -(10**400),
        ]
        for val in bad_values:
            self.assertFalse(store.record("server.healthz", val))  # type: ignore[arg-type]

        self.assertEqual(store.snapshot(300), {})

    def test_concurrent_record_is_thread_safe(self):
        store = perf.PerfStore()
        errors = []

        def worker(offset: int) -> None:
            try:
                for i in range(50):
                    store.record("server.messages_list", float(offset + i))
            except Exception as exc:
                errors.append(exc)

        threads = [threading.Thread(target=worker, args=(t * 10,)) for t in range(8)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=10)

        self.assertEqual(errors, [])
        self.assertEqual(store.snapshot(300)["server.messages_list"]["count"], 400)


class PerfEndpointsAndMiddlewareTests(unittest.TestCase):
    def setUp(self):
        self.clock = [5000.0]
        self.store = perf.PerfStore(clock=lambda: self.clock[0])
        self.app = _build_test_app(store=self.store)
        self.client = TestClient(self.app)
        self.admin_headers = {"x-test-admin": "1"}
        self.write_headers = {"x-test-admin": "1", "x-test-csrf": "ok"}

    def test_auth_is_enforced_on_get_and_post(self):
        r_get = self.client.get(f"{TEST_API_PREFIX}/performance")
        self.assertEqual(r_get.status_code, 401)

        r_post_no_auth = self.client.post(
            f"{TEST_API_PREFIX}/performance",
            json={"name": "list_ms", "ms": 12.0},
        )
        self.assertEqual(r_post_no_auth.status_code, 401)

        r_post_no_csrf = self.client.post(
            f"{TEST_API_PREFIX}/performance",
            headers=self.admin_headers,
            json={"name": "list_ms", "ms": 12.0},
        )
        self.assertEqual(r_post_no_csrf.status_code, 403)

    def test_get_windows_and_no_self_pollution(self):
        for w in (300, 3600, 86400):
            resp = self.client.get(
                f"{TEST_API_PREFIX}/performance",
                params={"window": w},
                headers=self.admin_headers,
            )
            self.assertEqual(resp.status_code, 200)
            self.assertEqual(resp.headers.get("cache-control"), "no-store")
            body = resp.json()
            self.assertEqual(body["window"], w)
            self.assertEqual(body["metrics"], {})
            self.assertIsInstance(body["resources"], dict)

        for bad_w in (0, -1, 60, 600, 99999):
            resp = self.client.get(
                f"{TEST_API_PREFIX}/performance",
                params={"window": bad_w},
                headers=self.admin_headers,
            )
            self.assertEqual(resp.status_code, 400)

    def test_clock_endpoint_auth_no_store_and_not_self_timed(self):
        app = _build_test_app(
            store=perf.PerfStore(clock=lambda: self.clock[0]),
            clock=lambda: 1700000000.123,
        )
        client = TestClient(app)
        self.assertEqual(
            client.get(f"{TEST_API_PREFIX}/performance/clock").status_code, 401
        )
        resp = client.get(
            f"{TEST_API_PREFIX}/performance/clock",
            headers=self.admin_headers,
        )
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.headers.get("cache-control"), "no-store")
        self.assertEqual(
            resp.json(), {"server_ms": int(1700000000.123 * 1000.0)}
        )
        perf_resp = client.get(
            f"{TEST_API_PREFIX}/performance",
            headers=self.admin_headers,
        )
        self.assertEqual(perf_resp.json()["metrics"], {})

    def test_post_batch_samples_whitelist_limits_and_no_sensitive_data(self):
        batch = {
            "samples": [
                {"name": "list_ms", "ms": 10.0},
                {"name": "detail_ms", "ms": 11.0},
                {"name": "cached_ms", "ms": 12.0},
                {"name": "sse_transit_ms", "ms": 13.0},
                {"name": "sse_render_ms", "ms": 14.0},
                {"name": "sse_clock_rtt_ms", "ms": 15.0},
            ]
        }
        resp = self.client.post(
            f"{TEST_API_PREFIX}/performance",
            headers=self.write_headers,
            json=batch,
        )
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.json(), {"ok": True})
        self.assertEqual(resp.headers.get("cache-control"), "no-store")

        # 16 accepted; 17 rejected.
        sixteen = {
            "samples": [
                {"name": "list_ms", "ms": float(i)} for i in range(16)
            ]
        }
        self.assertEqual(
            self.client.post(
                f"{TEST_API_PREFIX}/performance",
                headers=self.write_headers,
                json=sixteen,
            ).status_code,
            200,
        )
        snapshot_16 = self.client.get(
            f"{TEST_API_PREFIX}/performance",
            headers=self.admin_headers,
        ).json()["metrics"]
        list_count = snapshot_16["client.list_ms"]["count"]

        invalid_payloads = [
            {"samples": []},
            {"samples": [{"name": "list_ms", "ms": 1.0}] * 17},
            {"samples": "not-a-list"},
            {"samples": [{"name": "unknown_ms", "ms": 1.0}]},
            {"samples": [{"name": "list_ms", "ms": -1.0}]},
            {"samples": [{"name": "list_ms", "ms": True}]},
            {
                "name": "list_ms",
                "ms": 1.0,
                "samples": [{"name": "list_ms", "ms": 1.0}],
            },
            {
                "samples": [
                    {"name": "list_ms", "ms": 1.0},
                    {"name": "user@example.test", "ms": 1.0},
                ]
            },
        ]
        for payload in invalid_payloads:
            r = self.client.post(
                f"{TEST_API_PREFIX}/performance",
                headers=self.write_headers,
                json=payload,
            )
            self.assertEqual(r.status_code, 422, f"should reject {payload!r}")
        after_invalid = self.client.get(
            f"{TEST_API_PREFIX}/performance",
            headers=self.admin_headers,
        ).json()["metrics"]
        self.assertEqual(after_invalid["client.list_ms"]["count"], list_count)

        # Extra fields must never be stored/echoed by monitoring.
        r = self.client.post(
            f"{TEST_API_PREFIX}/performance",
            headers=self.write_headers,
            json={
                "samples": [
                    {
                        "name": "sse_render_ms",
                        "ms": 2.0,
                        "address": "alice@example.test",
                        "otp": "123456",
                        "cookie": "sid=secret",
                    }
                ]
            },
        )
        self.assertEqual(r.status_code, 200)
        snap_text = self.client.get(
            f"{TEST_API_PREFIX}/performance",
            headers=self.admin_headers,
        ).text
        for secret in ("alice@example.test", "123456", "sid=secret"):
            self.assertNotIn(secret, snap_text)

    def test_post_whitelist_and_client_server_separation(self):
        for name, ms in (("list_ms", 42.5), ("detail_ms", 19.0), ("cached_ms", 1.5)):
            resp = self.client.post(
                f"{TEST_API_PREFIX}/performance",
                headers=self.write_headers,
                json={"name": name, "ms": ms},
            )
            self.assertEqual(resp.status_code, 200)
            self.assertEqual(resp.json(), {"ok": True})

        invalid_payloads = [
            {"name": "unknown_ms", "ms": 10.0},
            {"name": "client.list_ms", "ms": 10.0},
            {"name": "user@example.test", "ms": 10.0},
            {"name": "list_ms", "ms": -1.0},
            {"name": "list_ms", "ms": True},
            {"name": "list_ms", "ms": "12.5"},
            {"name": "list_ms", "ms": perf.MAX_CLIENT_MS + 1.0},
        ]
        for payload in invalid_payloads:
            resp = self.client.post(
                f"{TEST_API_PREFIX}/performance",
                headers=self.write_headers,
                json=payload,
            )
            self.assertEqual(resp.status_code, 422, f"should reject {payload!r}")

        # Raw non-finite JSON values, huge integers (no OverflowError), and bad JSON -> 422.
        huge_int_json = ('{"name":"list_ms","ms":' + ("9" * 400) + "}").encode("ascii")
        huge_neg_json = ('{"name":"list_ms","ms":-' + ("9" * 400) + "}").encode("ascii")
        for raw in (
            b'{"name":"list_ms","ms":NaN}',
            b'{"name":"list_ms","ms":Infinity}',
            b'{"name":"list_ms","ms":-Infinity}',
            b'{"name":"list_ms","ms":1e309}',
            huge_int_json,
            huge_neg_json,
            b"not-json",
            b"[]",
        ):
            resp = self.client.post(
                f"{TEST_API_PREFIX}/performance",
                headers={**self.write_headers, "content-type": "application/json"},
                content=raw,
            )
            self.assertEqual(resp.status_code, 422)

        # Direct model validation must also reject huge Python ints without OverflowError.
        with self.assertRaises(perf.ValidationError):
            perf.ClientMetricReport.model_validate({"name": "list_ms", "ms": 10**400})

        # Trigger a server endpoint too so both client.* and server.* appear distinctly.
        self.assertEqual(
            self.client.get(
                f"{TEST_API_PREFIX}/messages",
                params={"address": "alice@example.test"},
            ).status_code,
            200,
        )

        snap = self.client.get(
            f"{TEST_API_PREFIX}/performance",
            headers=self.admin_headers,
        ).json()
        metrics = snap["metrics"]
        self.assertIn("client.list_ms", metrics)
        self.assertIn("client.detail_ms", metrics)
        self.assertIn("client.cached_ms", metrics)
        self.assertIn("server.messages_list", metrics)
        self.assertEqual(metrics["client.list_ms"]["p50"], 42.5)
        self.assertEqual(metrics["client.detail_ms"]["p50"], 19.0)
        self.assertEqual(metrics["client.cached_ms"]["p50"], 1.5)

    def test_middleware_never_records_sensitive_urls_or_codes(self):
        self.client.get(
            f"{TEST_API_PREFIX}/messages/42",
            params={"address": "alice@example.test", "token": "icm_secret_token"},
        )
        self.client.get(
            f"{TEST_API_PREFIX}/messages/42/html",
            params={"address": "alice@example.test"},
        )
        self.client.post(
            f"{TEST_API_PREFIX}/messages/42/read",
            params={"address": "alice@example.test"},
        )
        self.client.get("/html/SecretCode99/messages")
        self.client.get("/html/SecretCode99/messages/88")
        self.client.get("/json/SecretCode99")

        resp = self.client.get(
            f"{TEST_API_PREFIX}/performance",
            headers=self.admin_headers,
        )
        self.assertEqual(resp.status_code, 200)
        raw_text = resp.text
        for secret in ("alice@example.test", "icm_secret_token", "SecretCode99", "test-admin"):
            self.assertNotIn(secret, raw_text)

        metrics = resp.json()["metrics"]
        for expected in (
            "server.message_detail",
            "server.message_html",
            "server.message_read",
            "server.public_messages_list",
            "server.public_message_detail",
            "server.public_short_otp",
        ):
            self.assertIn(expected, metrics)
            self.assertEqual(metrics[expected]["count"], 1)

    def test_sse_is_not_blocked_and_not_timed(self):
        with self.client.stream("GET", f"{TEST_API_PREFIX}/events") as resp:
            self.assertEqual(resp.status_code, 200)
            lines = [ln for ln in resp.iter_lines() if ln]
        self.assertTrue(any("event: ready" in ln for ln in lines))

        with self.client.stream("GET", "/custom-stream") as resp:
            self.assertEqual(resp.status_code, 200)
            lines2 = [ln for ln in resp.iter_lines() if ln]
        self.assertTrue(any("event: ready" in ln for ln in lines2))

        snap = self.client.get(
            f"{TEST_API_PREFIX}/performance",
            headers=self.admin_headers,
        ).json()
        self.assertEqual(snap["metrics"], {})

    def test_pure_asgi_middleware_streams_sse_incrementally(self):
        """Verify first SSE chunk is delivered before the stream finishes."""
        store = perf.PerfStore()

        async def run():
            first_chunk_seen = asyncio.Event()
            allow_finish = asyncio.Event()
            received = []

            async def sse_app(scope, receive, send):
                await send({
                    "type": "http.response.start",
                    "status": 200,
                    "headers": [(b"content-type", b"text/event-stream")],
                })
                await send({
                    "type": "http.response.body",
                    "body": b"event: ready\ndata: {}\n\n",
                    "more_body": True,
                })
                await allow_finish.wait()
                await send({
                    "type": "http.response.body",
                    "body": b"",
                    "more_body": False,
                })

            mw = perf._PerfASGIMiddleware(sse_app, TEST_API_PREFIX, store)

            async def fake_receive():
                return {"type": "http.request", "body": b"", "more_body": False}

            async def fake_send(msg):
                received.append(msg)
                if msg.get("type") == "http.response.body" and msg.get("more_body"):
                    first_chunk_seen.set()

            scope = {"type": "http", "method": "GET", "path": "/custom-sse-route"}
            task = asyncio.create_task(mw(scope, fake_receive, fake_send))
            await asyncio.wait_for(first_chunk_seen.wait(), timeout=2.0)
            allow_finish.set()
            await asyncio.wait_for(task, timeout=2.0)
            return received

        messages = asyncio.run(run())
        self.assertEqual(len(messages), 3)
        self.assertEqual(store.snapshot(300), {})

    def test_post_streaming_body_limit_stops_before_reading_excess(self):
        # Content-Length exceeding cap is rejected immediately with 413.
        oversized = b'{"name":"list_ms","ms":1,"pad":"' + (b"x" * perf.MAX_POST_BODY_BYTES) + b'"}'
        resp = self.client.post(
            f"{TEST_API_PREFIX}/performance",
            headers={**self.write_headers, "content-type": "application/json"},
            content=oversized,
        )
        self.assertEqual(resp.status_code, 413)

        # Chunked/streaming request without Content-Length stops reading as soon as cap is crossed.
        chunks_pulled = 0

        async def run_streaming_check():
            nonlocal chunks_pulled

            async def fake_receive():
                nonlocal chunks_pulled
                chunks_pulled += 1
                return {
                    "type": "http.request",
                    "body": b"a" * 1024,
                    "more_body": chunks_pulled < 100,
                }

            scope = {
                "type": "http",
                "method": "POST",
                "path": f"{TEST_API_PREFIX}/performance",
                "headers": [(b"content-type", b"application/json")],
            }
            req = Request(scope, fake_receive)
            with self.assertRaises(HTTPException) as ctx:
                await perf._read_bounded_body(req, perf.MAX_POST_BODY_BYTES)
            return ctx.exception.status_code

        status = asyncio.run(run_streaming_check())
        self.assertEqual(status, 413)
        # 4096 bytes / 1024 per chunk = 4 full chunks allowed, aborts on the 5th chunk (<< 100).
        self.assertEqual(chunks_pulled, 5)

    def test_resources_include_safe_idle_and_pool_numbers_without_leaks(self):
        self.app.state.event_hub = EventHub()
        q = self.app.state.event_hub.subscribe("alice@example.test", 1)
        self.addCleanup(self.app.state.event_hub.unsubscribe, q)
        self.app.state.idle_watcher = _FakeIdleWatcher()
        self.app.state.pg_pool = _FakePgPool()

        resp = self.client.get(
            f"{TEST_API_PREFIX}/performance",
            headers=self.admin_headers,
        )
        self.assertEqual(resp.status_code, 200)
        text = resp.text
        for forbidden_content in (
            "example.test",
            "inbox@",
            "secret-mailbox-error",
            "sensitive-error-detail",
            "postgres://",
        ):
            self.assertNotIn(forbidden_content, text)

        resources = resp.json()["resources"]
        for forbidden_key in ("mailboxes", "last_error", "dsn"):
            self.assertNotIn(forbidden_key, resources)
        self.assertEqual(resources["sse_clients"], 1)
        self.assertEqual(resources["idle_connected"], 1)
        self.assertEqual(resources["idle_connected_mailboxes"], 2)
        self.assertEqual(resources["idle_total_mailboxes"], 3)
        self.assertEqual(resources["idle_push_count"], 14)
        self.assertEqual(resources["idle_sync_failures"], 1)
        self.assertEqual(resources["idle_last_sync_ms"], 23.46)
        self.assertEqual(resources["pg_pool_size"], 4)
        self.assertEqual(resources["pg_pool_available"], 3)
        self.assertEqual(resources["mail_events_enabled"], 0)
        self.assertNotIn("pending_events", resources)
        self.assertIn("disk_free_mb", resources)
        self.assertGreaterEqual(resources["disk_free_mb"], 0.0)
        self.assertEqual(self.app.state.pg_pool.conn_calls, 0)

        for k, v in resources.items():
            self.assertNotIsInstance(v, bool, f"{k} must be number, not bool")
            self.assertIsInstance(v, (int, float), f"{k} must be numeric")
            self.assertTrue(math.isfinite(v), f"{k} must be finite")

    def test_live_mail_hub_and_pending_events_when_enabled(self):
        live_hub = LiveMailHub()
        q1 = live_hub.subscribe(101)
        q2 = live_hub.subscribe(202)
        self.addCleanup(live_hub.unsubscribe, q1)
        self.addCleanup(live_hub.unsubscribe, q2)
        live_hub.dropped_events = 3

        pool = _FakePgPool(pending_row={"c": 12})
        self.app.state.live_mail_hub = live_hub
        self.app.state.live_mail_active = True
        self.app.state.pg_pool = pool

        resp = self.client.get(
            f"{TEST_API_PREFIX}/performance",
            headers=self.admin_headers,
        )
        self.assertEqual(resp.status_code, 200)
        resources = resp.json()["resources"]
        self.assertEqual(resources["live_sse_clients"], 2)
        self.assertEqual(resources["live_sse_dropped"], 3)
        self.assertEqual(resources["mail_events_enabled"], 1)
        self.assertEqual(resources["pending_events"], 12)
        self.assertEqual(pool.conn_calls, 1)
        self.assertEqual(len(pool.queries), 1)
        sql_norm = " ".join(pool.queries[0].lower().split())
        self.assertIn("count(*)", sql_norm)
        self.assertIn("from mail_events", sql_norm)
        self.assertIn("where processed = false", sql_norm)

    def test_pending_events_omitted_on_disabled_or_db_failure_or_timeout(self):
        # Disabled: never queries PG pool.
        pool_disabled = _FakePgPool(pending_row={"c": 9})
        self.app.state.live_mail_active = False
        self.app.state.pg_pool = pool_disabled
        r_off = self.client.get(
            f"{TEST_API_PREFIX}/performance",
            headers=self.admin_headers,
        )
        self.assertEqual(r_off.status_code, 200)
        res_off = r_off.json()["resources"]
        self.assertEqual(res_off["mail_events_enabled"], 0)
        self.assertNotIn("pending_events", res_off)
        self.assertEqual(pool_disabled.conn_calls, 0)

        # DB failure while enabled: fails open, omits pending_events, no error/address leak.
        pool_err = _FakePgPool(fail_exc=RuntimeError("db down for alice@example.test"))
        self.app.state.live_mail_active = True
        self.app.state.pg_pool = pool_err
        r_err = self.client.get(
            f"{TEST_API_PREFIX}/performance",
            headers=self.admin_headers,
        )
        self.assertEqual(r_err.status_code, 200)
        self.assertNotIn("example.test", r_err.text)
        res_err = r_err.json()["resources"]
        self.assertEqual(res_err["mail_events_enabled"], 1)
        self.assertNotIn("pending_events", res_err)

        # DB timeout while enabled: bounded wait, omits pending_events without blocking worker.
        pool_slow = _FakePgPool(pending_row={"c": 5}, delay_s=0.3)
        self.app.state.pg_pool = pool_slow
        with mock.patch.object(perf, "_PENDING_EVENTS_TIMEOUT_S", 0.03):
            r_slow = self.client.get(
                f"{TEST_API_PREFIX}/performance",
                headers=self.admin_headers,
            )
        self.assertEqual(r_slow.status_code, 200)
        res_slow = r_slow.json()["resources"]
        self.assertEqual(res_slow["mail_events_enabled"], 1)
        self.assertNotIn("pending_events", res_slow)

    def test_disk_usage_error_does_not_fabricate_disk_fields(self):
        with mock.patch.object(perf.shutil, "disk_usage", side_effect=OSError("no statvfs")):
            resp = self.client.get(
                f"{TEST_API_PREFIX}/performance",
                headers=self.admin_headers,
            )
        self.assertEqual(resp.status_code, 200)
        resources = resp.json()["resources"]
        self.assertNotIn("disk_free_mb", resources)
        self.assertNotIn("disk_free_pct", resources)

    def test_resources_do_not_fabricate_idle_when_watcher_absent(self):
        self.app.state.idle_watcher = None
        resp = self.client.get(
            f"{TEST_API_PREFIX}/performance",
            headers=self.admin_headers,
        )
        self.assertEqual(resp.status_code, 200)
        resources = resp.json()["resources"]
        for key in list(resources):
            self.assertFalse(key.startswith("idle_"), f"unexpected fabricated key {key}")

    def test_module_level_record_integrates_with_default_install(self):
        perf.reset_metrics()
        self.addCleanup(perf.reset_metrics)
        app = _build_test_app(store=None)
        client = TestClient(app)

        self.assertTrue(perf.record("server.eml_parse", 15.25))
        resp = client.get(
            f"{TEST_API_PREFIX}/performance",
            headers=self.admin_headers,
        )
        self.assertEqual(resp.status_code, 200)
        metrics = resp.json()["metrics"]
        self.assertIn("server.eml_parse", metrics)
        self.assertEqual(metrics["server.eml_parse"]["count"], 1)
        self.assertEqual(metrics["server.eml_parse"]["p50"], 15.25)


if __name__ == "__main__":
    unittest.main()

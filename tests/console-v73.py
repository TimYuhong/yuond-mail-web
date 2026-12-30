"""Owner-mode acceptance. No existing DSN, production mailbox or external host.
Use the console-v72.py prerequisites and build dist-reader first.
"""

from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import fcntl
import hashlib
from pathlib import Path
import runpy
import re
import sqlite3
import time
from types import SimpleNamespace

import httpx
import psycopg

v = runpy.run_path(str(Path(__file__).with_name("console-v72.py")))
lab = v["lab"]
api = "/admin/api/v1"
m = api + "/mail-box"
addr = v["address"]
query = "?address=" + addr
mail = m + "/messages/59999"
comp = SimpleNamespace(owner=True)


def prepare(state):
    lab["seed_state"](state)
    comp.old = state.get_or_create_short_code(239, hashlib.sha256((239).to_bytes(8)).digest())


def expect(resp, status=200):
    assert resp.status_code == status, (resp.request.method, resp.status_code, status, resp.text[:100])
    return resp


def frame(lines, kind):
    start = time.monotonic()
    for line in lines:
        if line.strip() == "event: " + kind:
            return
        assert time.monotonic() - start < 4, kind
    raise AssertionError(kind)


def anonymous_contract(public):
    contract = (Path(__file__).resolve().parents[1] / "docs/console-v7-contract.md").read_text()
    rows = re.findall(r"^\| (GET|POST|DELETE|PUT|PATCH) \| (\S+) \| (\w+) \|", contract, re.M)
    assert len(rows) == 54
    for method, path, scope in rows:
        path = (
            path.replace("M/", m + "/")
            .replace("A/", api + "/")
            .replace("{action}", "rotate-key")
            .replace("{code}", "Abcd1234")
        )
        path = re.sub(r"\{\w+\}", "7", path)
        result = public.request(method, path)
        code = {"local": 200, "entry": 200, "token": 422}.get(scope, 401)
        assert result.status_code == code, (method, path, scope, result.status_code)
    print("PASS 54-route anonymous contract")


def check(h, public, db):
    anonymous_contract(public)
    assert expect(public.get("/healthz")).json()["mail_events"]
    # Commit a real archive and delivery; verify the subscribed mailbox receives it.
    with h.stream("GET", m + "/events?address=box238@example.test") as stream:
        lines = stream.iter_lines()
        frame(lines, "ready")
        # Add a recipient in the same account; no external mail server is used.
        db.execute(
            "INSERT INTO alias_messages(alias_id,message_id,mailbox_uid,created_at) VALUES(238,59992,252,1)"
        )
        frame(lines, "new_mail")
        db.execute("DELETE FROM alias_messages WHERE alias_id=238 AND message_id=59992")

    csrf = expect(h.get(api + "/auth/session")).json()["data"]["csrf_token"]
    auth = {"X-CSRF-Token": csrf, "Origin": str(h.base_url).rstrip("/")}
    with open(str(comp.state) + ".writer.lock", "a+b") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            pass
        else:
            raise AssertionError("concurrent owner")
    for path in (
        "/events",
        "/performance",
        "/performance/clock",
        "/domains",
        "/docs",
        "/openapi.json",
        "/vault",
        "/docs-assets/swagger-init.js",
    ):
        expect(public.get(m + path), 401)
        expect(h.get(m + path, headers={"Cookie": comp.revoked}), 401)
        if path != "/events":
            expect(h.get(m + path))
    expect(h.post(m + "/performance", json={"name": "list_ms", "ms": 12}))
    expect(h.post(m + "/performance", json={"name": "not_a_metric", "ms": 1}), 422)
    expect(h.post(m + "/accounts/1/maddy-relay/bind", json={}), 403)
    expect(h.post(m + "/vault", headers={"Sec-Fetch-Site": "cross-site"}, json={"alias_id": 239}), 403)
    expect(h.post(mail + "/read" + query, headers={"X-Yuond-Delivery-Alias": "233"}), 409)
    expect(h.post(mail + "/read?address=box1@example.test"), 404)
    expect(h.get(mail + query + "&preview=1"))
    initial = v["owner_flags"](comp)
    assert (239, 59999) not in initial
    with h.stream("GET", m + "/events" + query) as stream:
        lines = stream.iter_lines()
        frame(lines, "ready")
        with ThreadPoolExecutor(12) as pool:
            for response in pool.map(lambda _: h.get(mail + query), range(24)):
                expect(response)
        frame(lines, "mailbox_changed")
    assert v["owner_flags"](comp) == initial | {(239, 59999)}
    expect(h.post(mail + "/unread" + query), 204)
    assert v["owner_flags"](comp) == initial
    expect(h.get(mail + "/html" + query))
    assert v["owner_flags"](comp) == initial | {(239, 59999)}
    expect(h.post(mail + "/unread" + query), 204)
    expect(h.post(m + "/mark-all-read?address=box232@example.test"))
    assert len([a for a, b in v["owner_flags"](comp) if a == 232]) == 250

    # A Python short code, a newly issued token and the SPA must bind the
    # same alias without mutating its administrator's read flags.
    link = expect(h.get(m + "/view-link" + query)).json()
    from app.crypto import make_otp_token
    old_token = make_otp_token(comp.test_key.encode(), 239, hashlib.sha256((239).to_bytes(8)).digest())
    assert link["short_code"] == comp.old and link["view_path"] == "/api/v1/view?token=" + old_token
    short = link["short_view_path"]
    token = link["view_path"].split("?", 1)[1]
    before = v["owner_flags"](comp)
    for p in ("/", "/html", short, link["view_path"]):
        assert "data-yuond-reader" in expect(public.get(p)).text
    for root, params in ((short, ""), ("/api/v1/view", "?" + token)):
        for p in ("/messages", "/messages/59999", "/messages/59999/html"):
            expect(public.get(root + p + params))
        expect(public.get(root + "/messages/59998" + params), 404)
    assert before == v["owner_flags"](comp)
    db.execute("UPDATE aliases SET credential_mode='v2' WHERE id=239")
    assert expect(public.get(link["short_otp_path"])).json()["code"] == "582174"
    db.execute("UPDATE aliases SET credential_mode='legacy' WHERE id=239")
    with public.stream("GET", short + "/events") as stream:
        lines = stream.iter_lines()
        frame(lines, "ready")
        item = expect(h.post(m + "/vault", json={"alias_id": 239, "note": "私人"})).json()["item"]
        frame(lines, "revoked")
    for p in (short + "/messages", link["json_path"], link["short_otp_path"]):
        expect(public.get(p), 401)
    expect(h.get(m + "/view-link" + query), 409)
    assert expect(h.post(m + "/vault", json={"address": addr})).json()["item"] == item
    assert expect(h.patch(m + "/vault/239", json={"note": "测" * 240})).json()["item"]["note"] == "测" * 200
    vault = expect(h.get(m + "/vault?account_id=5&query=box239")).json()
    assert vault["total_vault_count"] == 49 and vault["account_vault_count"] == 9
    assert len(vault["items"]) == 1 and vault["items"][0]["total"] == 250
    page = expect(h.get(api + "/aliases?filter=all&limit=500")).json()["data"]
    assert page["counts"]["all"] == len(page["items"]) == 191
    assert page["counts"]["custom"] == 32
    assert 239 not in [a["id"] for a in page["items"]]
    for mode in ("unread", "custom", "icloud"):
        other = expect(h.get(api + "/aliases?filter=" + mode + "&offset=2&limit=7")).json()["data"]
        assert other["pagination"]["total"] == page["counts"][mode] and len(other["items"]) == 7
    owner = expect(h.get(api + "/accounts/5")).json()["data"]
    assert owner["account_vault_count"] == 9 and len(owner["aliases"]) == 31
    assert owner["account"]["alias_count"] == 31
    batch = expect(
        h.post(m + "/short-links/batch", json={"addresses": [addr, "box238@example.test", addr]})
    ).json()
    assert list(batch["items"]) == ["box238@example.test"] and batch["skipped_vault_addresses"] == [addr]
    expect(h.delete(api + "/aliases/239"), 403)
    for method, path in (
        ("DELETE", "/accounts/5"),
        ("DELETE", "/aliases/239"),
        ("PATCH", "/aliases/239"),
        ("POST", "/aliases/239/rotate-key"),
        ("POST", "/aliases/239/rotate-credentials"),
    ):
        reply = expect(h.request(method, api + path, headers=auth), 409)
        assert "VAULT_PROTECTED" in reply.text
    expect(h.delete(m + "/vault/239"))
    expect(public.get(short + "/messages"))
    expect(h.post(api + "/aliases/239/rotate-key", headers=auth))
    expect(public.get(short + "/messages"), 401)
    expect(public.get(link["json_path"]), 401)
    assert expect(h.get(m + "/view-link" + query)).json()["short_code"] != comp.old
    expect(h.post(m + "/vault", json={"alias_id": 1}))
    batch = expect(h.post(m + "/vault/batch-delete", json={"alias_ids": [1, 1, 7]})).json()
    assert batch["deleted_ids"] == [1] and batch["skipped"] == [7] and batch["ok"]
    assert db.execute("select count(*) from aliases where id in (1,7)").fetchone() == (1,)
    expect(h.delete(m + "/vault/7/alias"), 404)
    expect(h.post(m + "/vault", json={"alias_id": 7}))
    expect(h.delete(m + "/vault/7/alias"))

    # Remove one edge and then the other. Physical unlink only at the last reference.
    shared = comp.archive / "alt.eml"
    expect(h.delete(mail + query))
    assert shared.exists()
    expect(h.get(mail + query), 404)
    expect(h.get(mail + "?address=" + v["other"] + "&preview=1"))
    expect(h.delete(mail + "?address=" + v["other"]))
    assert not shared.exists()
    for bad in ("bad%", "55;1", "10&max_message_id=55", "15&address=box239@example.test"):
        expect(h.delete(m + "/messages?address=box238@example.test&max_message_id=" + bad), 400)
    assert db.execute("SELECT count(*) FROM alias_messages WHERE alias_id=238").fetchone() == (250,)
    result = expect(h.delete(m + "/messages?address=box238@example.test&max_message_id=59997")).json()
    assert result["deleted"] == 249 and (comp.archive / "basic.eml").exists()
    expect(h.get(m + "/messages/59998?address=box238@example.test&preview=1"))
    expect(h.delete(m + "/messages?address=box238@example.test&max_message_id=0"), 422)
    print(
        "PASS owner, login/CSRF, WAL, flags, vault, public OTP/HTML/token, SSE, rotation, shared archive and bounded clear"
    )


def before_events():
    lab["seed"](dsn, None, 0)
    v["fixtures"](dsn, comp.archive, 60000, 0)
    migration = (
        Path(__file__).resolve().parents[1] / "mail-stack/uapi-mail-viewer/migrations/001_mail_events.sql"
    )
    with psycopg.connect(dsn, autocommit=True) as db:
        db.execute(migration.read_text())
        db.execute("UPDATE aliases SET api_key_hash=sha256(int8send(id))")
        db.execute("INSERT INTO account_mailbox_settings VALUES (1,'custom','example.test',1,1)")


def after_stop():
    # The rollback path must recover Go changes using the unmodified Python schema.
    from app.db import ReadStateStore

    with open(str(comp.state) + ".writer.lock", "a+b") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        with closing(ReadStateStore(str(comp.state))) as old:
            assert old.is_seeded() and old.get_short_link(comp.old) is None
            assert not old.is_vaulted(239) and old.is_vaulted(5)
            assert len(old.get_read_set(232)) == 250
    print("PASS Python -> Go -> Python handover")


if __name__ == "__main__":
    assert __debug__ and (Path(__file__).resolve().parents[1] / "dist-reader/index.html").exists()
    comp.prepare = prepare
    comp.before_events = before_events
    comp.after_stop = after_stop
    with lab["database"]() as (dsn, pg), v["login"](pg=pg, sessions=2, comparison=comp) as (url, cookies):
        base = url.split("/admin/")[0]
        with (
            psycopg.connect(dsn, autocommit=True) as db,
            httpx.Client(base_url=base, trust_env=False, headers={"Cookie": cookies[0]}) as h,
            httpx.Client(base_url=base, trust_env=False) as public,
        ):
            check(h, public, db)

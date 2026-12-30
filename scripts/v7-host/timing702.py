#!/usr/bin/env python3
"""Join an authorized performance?traces=1 response on stdin to an offline Maddy snapshot."""
import argparse
from contextlib import ExitStack
import getpass
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import sys
import warnings


LOOKUP = """
SELECT x.extBodyKey,x.date FROM msgs x
JOIN mboxes b ON b.id=x.mboxId
JOIN users a ON a.id=b.uid AND a.inboxId=b.id
WHERE x.msgId=? AND b.uidvalidity=? AND lower(a.username)=lower(?)
LIMIT 2
"""
STAGES = ("idle_batch", "imap_observed", "imap_fetched", "files_staged",
          "alias_linked", "commit_ack", "event_start", "hub_publish")
DIR_FLAGS = os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY


def positive(value, limit=2**63-1):
    return type(value) is int and 0 < value <= limit


def open_snapshot(stack, path):
    # Walk every component without following links. Require a static copy:
    # immutable=1 avoids even SQLite's shared-memory or recovery writes.
    parts = Path(path).parts
    root = os.open(".", DIR_FLAGS)
    stack.callback(os.close, root)
    for name in parts:
        if name == "..":
            raise ValueError()
        root = os.open(name, DIR_FLAGS, dir_fd=root)
        stack.callback(os.close, root)
    for suffix in ("-wal", "-journal", "-shm"):
        try:
            info = os.stat("imapsql.db"+suffix, dir_fd=root, follow_symlinks=False)
        except FileNotFoundError:
            continue
        if not stat.S_ISREG(info.st_mode) or info.st_size:
            raise ValueError()
    fd = os.open("imapsql.db", os.O_NOFOLLOW | os.O_NONBLOCK | os.O_RDONLY, dir_fd=root)
    stack.callback(os.close, fd)
    if not stat.S_ISREG(os.fstat(fd).st_mode):
        raise ValueError()
    db = sqlite3.connect(f"file:/proc/self/fd/{fd}?mode=ro&immutable=1", uri=True)
    stack.callback(db.close)
    db.execute("PRAGMA query_only=ON")
    db.execute("PRAGMA trusted_schema=OFF")
    db.execute("PRAGMA temp_store=MEMORY")
    return db, root


def stamp(db, root, mailbox, trace):
    uid, validity, date = (trace.get(k) for k in ("uid", "uid_validity", "internal_unix_s"))
    if not (positive(uid, 2**32-1) and positive(validity, 2**32-1) and positive(date)):
        return "incomplete_identity", None
    rows = db.execute(LOOKUP, (uid, validity, mailbox)).fetchall()
    if len(rows) != 1:
        return "ambiguous" if rows else "missing_link", None
    key, stored_date = rows[0]
    # Maddy 0.9.8 stores IMAP INTERNALDATE as Unix seconds. Never infer
    # units or fall back to the sender's Date header or a nearby message.
    if not positive(stored_date) or stored_date != date:
        return "date_mismatch", None
    if not isinstance(key, str) or not re.fullmatch(r"[A-Za-z0-9_-][A-Za-z0-9._-]{0,254}", key):
        return "invalid_key", None
    try:
        directory = os.open("messages", DIR_FLAGS, dir_fd=root)
        try:
            # Only stat metadata. Never open a message or follow its link.
            info = os.stat(key, dir_fd=directory, follow_symlinks=False)
        finally:
            os.close(directory)
    except OSError:
        return "missing_file", None
    if not stat.S_ISREG(info.st_mode):
        return "invalid_file", None
    when = info.st_mtime_ns // 1_000_000
    observed = trace.get("imap_observed_ms")
    # Fail closed on retimestamped copies. Allow a second boundary between
    # assignment of INTERNALDATE and the final file write.
    if abs(when // 1000 - date) > 1 or (positive(observed) and when > observed):
        return "inconsistent_mtime", None
    return "matched", when


def elapsed(value, origin):
    if origin is not None and positive(value) and value >= origin:
        return value - origin


def duration(value, limit):
    if type(value) in (int, float) and 0 <= value <= limit:
        return value


def stream_report(stream, origin):
    view = stream.get("view")
    sent = elapsed(stream.get("sent_ms"), origin)
    result = {"view": view if view in ("island", "reader") else "unknown",
              "to_sse_send_ms": sent, "to_flush_return_ms": elapsed(stream.get("flush_return_ms"), origin),
              "browser_ready_ms": None, "transit_estimate_ms": None, "uncertainty_ms": None,
              "to_visible_estimate_ms": None}
    client, ticket = stream.get("client"), stream.get("id")
    if not (isinstance(client, dict) and isinstance(ticket, str) and
            re.fullmatch("[0-9a-f]{32}", ticket) and client.get("id") == ticket):
        return result
    ready = duration(client.get("ready_ms"), 120000)
    if ready is None or duration(client.get("render_ms"), ready) is None:
        return result
    result["browser_ready_ms"] = ready
    transit = duration(client.get("transit_ms"), 30000)
    uncertainty = duration(client.get("uncertainty_ms"), 3000)
    upper = duration(client.get("transit_upper_ms"), 3000)
    if upper and transit is None and uncertainty is None:
        result["transit_upper_ms"] = upper
        if sent is not None:
            result["to_visible_upper_ms"] = round(sent + upper + ready, 2)
    elif transit is not None and uncertainty is not None:
        result.update(transit_estimate_ms=transit, uncertainty_ms=uncertainty)
        if sent is not None:
            # Transit starts at sent_ms. The flush is not another serial hop.
            result["to_visible_estimate_ms"] = round(sent + transit + ready, 2)
    return result


def analyze(payload, maddy_dir, account_id, mailbox):
    if not (isinstance(payload, dict) and payload.get("enabled") is True and
            isinstance(payload.get("traces"), list) and len(payload["traces"]) <= 512 and
            positive(account_id) and mailbox and len(mailbox) <= 320):
        raise ValueError()
    out = []
    with ExitStack() as stack:
        db, root = open_snapshot(stack, maddy_dir)
        for trace in payload["traces"]:
            if not isinstance(trace, dict):
                raise ValueError()
            if not positive(trace.get("account_id")) or trace["account_id"] != account_id:
                continue
            streams = trace.get("streams", [])
            if not (positive(trace.get("message_id")) and positive(trace.get("alias_id")) and
                    isinstance(streams, list) and len(streams) <= 8 and all(isinstance(s, dict) for s in streams)):
                raise ValueError()
            status, origin = stamp(db, root, mailbox, trace)
            out.append({"message_id": trace["message_id"], "alias_id": trace["alias_id"],
                        "status": status, "maddy_mtime_ms": origin,
                        "elapsed_ms": {k: elapsed(trace.get(k+"_ms"), origin) for k in STAGES},
                        "streams": [stream_report(s, origin) for s in streams]})
    return {"traces": out}


class PrivateParser(argparse.ArgumentParser):
    def error(self, message):
        self.exit(2, "无效参数，请用 --help 查看说明。\n")


def main():
    parser = PrivateParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--maddy-dir", required=True)
    parser.add_argument("--account-id", type=int, required=True)
    parser.add_argument("--mailbox", required=True, help="Maddy username or - for a private terminal prompt")
    args = parser.parse_args()
    with warnings.catch_warnings():
        # Never fall back to reading the JSON pipe if there is no terminal.
        warnings.simplefilter("error", getpass.GetPassWarning)
        mailbox = getpass.getpass("Maddy mailbox: ") if args.mailbox == "-" else args.mailbox
    data = sys.stdin.buffer.read(4*1024*1024 + 1)
    if len(data) > 4*1024*1024:
        raise ValueError()
    print(json.dumps(analyze(json.loads(data), args.maddy_dir, args.account_id, mailbox), allow_nan=False))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, OverflowError, EOFError, RecursionError, sqlite3.Error, getpass.GetPassWarning):
        sys.exit("无法匹配。请检查计时是否启用、输入格式及离线副本是否完整且可读。")

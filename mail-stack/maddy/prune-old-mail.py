#!/usr/bin/env python3
"""Prune old relay mail from Maddy's inboxes over IMAPS (stdlib only)."""

import argparse
import imaplib
import json
import os
import ssl
import sys
import tempfile
import time
from datetime import datetime, timedelta, timezone

try:
    import fcntl
except ImportError:  # Windows: lock file is best-effort only
    fcntl = None

# Fixed English month abbreviations so IMAP dates never depend on system locale.
_MONTHS = ("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")

DEFAULT_LOCK_FILE = (
    "/tmp/maddy-prune.lock"
    if os.name == "posix"
    else os.path.join(tempfile.gettempdir(), "maddy-prune.lock")
)


class LockBusyError(RuntimeError):
    """Raised when another prune run already holds the lock."""


def format_imap_date(dt: datetime) -> str:
    return f"{dt.day:02d}-{_MONTHS[dt.month - 1]}-{dt.year:04d}"


def cutoff_date(days: int, now: datetime | None = None) -> str:
    if days < 1:
        raise ValueError("days must be >= 1")
    base = now or datetime.now(timezone.utc)
    return format_imap_date(base - timedelta(days=days))


def connect_imap(host: str, port: int, sni: str, timeout: float = 30.0) -> imaplib.IMAP4_SSL:
    ctx = ssl.create_default_context()

    class _SniIMAP4SSL(imaplib.IMAP4_SSL):
        def _create_socket(self, timeout):
            sock = imaplib.IMAP4._create_socket(self, timeout)
            return self.ssl_context.wrap_socket(sock, server_hostname=sni)

    return _SniIMAP4SSL(host, port, ssl_context=ctx, timeout=timeout)


def _server_capabilities(imap) -> set[str]:
    capability = getattr(imap, "capability", None)
    if capability is None:
        return set()
    try:
        typ, data = capability()
    except Exception:
        return set()
    if typ != "OK" or not data:
        return set()
    caps: set[str] = set()
    for item in data:
        if isinstance(item, (bytes, bytearray)):
            text = item.decode("ascii", "ignore")
        elif isinstance(item, str):
            text = item
        else:
            continue
        caps.update(tok.upper() for tok in text.split())
    return caps


def _uidvalidity(imap) -> str:
    resp = getattr(imap, "response", None)
    if resp is None:
        return ""
    try:
        _typ, data = resp("UIDVALIDITY")
    except Exception:
        return ""
    if data and data[0]:
        val = data[0]
        return val.decode("ascii", "ignore") if isinstance(val, (bytes, bytearray)) else str(val)
    return ""


def prune_mailbox(
    imap,
    before_date: str,
    batch_size: int,
    dry_run: bool = False,
    require_uidplus: bool = False,
    user: str = "",
    uid_validities: dict | None = None,
    sync_cursors: dict | None = None,
    unsafe_uids: dict | None = None,
) -> tuple[int, int]:
    """Mark and expunge UID-matched messages older than before_date in batches.

    Uses UID SEARCH / UID STORE and, when the server advertises UIDPLUS,
    per-batch UID EXPUNGE so only matched UIDs are expunged. When uid_validities
    or sync_cursors is supplied (from the PostgreSQL archive/sync manifest),
    only UIDs proven archived or <= imap_sync_states.last_uid for the live
    UIDVALIDITY (and not in unsafe_uids) are deleted. Returns (matched, deleted).
    In dry_run mode nothing is modified.
    """
    if batch_size < 1:
        raise ValueError("batch_size must be >= 1")
    typ, _ = imap.select("INBOX")
    if typ != "OK":
        raise RuntimeError(f"IMAP SELECT INBOX failed: {typ}")

    uidvalidity = _uidvalidity(imap)
    if uidvalidity:
        print(f"  UIDVALIDITY={uidvalidity}")

    caps = _server_capabilities(imap)
    uidplus = "UIDPLUS" in caps
    if require_uidplus and not uidplus:
        print(f"skipping {user}: server lacks UIDPLUS", file=sys.stderr)
        return 0, 0

    typ, data = imap.uid("SEARCH", None, "BEFORE", before_date)
    if typ != "OK":
        raise RuntimeError(f"IMAP UID SEARCH failed: {typ}")

    candidates: list[bytes] = []
    if data and data[0]:
        candidates = [tok for tok in data[0].split() if tok.isdigit()]

    if uid_validities is not None or sync_cursors is not None:
        uv_key = str(uidvalidity)
        verified = (uid_validities or {}).get(uv_key)
        cursor_raw = (sync_cursors or {}).get(uv_key)
        cursor_uid = int(cursor_raw) if cursor_raw is not None and int(cursor_raw) > 0 else None
        if not verified and cursor_uid is None:
            print(
                f"skipping {user}: UIDVALIDITY {uidvalidity} not verified in archive/sync state",
                file=sys.stderr,
            )
            return 0, 0
        verified_set = {int(u) for u in (verified or ())}
        blocked_set = {int(u) for u in ((unsafe_uids or {}).get(uv_key) or ())}
        ids = []
        for tok in candidates:
            uid_num = int(tok)
            if uid_num in blocked_set:
                continue
            if uid_num in verified_set or (cursor_uid is not None and uid_num <= cursor_uid):
                ids.append(tok)
        print(f"  unverified_skipped={len(candidates) - len(ids)} cursor_uid={cursor_uid}")
    else:
        ids = candidates

    matched = len(ids)
    if dry_run or matched == 0:
        return matched, 0

    if not uidplus:
        try:
            typ_del, del_data = imap.uid("SEARCH", None, "DELETED")
        except Exception as exc:
            print(f"skipping {user}: UID SEARCH DELETED failed ({exc})", file=sys.stderr)
            return matched, 0
        if typ_del != "OK":
            print(f"skipping {user}: UID SEARCH DELETED failed ({typ_del})", file=sys.stderr)
            return matched, 0
        if (
            not isinstance(del_data, list)
            or not del_data
            or not isinstance(del_data[0], (bytes, bytearray))
        ):
            print(f"skipping {user}: UID SEARCH DELETED returned malformed data", file=sys.stderr)
            return matched, 0
        if del_data[0]:
            id_set = set(ids)
            stray = [tok for tok in del_data[0].split() if tok.isdigit() and tok not in id_set]
            if stray:
                print(
                    f"skipping {user}: found {len(stray)} pre-existing \\Deleted UIDs outside verified set",
                    file=sys.stderr,
                )
                return matched, 0

    total_batches = (matched + batch_size - 1) // batch_size
    deleted = 0
    expunged_batches = 0
    for start in range(0, matched, batch_size):
        chunk = ids[start:start + batch_size]
        uid_set = b",".join(chunk).decode("ascii")
        typ, _ = imap.uid("STORE", uid_set, "+FLAGS.SILENT", r"(\Deleted)")
        if typ != "OK":
            raise RuntimeError(f"IMAP UID STORE failed for batch starting at {start}: {typ}")
        if uidplus:
            typ, _ = imap.uid("EXPUNGE", uid_set)
            if typ != "OK":
                raise RuntimeError(
                    f"IMAP UID EXPUNGE failed for batch starting at {start}: {typ}"
                )
            expunged_batches += 1
            deleted += len(chunk)

    if not uidplus:
        typ, _ = imap.expunge()
        if typ != "OK":
            raise RuntimeError(f"IMAP EXPUNGE failed: {typ}")
        expunged_batches = total_batches
        deleted = matched

    print(
        f"  uid_mode={'UIDPLUS' if uidplus else 'FALLBACK'} "
        f"matched_uids={matched} expunged_batches={expunged_batches}/{total_batches} "
        f"deleted={deleted}"
    )
    return matched, deleted


def run_prune(
    *,
    host: str,
    port: int,
    sni: str,
    user: str,
    password: str,
    days: int,
    batch_size: int,
    dry_run: bool,
    now: datetime | None = None,
    timeout: float = 30.0,
    require_uidplus: bool = False,
    uid_validities: dict | None = None,
    sync_cursors: dict | None = None,
    unsafe_uids: dict | None = None,
) -> tuple[int, int]:
    before = cutoff_date(days, now)
    imap = connect_imap(host, port, sni, timeout=timeout)
    try:
        imap.login(user, password)
        return prune_mailbox(
            imap,
            before,
            batch_size,
            dry_run=dry_run,
            require_uidplus=require_uidplus,
            user=user,
            uid_validities=uid_validities,
            sync_cursors=sync_cursors,
            unsafe_uids=unsafe_uids,
        )
    finally:
        try:
            imap.logout()
        except Exception:
            pass


def acquire_run_lock(lock_path: str | None):
    if not lock_path:
        return None
    fh = open(lock_path, "a+")
    if fcntl is not None:
        try:
            fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            fh.close()
            raise LockBusyError(f"another prune run holds {lock_path}")
    try:
        fh.seek(0)
        fh.truncate()
        fh.write(f"{os.getpid()}\n")
        fh.flush()
    except OSError:
        pass
    return fh


def release_run_lock(fh) -> None:
    if fh is None:
        return
    try:
        if fcntl is not None:
            try:
                fcntl.flock(fh.fileno(), fcntl.LOCK_UN)
            except OSError:
                pass
    finally:
        try:
            fh.close()
        except OSError:
            pass


def parse_user_list(raw: str | None) -> list[str]:
    users: list[str] = []
    seen: set[str] = set()
    for part in (raw or "").split(","):
        user = part.strip()
        if user and user not in seen:
            seen.add(user)
            users.append(user)
    return users


def resolve_users(cli_users: str | None) -> list[str]:
    if cli_users is not None and cli_users.strip():
        raw = cli_users
    else:
        raw = os.environ.get("MADDY_IMAP_USERS") or os.environ.get("MADDY_IMAP_USER") or "inbox@yuond.test"
    return parse_user_list(raw)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Delete old messages from the Maddy relay inboxes.")
    parser.add_argument("--days", type=int, default=3, help="delete messages older than N days (>= 1)")
    parser.add_argument("--batch-size", type=int, default=200, help="messages marked per STORE batch")
    parser.add_argument("--dry-run", action="store_true", help="only count matches, do not change mailbox")
    parser.add_argument("--users", default=None, help="comma-separated mailboxes (default: env or inbox@yuond.test)")
    parser.add_argument("--skip-users", default=None, help="comma-separated mailboxes to skip")
    parser.add_argument("--lock-file", default=DEFAULT_LOCK_FILE, help="lock file preventing overlapping runs")
    parser.add_argument("--require-uidplus", action="store_true", help="refuse to prune without UIDPLUS")
    parser.add_argument("--archived-uids-json", default=None, help="JSON manifest of archived UIDs and sync cursors")
    parser.add_argument("--passwords-json", default=None, help="Optional JSON map of lowercase mailbox -> password")
    args = parser.parse_args(argv)
    if args.days < 1:
        parser.error("--days must be >= 1")
    if args.batch_size < 1:
        parser.error("--batch-size must be >= 1")

    host = os.environ.get("MADDY_IMAP_HOST", "127.0.0.1")
    port = int(os.environ.get("MADDY_IMAP_PORT", "993"))
    sni = os.environ.get("MADDY_IMAP_SNI", "mail.example.org")
    default_password = os.environ.get("MADDY_IMAP_PASSWORD", "")

    passwords_map: dict[str, str] = {}
    if args.passwords_json:
        try:
            with open(args.passwords_json, "r", encoding="utf-8") as fh:
                raw_pw = json.load(fh)
            if not isinstance(raw_pw, dict):
                raise ValueError("passwords JSON root must be an object")
            passwords_map = {str(k).strip().lower(): str(v) for k, v in raw_pw.items() if v}
        except Exception as exc:
            print(f"ERROR: cannot load passwords JSON {args.passwords_json}: {exc}", file=sys.stderr)
            return 1

    if not default_password and not passwords_map:
        parser.error("MADDY_IMAP_PASSWORD or --passwords-json is required")

    users = resolve_users(args.users)
    skip_users = {u.lower() for u in parse_user_list(args.skip_users)}

    manifest = None
    if args.archived_uids_json:
        try:
            with open(args.archived_uids_json, "r", encoding="utf-8") as fh:
                raw = json.load(fh)
            if not isinstance(raw, dict):
                raise ValueError("manifest root must be a JSON object")
            manifest = {str(k).strip().lower(): v for k, v in raw.items()}
        except Exception as exc:
            print(f"ERROR: cannot load archive manifest {args.archived_uids_json}: {exc}", file=sys.stderr)
            return 1

    try:
        lock_fh = acquire_run_lock(args.lock_file)
    except LockBusyError as exc:
        print(f"prune already running, skipping: {exc}", file=sys.stderr)
        return 0

    total_matched = 0
    total_deleted = 0
    failed = 0
    skipped = 0
    t_all = time.monotonic()
    try:
        for user in users:
            if user.lower() in skip_users:
                skipped += 1
                print(f"WARNING: skipping mailbox {user} (listed in --skip-users)", file=sys.stderr)
                continue
            uid_validities = None
            sync_cursors = None
            unsafe_uids = None
            if manifest is not None:
                entry = manifest.get(user.lower())
                if not isinstance(entry, dict):
                    skipped += 1
                    print(f"WARNING: skipping unverified mailbox {user} (missing from manifest)", file=sys.stderr)
                    continue
                uid_validities = entry.get("uid_validities") if isinstance(entry.get("uid_validities"), dict) else {}
                sync_cursors = entry.get("sync_cursors") if isinstance(entry.get("sync_cursors"), dict) else {}
                unsafe_uids = entry.get("unsafe_uids") if isinstance(entry.get("unsafe_uids"), dict) else {}
            user_password = passwords_map.get(user.lower()) or default_password
            if not user_password:
                failed += 1
                print(f"{user}: error=missing IMAP password", file=sys.stderr)
                continue
            t0 = time.monotonic()
            try:
                matched, deleted = run_prune(
                    host=host,
                    port=port,
                    sni=sni,
                    user=user,
                    password=user_password,
                    days=args.days,
                    batch_size=args.batch_size,
                    dry_run=args.dry_run,
                    require_uidplus=args.require_uidplus,
                    uid_validities=uid_validities,
                    sync_cursors=sync_cursors,
                    unsafe_uids=unsafe_uids,
                )
            except Exception as exc:
                failed += 1
                elapsed = time.monotonic() - t0
                print(f"{user}: error={exc} elapsed={elapsed:.2f}s", file=sys.stderr)
                continue
            elapsed = time.monotonic() - t0
            total_matched += matched
            total_deleted += deleted
            print(
                f"{user}: matched={matched} deleted={deleted} elapsed={elapsed:.2f}s"
                + (" (dry-run)" if args.dry_run else "")
            )
    finally:
        release_run_lock(lock_fh)

    total_elapsed = time.monotonic() - t_all
    print(
        f"total: matched={total_matched} deleted={total_deleted} elapsed={total_elapsed:.2f}s"
        + (" (dry-run)" if args.dry_run else "")
        + (f" skipped={skipped}" if skipped else "")
        + (f" failed={failed}" if failed else "")
    )
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
import asyncio
import os
import re
import secrets
import sqlite3
import string
import threading
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable

try:
    import psycopg
    from psycopg.rows import dict_row
    from psycopg_pool import AsyncConnectionPool
except ImportError:  # pragma: no cover - local tests without psycopg installed
    psycopg = None
    dict_row = None
    AsyncConnectionPool = None


def discover_pg_conninfo(socket_dir: str, credentials_file: str) -> str:
    raw_lines = [ln.strip() for ln in Path(credentials_file).read_text(encoding="utf-8").splitlines() if ln.strip()]
    if len(raw_lines) < 3:
        raise RuntimeError(f"unexpected credentials file format: {len(raw_lines)} lines")
    l1, l2, l3 = raw_lines[0], raw_lines[1], raw_lines[2]
    candidates = [(l1, l2, l3), (l2, l1, l3)]
    if len(raw_lines) >= 4:
        l4 = raw_lines[3]
        candidates.extend([(l1, l2, l4), (l2, l1, l4)])

    last_err: Exception | None = None
    for user, dbname, password in candidates:
        conninfo = psycopg.conninfo.make_conninfo(
            host=socket_dir,
            user=user,
            dbname=dbname,
            password=password,
            connect_timeout=5,
        )
        try:
            with psycopg.connect(conninfo) as conn:
                conn.execute("SELECT 1")
            return conninfo
        except Exception as e:
            last_err = e
    raise RuntimeError(f"failed to connect PostgreSQL via Unix socket {socket_dir}: {last_err}")


def create_pg_pool(
    conninfo: str,
    min_size: int | None = None,
    max_size: int | None = None,
) -> "AsyncConnectionPool":
    if min_size is None:
        min_size = int(os.environ.get("PG_POOL_MIN_SIZE", "2"))
    if max_size is None:
        max_size = int(os.environ.get("PG_POOL_MAX_SIZE", "16"))
    if AsyncConnectionPool is None:
        raise RuntimeError("psycopg is required to create the PostgreSQL pool")
    return AsyncConnectionPool(
        conninfo=conninfo,
        min_size=min_size,
        max_size=max_size,
        open=False,
        kwargs={"row_factory": dict_row, "autocommit": False},
    )


_SHORT_CODE_RE = re.compile(r"^[A-Za-z0-9]{8,16}$")


class StagedRelayConflictError(RuntimeError):
    """Raised when a staged Maddy relay address or state conflicts."""


STAGED_RELAY_PROVISIONING_TTL_S = 120


def _normalize_ids(message_ids: int | Iterable[int]) -> list[int]:
    if isinstance(message_ids, int):
        return [int(message_ids)]
    return [int(mid) for mid in message_ids]


class ReadStateStore:
    def __init__(self, db_path: str):
        self.db_path = db_path
        self._lock = threading.Lock()
        self._executor: ThreadPoolExecutor | None = ThreadPoolExecutor(
            max_workers=1, thread_name_prefix="reads-sqlite"
        )
        parent = os.path.dirname(db_path)
        if parent:
            os.makedirs(parent, exist_ok=True)
        self._conn: sqlite3.Connection | None = sqlite3.connect(db_path, check_same_thread=False)
        with self._lock:
            self._conn.execute("PRAGMA journal_mode=WAL;")
            self._conn.execute("PRAGMA synchronous=NORMAL;")
            self._conn.execute("PRAGMA busy_timeout=5000;")
            self._conn.execute("""
                CREATE TABLE IF NOT EXISTS read_messages (
                    alias_id INTEGER NOT NULL,
                    message_id INTEGER NOT NULL,
                    read_at INTEGER NOT NULL,
                    PRIMARY KEY (alias_id, message_id)
                )
            """)
            self._conn.execute("""
                CREATE TABLE IF NOT EXISTS meta (
                    k TEXT PRIMARY KEY,
                    v TEXT NOT NULL
                )
            """)
            self._conn.execute("""
                CREATE TABLE IF NOT EXISTS short_links (
                    code TEXT PRIMARY KEY,
                    alias_id INTEGER NOT NULL,
                    api_key_hash_hex TEXT NOT NULL,
                    created_at INTEGER NOT NULL
                )
            """)
            self._conn.execute("""
                CREATE UNIQUE INDEX IF NOT EXISTS idx_short_links_alias_key
                    ON short_links(alias_id, api_key_hash_hex)
            """)
            self._conn.execute("""
                CREATE TABLE IF NOT EXISTS vault_aliases (
                    alias_id INTEGER PRIMARY KEY,
                    address TEXT NOT NULL,
                    account_id INTEGER NOT NULL,
                    note TEXT NOT NULL DEFAULT '',
                    created_at INTEGER NOT NULL
                )
            """)
            self._conn.execute("""
                CREATE INDEX IF NOT EXISTS idx_vault_aliases_account_id
                    ON vault_aliases (account_id)
            """)
            self._conn.execute("""
                CREATE TABLE IF NOT EXISTS staged_maddy_relays (
                    address TEXT PRIMARY KEY,
                    account_id INTEGER NOT NULL,
                    imap_host TEXT NOT NULL,
                    imap_port INTEGER NOT NULL,
                    password_ciphertext TEXT NOT NULL,
                    created_at INTEGER NOT NULL,
                    version TEXT NOT NULL DEFAULT '',
                    state TEXT NOT NULL DEFAULT 'ready'
                )
            """)
            staged_info = self._conn.execute(
                "PRAGMA table_info(staged_maddy_relays)"
            ).fetchall()
            staged_cols = {str(r[1]).lower(): r for r in staged_info}
            if "version" not in staged_cols:
                self._conn.execute(
                    "ALTER TABLE staged_maddy_relays ADD COLUMN version TEXT NOT NULL DEFAULT ''"
                )
            if "state" not in staged_cols:
                self._conn.execute(
                    "ALTER TABLE staged_maddy_relays ADD COLUMN state TEXT NOT NULL DEFAULT 'ready'"
                )
            # Migrate legacy single-row-per-account table (account_id PRIMARY KEY)
            # to per-address primary key so provisioning a new address never
            # overwrites an existing 'ready' staged relay for the same account.
            # Any legacy duplicate lower(address) rows are quarantined into
            # staged_maddy_relay_conflicts instead of being dropped or guessed.
            acct_col = staged_cols.get("account_id")
            if acct_col is not None and int(acct_col[5] or 0) > 0:
                self._conn.execute("DROP TABLE IF EXISTS staged_maddy_relays_v2")
                self._conn.execute("""
                    CREATE TABLE staged_maddy_relays_v2 (
                        address TEXT PRIMARY KEY,
                        account_id INTEGER NOT NULL,
                        imap_host TEXT NOT NULL,
                        imap_port INTEGER NOT NULL,
                        password_ciphertext TEXT NOT NULL,
                        created_at INTEGER NOT NULL,
                        version TEXT NOT NULL DEFAULT '',
                        state TEXT NOT NULL DEFAULT 'ready'
                    )
                """)
                dup_addrs = [
                    str(r[0])
                    for r in self._conn.execute("""
                        SELECT lower(trim(address))
                        FROM staged_maddy_relays
                        WHERE trim(address) <> ''
                        GROUP BY lower(trim(address))
                        HAVING COUNT(*) > 1
                    """).fetchall()
                ]
                if dup_addrs:
                    migrated_ts = int(datetime.now(timezone.utc).timestamp())
                    self._conn.execute("""
                        CREATE TABLE IF NOT EXISTS staged_maddy_relay_conflicts (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            address TEXT NOT NULL,
                            account_id INTEGER NOT NULL,
                            imap_host TEXT NOT NULL,
                            imap_port INTEGER NOT NULL,
                            password_ciphertext TEXT NOT NULL,
                            created_at INTEGER NOT NULL,
                            version TEXT NOT NULL DEFAULT '',
                            state TEXT NOT NULL DEFAULT 'ready',
                            migrated_at INTEGER NOT NULL
                        )
                    """)
                    placeholders = ",".join("?" for _ in dup_addrs)
                    self._conn.execute(
                        f"""
                        INSERT INTO staged_maddy_relay_conflicts
                            (address, account_id, imap_host, imap_port,
                             password_ciphertext, created_at, version, state, migrated_at)
                        SELECT
                            lower(trim(address)),
                            account_id,
                            imap_host,
                            imap_port,
                            password_ciphertext,
                            created_at,
                            version,
                            state,
                            ?
                        FROM staged_maddy_relays
                        WHERE lower(trim(address)) IN ({placeholders})
                        """,
                        [migrated_ts, *dup_addrs],
                    )
                    self._conn.execute(
                        f"""
                        INSERT INTO staged_maddy_relays_v2
                            (address, account_id, imap_host, imap_port,
                             password_ciphertext, created_at, version, state)
                        SELECT
                            lower(trim(address)),
                            account_id,
                            imap_host,
                            imap_port,
                            password_ciphertext,
                            created_at,
                            version,
                            state
                        FROM staged_maddy_relays
                        WHERE trim(address) <> ''
                          AND lower(trim(address)) NOT IN ({placeholders})
                        """,
                        dup_addrs,
                    )
                else:
                    self._conn.execute("""
                        INSERT INTO staged_maddy_relays_v2
                            (address, account_id, imap_host, imap_port,
                             password_ciphertext, created_at, version, state)
                        SELECT
                            lower(trim(address)),
                            account_id,
                            imap_host,
                            imap_port,
                            password_ciphertext,
                            created_at,
                            version,
                            state
                        FROM staged_maddy_relays
                        WHERE trim(address) <> ''
                    """)
                self._conn.execute("DROP TABLE staged_maddy_relays")
                self._conn.execute(
                    "ALTER TABLE staged_maddy_relays_v2 RENAME TO staged_maddy_relays"
                )
            self._conn.execute("""
                CREATE UNIQUE INDEX IF NOT EXISTS staged_maddy_relays_address_uq
                    ON staged_maddy_relays(lower(address))
            """)
            self._conn.execute("""
                CREATE INDEX IF NOT EXISTS idx_staged_maddy_relays_account_id
                    ON staged_maddy_relays(account_id)
            """)
            self._conn.commit()

    def close(self) -> None:
        with self._lock:
            conn = self._conn
            self._conn = None
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass
        executor = self._executor
        self._executor = None
        if executor is not None:
            executor.shutdown(wait=True)

    def _require_conn(self) -> sqlite3.Connection:
        if self._conn is None:
            raise RuntimeError("ReadStateStore is closed")
        return self._conn

    def is_seeded(self) -> bool:
        with self._lock:
            row = self._require_conn().execute("SELECT v FROM meta WHERE k='seeded'").fetchone()
            return row is not None

    def seed_old_reads(self, pairs: Iterable[tuple[int, int]]) -> None:
        now_ts = int(datetime.now(timezone.utc).timestamp())
        with self._lock:
            conn = self._require_conn()
            try:
                conn.executemany(
                    "INSERT OR IGNORE INTO read_messages (alias_id, message_id, read_at) VALUES (?, ?, ?)",
                    [(int(a), int(m), now_ts) for a, m in pairs],
                )
                conn.execute("INSERT OR REPLACE INTO meta (k, v) VALUES ('seeded', '1')")
                conn.commit()
            except Exception:
                conn.rollback()
                raise

    def get_read_set(self, alias_id: int | None = None) -> set:
        with self._lock:
            conn = self._require_conn()
            if alias_id is None:
                rows = conn.execute("SELECT alias_id, message_id FROM read_messages").fetchall()
                return {(int(a), int(m)) for a, m in rows}
            rows = conn.execute(
                "SELECT message_id FROM read_messages WHERE alias_id = ?",
                (int(alias_id),),
            ).fetchall()
            return {int(m) for (m,) in rows}

    def get_all_read_pairs(self) -> set:
        return self.get_read_set(None)

    def get_read_pairs_for_aliases(self, alias_ids: Iterable[int]) -> set[tuple[int, int]]:
        ids = sorted({int(a) for a in alias_ids})
        if not ids:
            return set()
        result: set[tuple[int, int]] = set()
        with self._lock:
            conn = self._require_conn()
            for start in range(0, len(ids), 500):
                chunk = ids[start:start + 500]
                placeholders = ",".join("?" for _ in chunk)
                rows = conn.execute(
                    f"SELECT alias_id, message_id FROM read_messages "
                    f"WHERE alias_id IN ({placeholders})",
                    chunk,
                ).fetchall()
                result.update((int(a), int(m)) for a, m in rows)
        return result

    def _inbox_flags(
        self, pairs: list[tuple[int, int]]
    ) -> tuple[set[tuple[int, int]], dict[int, tuple[int, str]]]:
        """Probe only the requested deliveries in the read and vault indexes."""
        read: set[tuple[int, int]] = set()
        vault: dict[int, tuple[int, str]] = {}
        # The two placeholders per pair must fit SQLite's historic 999-variable limit.
        batch_size = 400
        with self._lock:
            conn = self._require_conn()
            for start in range(0, len(pairs), batch_size):
                batch = pairs[start:start + batch_size]
                values = ",".join(["(?, ?)"] * len(batch))
                rows = conn.execute(
                    f"""
                    WITH target(alias_id, message_id) AS (VALUES {values})
                    SELECT t.alias_id, t.message_id, r.message_id, v.account_id, v.address
                    FROM target t
                    LEFT JOIN read_messages r
                      ON r.alias_id = t.alias_id AND r.message_id = t.message_id
                    LEFT JOIN vault_aliases v ON v.alias_id = t.alias_id
                    """,
                    [value for pair in batch for value in pair],
                )
                for aid, mid, read_mid, account_id, address in rows:
                    if read_mid is not None:
                        read.add((aid, mid))
                    if account_id is not None:
                        vault[aid] = (account_id, address)
        return read, vault

    def count(self, alias_id: int | None = None) -> int:
        with self._lock:
            conn = self._require_conn()
            if alias_id is None:
                row = conn.execute("SELECT count(*) FROM read_messages").fetchone()
            else:
                row = conn.execute(
                    "SELECT count(*) FROM read_messages WHERE alias_id = ?",
                    (int(alias_id),),
                ).fetchone()
            return int(row[0]) if row else 0

    def mark_read(self, alias_id: int, message_ids: int | Iterable[int]) -> None:
        ids = _normalize_ids(message_ids)
        if not ids:
            return
        now_ts = int(datetime.now(timezone.utc).timestamp())
        with self._lock:
            conn = self._require_conn()
            try:
                conn.executemany(
                    "INSERT OR IGNORE INTO read_messages (alias_id, message_id, read_at) VALUES (?, ?, ?)",
                    [(int(alias_id), mid, now_ts) for mid in ids],
                )
                conn.commit()
            except Exception:
                conn.rollback()
                raise

    def mark_many_read(self, alias_id: int, message_ids: Iterable[int]) -> None:
        self.mark_read(alias_id, message_ids)

    def unmark_read(self, alias_id: int, message_id: int) -> None:
        with self._lock:
            conn = self._require_conn()
            try:
                conn.execute(
                    "DELETE FROM read_messages WHERE alias_id = ? AND message_id = ?",
                    (int(alias_id), int(message_id)),
                )
                conn.commit()
            except Exception:
                conn.rollback()
                raise

    def delete_message(self, alias_id: int, message_id: int) -> None:
        self.unmark_read(alias_id, message_id)

    def delete_messages(self, alias_id: int, message_ids: Iterable[int]) -> None:
        ids = _normalize_ids(message_ids)
        if not ids:
            return
        with self._lock:
            conn = self._require_conn()
            try:
                conn.executemany(
                    "DELETE FROM read_messages WHERE alias_id = ? AND message_id = ?",
                    [(int(alias_id), mid) for mid in ids],
                )
                conn.commit()
            except Exception:
                conn.rollback()
                raise

    def clear_alias(self, alias_id: int) -> None:
        with self._lock:
            conn = self._require_conn()
            try:
                conn.execute("DELETE FROM read_messages WHERE alias_id = ?", (int(alias_id),))
                conn.commit()
            except Exception:
                conn.rollback()
                raise

    def delete_alias(self, alias_id: int) -> None:
        self.clear_alias(alias_id)

    def delete_alias_all_state(self, alias_id: int) -> None:
        aid = int(alias_id)
        with self._lock:
            conn = self._require_conn()
            try:
                conn.execute("DELETE FROM vault_aliases WHERE alias_id = ?", (aid,))
                conn.execute("DELETE FROM short_links WHERE alias_id = ?", (aid,))
                conn.execute("DELETE FROM read_messages WHERE alias_id = ?", (aid,))
                conn.commit()
            except Exception:
                conn.rollback()
                raise

    def get_or_create_short_code(self, alias_id: int, api_key_hash: bytes) -> str:
        aid = int(alias_id)
        key_hex = bytes(api_key_hash).hex()
        alphabet = string.ascii_letters + string.digits
        with self._lock:
            conn = self._require_conn()
            try:
                row = conn.execute(
                    "SELECT code FROM short_links WHERE alias_id = ? AND api_key_hash_hex = ?",
                    (aid, key_hex),
                ).fetchone()
                if row is not None:
                    return str(row[0])
                now_ts = int(datetime.now(timezone.utc).timestamp())
                for _ in range(8):
                    code = "".join(secrets.choice(alphabet) for _ in range(10))
                    try:
                        conn.execute(
                            "INSERT INTO short_links (code, alias_id, api_key_hash_hex, created_at) "
                            "VALUES (?, ?, ?, ?)",
                            (code, aid, key_hex, now_ts),
                        )
                        conn.commit()
                        return code
                    except sqlite3.IntegrityError:
                        conn.rollback()
                        row = conn.execute(
                            "SELECT code FROM short_links WHERE alias_id = ? AND api_key_hash_hex = ?",
                            (aid, key_hex),
                        ).fetchone()
                        if row is not None:
                            return str(row[0])
                        continue
                raise RuntimeError("failed to allocate short link code")
            except Exception:
                conn.rollback()
                raise

    def get_or_create_short_codes_batch(
        self, items: Iterable[tuple[int, bytes]]
    ) -> dict[int, str]:
        pairs: dict[int, str] = {}
        for alias_id, api_key_hash in items:
            pairs[int(alias_id)] = bytes(api_key_hash).hex()
        if not pairs:
            return {}
        alphabet = string.ascii_letters + string.digits
        now_ts = int(datetime.now(timezone.utc).timestamp())
        with self._lock:
            conn = self._require_conn()
            try:
                result: dict[int, str] = {}
                pair_items = list(pairs.items())
                for start in range(0, len(pair_items), 500):
                    chunk = pair_items[start:start + 500]
                    values_sql = ",".join("(?,?)" for _ in chunk)
                    params: list[Any] = []
                    for aid, key_hex in chunk:
                        params.extend([aid, key_hex])
                    rows = conn.execute(
                        "SELECT alias_id, api_key_hash_hex, code FROM short_links "
                        f"WHERE (alias_id, api_key_hash_hex) IN (VALUES {values_sql})",
                        params,
                    ).fetchall()
                    for aid, _kh, code in rows:
                        result[int(aid)] = str(code)
                for aid, key_hex in pair_items:
                    if aid in result:
                        continue
                    inserted = False
                    for _ in range(8):
                        code = "".join(secrets.choice(alphabet) for _ in range(10))
                        conn.execute("SAVEPOINT sp_short_code")
                        try:
                            conn.execute(
                                "INSERT INTO short_links (code, alias_id, api_key_hash_hex, created_at) "
                                "VALUES (?, ?, ?, ?)",
                                (code, aid, key_hex, now_ts),
                            )
                            conn.execute("RELEASE SAVEPOINT sp_short_code")
                            result[aid] = code
                            inserted = True
                            break
                        except sqlite3.IntegrityError:
                            conn.execute("ROLLBACK TO SAVEPOINT sp_short_code")
                            conn.execute("RELEASE SAVEPOINT sp_short_code")
                            row = conn.execute(
                                "SELECT code FROM short_links "
                                "WHERE alias_id = ? AND api_key_hash_hex = ?",
                                (aid, key_hex),
                            ).fetchone()
                            if row is not None:
                                result[aid] = str(row[0])
                                inserted = True
                                break
                            continue
                    if not inserted:
                        raise RuntimeError("failed to allocate short link code")
                conn.commit()
                return result
            except Exception:
                conn.rollback()
                raise

    def get_short_link(self, code: str) -> dict[str, Any] | None:
        if not isinstance(code, str) or not _SHORT_CODE_RE.fullmatch(code):
            return None
        with self._lock:
            conn = self._require_conn()
            row = conn.execute(
                "SELECT code, alias_id, api_key_hash_hex, created_at FROM short_links WHERE code = ?",
                (code,),
            ).fetchone()
        if row is None:
            return None
        return {
            "code": str(row[0]),
            "alias_id": int(row[1]),
            "api_key_hash_hex": str(row[2]),
            "created_at": int(row[3]),
        }

    def delete_short_links_for_alias(self, alias_id: int) -> int:
        with self._lock:
            conn = self._require_conn()
            try:
                cur = conn.execute(
                    "DELETE FROM short_links WHERE alias_id = ?",
                    (int(alias_id),),
                )
                conn.commit()
                return int(cur.rowcount or 0)
            except Exception:
                conn.rollback()
                raise

    def delete_short_code(self, code: str) -> int:
        if not isinstance(code, str) or not _SHORT_CODE_RE.fullmatch(code):
            return 0
        with self._lock:
            conn = self._require_conn()
            try:
                cur = conn.execute("DELETE FROM short_links WHERE code = ?", (code,))
                conn.commit()
                return int(cur.rowcount or 0)
            except Exception:
                conn.rollback()
                raise

    def prune_orphan_records(self, valid_alias_hashes: dict[int, str]) -> dict[str, int]:
        """Remove short_links & read_messages for deleted aliases or rotated API keys."""
        valid = {int(k): str(v) for k, v in valid_alias_hashes.items()}
        with self._lock:
            conn = self._require_conn()
            try:
                stale_codes = [
                    str(code)
                    for code, aid, key_hex in conn.execute(
                        "SELECT code, alias_id, api_key_hash_hex FROM short_links"
                    ).fetchall()
                    if int(aid) not in valid or valid[int(aid)] != str(key_hex)
                ]
                deleted_short = 0
                if stale_codes:
                    cur = conn.executemany(
                        "DELETE FROM short_links WHERE code = ?",
                        [(c,) for c in stale_codes],
                    )
                    deleted_short = int(cur.rowcount or 0)

                stale_read_aliases = [
                    int(aid)
                    for (aid,) in conn.execute(
                        "SELECT DISTINCT alias_id FROM read_messages"
                    ).fetchall()
                    if int(aid) not in valid
                ]
                deleted_reads = 0
                if stale_read_aliases:
                    cur2 = conn.executemany(
                        "DELETE FROM read_messages WHERE alias_id = ?",
                        [(aid,) for aid in stale_read_aliases],
                    )
                    deleted_reads = int(cur2.rowcount or 0)

                if stale_codes or stale_read_aliases:
                    conn.commit()
                return {
                    "deleted_short_links": deleted_short,
                    "deleted_read_rows": deleted_reads,
                }
            except Exception:
                conn.rollback()
                raise

    def list_short_link_candidates(self, limit: int = 5000) -> list[tuple[str, int, str]]:
        with self._lock:
            conn = self._require_conn()
            rows = conn.execute(
                "SELECT code, alias_id, api_key_hash_hex FROM short_links LIMIT ?",
                (int(limit),),
            ).fetchall()
        return [(str(code), int(aid), str(kh)) for code, aid, kh in rows]

    def list_read_alias_ids(self, limit: int = 5000) -> list[int]:
        with self._lock:
            conn = self._require_conn()
            rows = conn.execute(
                "SELECT DISTINCT alias_id FROM read_messages LIMIT ?",
                (int(limit),),
            ).fetchall()
        return [int(aid) for (aid,) in rows]

    def list_short_link_candidates_after(
        self, after_code: str = "", limit: int = 2000
    ) -> list[tuple[str, int, str]]:
        with self._lock:
            conn = self._require_conn()
            rows = conn.execute(
                "SELECT code, alias_id, api_key_hash_hex FROM short_links "
                "WHERE code > ? ORDER BY code LIMIT ?",
                (str(after_code), int(limit)),
            ).fetchall()
        return [(str(code), int(aid), str(kh)) for code, aid, kh in rows]

    def list_read_pairs_after(
        self,
        after_alias_id: int = 0,
        after_message_id: int = 0,
        limit: int = 2000,
    ) -> list[tuple[int, int]]:
        with self._lock:
            conn = self._require_conn()
            rows = conn.execute(
                "SELECT alias_id, message_id FROM read_messages "
                "WHERE (alias_id > ?) OR (alias_id = ? AND message_id > ?) "
                "ORDER BY alias_id, message_id LIMIT ?",
                (
                    int(after_alias_id),
                    int(after_alias_id),
                    int(after_message_id),
                    int(limit),
                ),
            ).fetchall()
        return [(int(a), int(m)) for a, m in rows]

    def delete_stale_short_links_exact(
        self, stale_rows: Iterable[tuple[str, int, str]]
    ) -> int:
        rows = [(str(code), int(aid), str(kh)) for code, aid, kh in stale_rows]
        if not rows:
            return 0
        with self._lock:
            conn = self._require_conn()
            try:
                deleted = 0
                for row in rows:
                    cur = conn.execute(
                        "DELETE FROM short_links "
                        "WHERE code = ? AND alias_id = ? AND api_key_hash_hex = ?",
                        row,
                    )
                    deleted += int(cur.rowcount or 0)
                conn.commit()
                return deleted
            except Exception:
                conn.rollback()
                raise

    def delete_orphan_read_pairs_exact(
        self, pairs: Iterable[tuple[int, int]]
    ) -> int:
        rows = sorted({(int(a), int(m)) for a, m in pairs})
        if not rows:
            return 0
        with self._lock:
            conn = self._require_conn()
            try:
                deleted = 0
                for alias_id, message_id in rows:
                    cur = conn.execute(
                        "DELETE FROM read_messages WHERE alias_id = ? AND message_id = ?",
                        (alias_id, message_id),
                    )
                    deleted += int(cur.rowcount or 0)
                conn.commit()
                return deleted
            except Exception:
                conn.rollback()
                raise

    def delete_orphan_read_aliases(self, alias_ids: Iterable[int]) -> int:
        ids = sorted({int(a) for a in alias_ids})
        if not ids:
            return 0
        with self._lock:
            conn = self._require_conn()
            try:
                deleted = 0
                for aid in ids:
                    cur = conn.execute(
                        "DELETE FROM read_messages WHERE alias_id = ?", (aid,)
                    )
                    deleted += int(cur.rowcount or 0)
                conn.commit()
                return deleted
            except Exception:
                conn.rollback()
                raise

    @staticmethod
    def _vault_row(row) -> dict[str, Any] | None:
        if row is None:
            return None
        return {
            "alias_id": int(row[0]),
            "address": str(row[1]),
            "account_id": int(row[2]),
            "note": str(row[3]),
            "created_at": int(row[4]),
        }

    def add_vault_alias(
        self, alias_id: int, address: str, account_id: int, note: str = ""
    ) -> dict[str, Any]:
        aid = int(alias_id)
        addr = str(address or "").strip().lower()
        acc = int(account_id)
        clean_note = str(note or "").strip()[:200]
        now_ts = int(datetime.now(timezone.utc).timestamp())
        with self._lock:
            conn = self._require_conn()
            try:
                conn.execute(
                    "INSERT INTO vault_aliases (alias_id, address, account_id, note, created_at) "
                    "VALUES (?, ?, ?, ?, ?) "
                    "ON CONFLICT(alias_id) DO UPDATE SET "
                    "address=excluded.address, account_id=excluded.account_id, "
                    "note=CASE WHEN excluded.note != '' THEN excluded.note ELSE vault_aliases.note END",
                    (aid, addr, acc, clean_note, now_ts),
                )
                conn.commit()
                row = conn.execute(
                    "SELECT alias_id, address, account_id, note, created_at "
                    "FROM vault_aliases WHERE alias_id = ?",
                    (aid,),
                ).fetchone()
            except Exception:
                conn.rollback()
                raise
        result = self._vault_row(row)
        assert result is not None
        return result

    def update_vault_note(self, alias_id: int, note: str) -> dict[str, Any] | None:
        aid = int(alias_id)
        clean_note = str(note or "").strip()[:200]
        with self._lock:
            conn = self._require_conn()
            try:
                cur = conn.execute(
                    "UPDATE vault_aliases SET note = ? WHERE alias_id = ?",
                    (clean_note, aid),
                )
                if not cur.rowcount:
                    conn.rollback()
                    return None
                conn.commit()
                row = conn.execute(
                    "SELECT alias_id, address, account_id, note, created_at "
                    "FROM vault_aliases WHERE alias_id = ?",
                    (aid,),
                ).fetchone()
            except Exception:
                conn.rollback()
                raise
        return self._vault_row(row)

    def remove_vault_alias(self, alias_id: int) -> bool:
        aid = int(alias_id)
        with self._lock:
            conn = self._require_conn()
            try:
                cur = conn.execute("DELETE FROM vault_aliases WHERE alias_id = ?", (aid,))
                conn.commit()
                return int(cur.rowcount or 0) > 0
            except Exception:
                conn.rollback()
                raise

    def is_vaulted(self, alias_id: int) -> bool:
        with self._lock:
            conn = self._require_conn()
            row = conn.execute(
                "SELECT 1 FROM vault_aliases WHERE alias_id = ?", (int(alias_id),)
            ).fetchone()
        return row is not None

    def get_vault_alias(self, alias_id: int) -> dict[str, Any] | None:
        with self._lock:
            conn = self._require_conn()
            row = conn.execute(
                "SELECT alias_id, address, account_id, note, created_at "
                "FROM vault_aliases WHERE alias_id = ?",
                (int(alias_id),),
            ).fetchone()
        return self._vault_row(row)

    def get_vault_alias_ids(self, account_id: int | None = None) -> set[int]:
        with self._lock:
            conn = self._require_conn()
            if account_id is None:
                rows = conn.execute("SELECT alias_id FROM vault_aliases").fetchall()
            else:
                rows = conn.execute(
                    "SELECT alias_id FROM vault_aliases WHERE account_id = ?",
                    (int(account_id),),
                ).fetchall()
        return {int(aid) for (aid,) in rows}

    def list_vault_aliases(self, account_id: int | None = None) -> list[dict[str, Any]]:
        with self._lock:
            conn = self._require_conn()
            if account_id is None:
                rows = conn.execute(
                    "SELECT alias_id, address, account_id, note, created_at "
                    "FROM vault_aliases ORDER BY created_at DESC, alias_id DESC"
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT alias_id, address, account_id, note, created_at "
                    "FROM vault_aliases WHERE account_id = ? "
                    "ORDER BY created_at DESC, alias_id DESC",
                    (int(account_id),),
                ).fetchall()
        return [self._vault_row(r) for r in rows if r is not None]

    def list_vault_alias_ids_after(self, after_alias_id: int, limit: int) -> list[int]:
        with self._lock:
            conn = self._require_conn()
            rows = conn.execute(
                "SELECT alias_id FROM vault_aliases WHERE alias_id > ? "
                "ORDER BY alias_id LIMIT ?",
                (int(after_alias_id), int(limit)),
            ).fetchall()
        return [int(aid) for (aid,) in rows]

    def delete_orphan_vault_aliases_exact(self, alias_ids: Iterable[int]) -> int:
        ids = sorted({int(a) for a in alias_ids})
        if not ids:
            return 0
        with self._lock:
            conn = self._require_conn()
            try:
                deleted = 0
                for aid in ids:
                    cur = conn.execute(
                        "DELETE FROM vault_aliases WHERE alias_id = ?", (aid,)
                    )
                    deleted += int(cur.rowcount or 0)
                conn.commit()
                return deleted
            except Exception:
                conn.rollback()
                raise

    @staticmethod
    def _staged_maddy_relay_row(row) -> dict[str, Any] | None:
        if row is None:
            return None
        return {
            "account_id": int(row[0]),
            "address": str(row[1]),
            "imap_host": str(row[2]),
            "imap_port": int(row[3]),
            "password_ciphertext": str(row[4]),
            "created_at": int(row[5]),
            "version": str(row[6] or ""),
            "state": str(row[7] or "ready"),
        }

    def reserve_staged_maddy_relay(
        self,
        account_id: int,
        address: str,
        imap_host: str,
        imap_port: int,
        version: str | None = None,
    ) -> tuple[dict[str, Any], bool]:
        """Atomically reserve (account_id, address) in state='provisioning'.

        Returns (row, reused_ready):
        - reused_ready=True when this same account already has a 'ready' staged
          record for the exact same address (never resets password).
        - Raises StagedRelayConflictError if another account holds `address` or
          this account already has an in-flight 'provisioning' record.
        """
        acc = int(account_id)
        addr = str(address or "").strip().lower()
        host = str(imap_host or "").strip().lower()
        port = int(imap_port)
        if not addr or "@" not in addr:
            raise ValueError("invalid staged relay address")
        if not host:
            raise ValueError("invalid staged relay imap_host")
        if port < 1 or port > 65535:
            raise ValueError("invalid staged relay imap_port")
        ver = str(version or "").strip() or secrets.token_hex(16)
        now_ts = int(datetime.now(timezone.utc).timestamp())
        stale_before = now_ts - STAGED_RELAY_PROVISIONING_TTL_S
        with self._lock:
            conn = self._require_conn()
            try:
                # Reclaim stale in-flight provisioning reservations left by crashed/timed-out requests.
                conn.execute(
                    "DELETE FROM staged_maddy_relays "
                    "WHERE state = 'provisioning' AND created_at < ?",
                    (stale_before,),
                )
                inflight_row = conn.execute(
                    "SELECT account_id, address, imap_host, imap_port, password_ciphertext, "
                    "created_at, version, state "
                    "FROM staged_maddy_relays "
                    "WHERE account_id = ? AND state = 'provisioning' LIMIT 1",
                    (acc,),
                ).fetchone()
                if inflight_row is not None:
                    conn.commit()
                    raise StagedRelayConflictError(
                        "maddy relay provisioning already in progress for account"
                    )

                existing_addr_row = conn.execute(
                    "SELECT account_id, address, imap_host, imap_port, password_ciphertext, "
                    "created_at, version, state "
                    "FROM staged_maddy_relays WHERE lower(address) = ? LIMIT 1",
                    (addr,),
                ).fetchone()
                existing = self._staged_maddy_relay_row(existing_addr_row)
                if existing is not None:
                    if existing["account_id"] != acc:
                        conn.commit()
                        raise StagedRelayConflictError(
                            "address is already staged for another account"
                        )
                    if (
                        existing["state"] == "ready"
                        and existing["password_ciphertext"].startswith("v1.")
                    ):
                        conn.commit()
                        return existing, True
                    conn.commit()
                    raise StagedRelayConflictError(
                        "maddy relay provisioning already in progress for account"
                    )
                try:
                    conn.execute(
                        "INSERT INTO staged_maddy_relays "
                        "(account_id, address, imap_host, imap_port, password_ciphertext, "
                        "created_at, version, state) "
                        "VALUES (?, ?, ?, ?, '', ?, ?, 'provisioning')",
                        (acc, addr, host, port, now_ts, ver),
                    )
                except sqlite3.IntegrityError as exc:
                    conn.rollback()
                    raise StagedRelayConflictError(
                        "address is already staged for another account"
                    ) from exc
                conn.commit()
                row = conn.execute(
                    "SELECT account_id, address, imap_host, imap_port, password_ciphertext, "
                    "created_at, version, state "
                    "FROM staged_maddy_relays WHERE account_id = ? AND lower(address) = ?",
                    (acc, addr),
                ).fetchone()
            except Exception:
                try:
                    conn.rollback()
                except Exception:
                    pass
                raise
        result = self._staged_maddy_relay_row(row)
        assert result is not None
        return result, False

    def complete_staged_maddy_relay(
        self,
        account_id: int,
        address: str,
        imap_host: str,
        imap_port: int,
        password_ciphertext: str,
        version: str,
    ) -> dict[str, Any]:
        acc = int(account_id)
        addr = str(address or "").strip().lower()
        host = str(imap_host or "").strip().lower()
        port = int(imap_port)
        ct = str(password_ciphertext or "")
        ver = str(version or "").strip()
        if not addr or "@" not in addr:
            raise ValueError("invalid staged relay address")
        if not host:
            raise ValueError("invalid staged relay imap_host")
        if port < 1 or port > 65535:
            raise ValueError("invalid staged relay imap_port")
        if not ct.startswith("v1."):
            raise ValueError("staged relay password must be encrypted ciphertext (v1.*)")
        if not ver:
            raise ValueError("staged relay version is required")
        now_ts = int(datetime.now(timezone.utc).timestamp())
        with self._lock:
            conn = self._require_conn()
            try:
                try:
                    cur = conn.execute(
                        "UPDATE staged_maddy_relays "
                        "SET address = ?, imap_host = ?, imap_port = ?, "
                        "password_ciphertext = ?, created_at = ?, state = 'ready' "
                        "WHERE account_id = ? AND version = ?",
                        (addr, host, port, ct, now_ts, acc, ver),
                    )
                except sqlite3.IntegrityError as exc:
                    conn.rollback()
                    raise StagedRelayConflictError(
                        "address is already staged for another account"
                    ) from exc
                if not cur.rowcount:
                    conn.rollback()
                    raise StagedRelayConflictError(
                        "staged relay reservation missing or superseded"
                    )
                conn.commit()
                row = conn.execute(
                    "SELECT account_id, address, imap_host, imap_port, password_ciphertext, "
                    "created_at, version, state "
                    "FROM staged_maddy_relays WHERE account_id = ? AND version = ?",
                    (acc, ver),
                ).fetchone()
            except Exception:
                try:
                    conn.rollback()
                except Exception:
                    pass
                raise
        result = self._staged_maddy_relay_row(row)
        assert result is not None
        return result

    def save_staged_maddy_relay(
        self,
        account_id: int,
        address: str,
        imap_host: str,
        imap_port: int,
        password_ciphertext: str,
        version: str = "",
        state: str = "ready",
    ) -> dict[str, Any]:
        acc = int(account_id)
        addr = str(address or "").strip().lower()
        host = str(imap_host or "").strip().lower()
        port = int(imap_port)
        ct = str(password_ciphertext or "")
        ver = str(version or "").strip() or secrets.token_hex(16)
        st = str(state or "ready").strip().lower()
        if not addr or "@" not in addr:
            raise ValueError("invalid staged relay address")
        if not host:
            raise ValueError("invalid staged relay imap_host")
        if port < 1 or port > 65535:
            raise ValueError("invalid staged relay imap_port")
        if st not in ("provisioning", "ready"):
            raise ValueError("invalid staged relay state")
        if st == "ready" and not ct.startswith("v1."):
            raise ValueError("staged relay password must be encrypted ciphertext (v1.*)")
        now_ts = int(datetime.now(timezone.utc).timestamp())
        with self._lock:
            conn = self._require_conn()
            try:
                holder = conn.execute(
                    "SELECT account_id FROM staged_maddy_relays WHERE lower(address) = ? LIMIT 1",
                    (addr,),
                ).fetchone()
                if holder is not None and int(holder[0]) != acc:
                    raise StagedRelayConflictError(
                        "address is already staged for another account"
                    )
                try:
                    conn.execute(
                        "INSERT INTO staged_maddy_relays "
                        "(account_id, address, imap_host, imap_port, password_ciphertext, "
                        "created_at, version, state) "
                        "VALUES (?, ?, ?, ?, ?, ?, ?, ?) "
                        "ON CONFLICT(address) DO UPDATE SET "
                        "account_id=excluded.account_id, imap_host=excluded.imap_host, "
                        "imap_port=excluded.imap_port, "
                        "password_ciphertext=excluded.password_ciphertext, "
                        "created_at=excluded.created_at, "
                        "version=excluded.version, "
                        "state=excluded.state",
                        (acc, addr, host, port, ct, now_ts, ver, st),
                    )
                except sqlite3.IntegrityError as exc:
                    conn.rollback()
                    raise StagedRelayConflictError(
                        "address is already staged for another account"
                    ) from exc
                conn.commit()
                row = conn.execute(
                    "SELECT account_id, address, imap_host, imap_port, password_ciphertext, "
                    "created_at, version, state "
                    "FROM staged_maddy_relays WHERE account_id = ? AND lower(address) = ?",
                    (acc, addr),
                ).fetchone()
            except Exception:
                try:
                    conn.rollback()
                except Exception:
                    pass
                raise
        result = self._staged_maddy_relay_row(row)
        assert result is not None
        return result

    def get_staged_maddy_relay(
        self,
        account_id: int,
        *,
        address: str | None = None,
    ) -> dict[str, Any] | None:
        addr = str(address or "").strip().lower() if address is not None else ""
        with self._lock:
            conn = self._require_conn()
            if addr:
                row = conn.execute(
                    "SELECT account_id, address, imap_host, imap_port, password_ciphertext, "
                    "created_at, version, state "
                    "FROM staged_maddy_relays WHERE account_id = ? AND lower(address) = ? LIMIT 1",
                    (int(account_id), addr),
                ).fetchone()
            else:
                row = conn.execute(
                    "SELECT account_id, address, imap_host, imap_port, password_ciphertext, "
                    "created_at, version, state "
                    "FROM staged_maddy_relays WHERE account_id = ? "
                    "ORDER BY CASE WHEN state = 'ready' THEN 0 ELSE 1 END, created_at DESC, rowid DESC "
                    "LIMIT 1",
                    (int(account_id),),
                ).fetchone()
        return self._staged_maddy_relay_row(row)

    def get_staged_maddy_relay_by_address(self, address: str) -> dict[str, Any] | None:
        addr = str(address or "").strip().lower()
        if not addr:
            return None
        with self._lock:
            conn = self._require_conn()
            row = conn.execute(
                "SELECT account_id, address, imap_host, imap_port, password_ciphertext, "
                "created_at, version, state "
                "FROM staged_maddy_relays WHERE lower(address) = ? LIMIT 1",
                (addr,),
            ).fetchone()
        return self._staged_maddy_relay_row(row)

    def delete_staged_maddy_relay(
        self,
        account_id: int,
        *,
        address: str | None = None,
        version: str | None = None,
        state: str | None = None,
    ) -> bool:
        with self._lock:
            conn = self._require_conn()
            try:
                sql = "DELETE FROM staged_maddy_relays WHERE account_id = ?"
                params: list[Any] = [int(account_id)]
                if address is not None and str(address).strip():
                    sql += " AND lower(address) = ?"
                    params.append(str(address).strip().lower())
                if version is not None:
                    sql += " AND version = ?"
                    params.append(str(version))
                if state is not None:
                    sql += " AND state = ?"
                    params.append(str(state))
                cur = conn.execute(sql, params)
                conn.commit()
                return int(cur.rowcount or 0) > 0
            except Exception:
                conn.rollback()
                raise

    async def areserve_staged_maddy_relay(
        self,
        account_id: int,
        address: str,
        imap_host: str,
        imap_port: int,
        version: str | None = None,
    ) -> tuple[dict[str, Any], bool]:
        return await self._run_async(
            self.reserve_staged_maddy_relay,
            int(account_id),
            str(address),
            str(imap_host),
            int(imap_port),
            version,
        )

    async def acomplete_staged_maddy_relay(
        self,
        account_id: int,
        address: str,
        imap_host: str,
        imap_port: int,
        password_ciphertext: str,
        version: str,
    ) -> dict[str, Any]:
        return await self._run_async(
            self.complete_staged_maddy_relay,
            int(account_id),
            str(address),
            str(imap_host),
            int(imap_port),
            str(password_ciphertext),
            str(version),
        )

    async def asave_staged_maddy_relay(
        self,
        account_id: int,
        address: str,
        imap_host: str,
        imap_port: int,
        password_ciphertext: str,
        version: str = "",
        state: str = "ready",
    ) -> dict[str, Any]:
        return await self._run_async(
            self.save_staged_maddy_relay,
            int(account_id),
            str(address),
            str(imap_host),
            int(imap_port),
            str(password_ciphertext),
            str(version),
            str(state),
        )

    async def aget_staged_maddy_relay(
        self, account_id: int, *, address: str | None = None
    ) -> dict[str, Any] | None:
        def _do() -> dict[str, Any] | None:
            return self.get_staged_maddy_relay(int(account_id), address=address)

        return await self._run_async(_do)

    async def aget_staged_maddy_relay_by_address(
        self, address: str
    ) -> dict[str, Any] | None:
        return await self._run_async(
            self.get_staged_maddy_relay_by_address, str(address)
        )

    async def adelete_staged_maddy_relay(
        self,
        account_id: int,
        *,
        address: str | None = None,
        version: str | None = None,
        state: str | None = None,
    ) -> bool:
        def _do() -> bool:
            return self.delete_staged_maddy_relay(
                int(account_id), address=address, version=version, state=state
            )

        return await self._run_async(_do)

    def _run_async(self, fn, *args):
        executor = self._executor
        if executor is None:
            raise RuntimeError("ReadStateStore is closed")
        loop = asyncio.get_running_loop()
        return loop.run_in_executor(executor, fn, *args)

    async def ais_seeded(self) -> bool:
        return await self._run_async(self.is_seeded)

    async def aget_read_set(self, alias_id: int | None = None) -> set:
        return await self._run_async(self.get_read_set, alias_id)

    async def aget_all_read_pairs(self) -> set:
        return await self._run_async(self.get_all_read_pairs)

    async def aget_read_pairs_for_aliases(
        self, alias_ids: Iterable[int]
    ) -> set[tuple[int, int]]:
        return await self._run_async(
            self.get_read_pairs_for_aliases, list(alias_ids)
        )

    async def ainbox_flags(
        self, pairs: Iterable[tuple[int, int]]
    ) -> tuple[set[tuple[int, int]], dict[int, tuple[int, str]]]:
        return await self._run_async(
            self._inbox_flags, [(int(aid), int(mid)) for aid, mid in pairs]
        )

    async def amark_read(self, alias_id: int, message_ids: int | Iterable[int]) -> None:
        await self._run_async(self.mark_read, alias_id, _normalize_ids(message_ids))

    async def amark_many_read(self, alias_id: int, message_ids: Iterable[int]) -> None:
        await self._run_async(self.mark_many_read, alias_id, _normalize_ids(message_ids))

    async def aunmark_read(self, alias_id: int, message_id: int) -> None:
        await self._run_async(self.unmark_read, alias_id, message_id)

    async def adelete_message(self, alias_id: int, message_id: int) -> None:
        await self._run_async(self.delete_message, alias_id, message_id)

    async def adelete_messages(self, alias_id: int, message_ids: Iterable[int]) -> None:
        await self._run_async(self.delete_messages, alias_id, _normalize_ids(message_ids))

    async def adelete_alias(self, alias_id: int) -> None:
        await self._run_async(self.delete_alias, alias_id)

    async def adelete_alias_all_state(self, alias_id: int) -> None:
        await self._run_async(self.delete_alias_all_state, int(alias_id))

    async def acount(self, alias_id: int | None = None) -> int:
        return await self._run_async(self.count, alias_id)

    async def abootstrap_from_pairs(self, pairs: Iterable[tuple[int, int]]) -> None:
        await self._run_async(self.seed_old_reads, list(pairs))

    async def aget_or_create_short_code(self, alias_id: int, api_key_hash: bytes) -> str:
        return await self._run_async(self.get_or_create_short_code, alias_id, bytes(api_key_hash))

    async def aget_or_create_short_codes_batch(
        self, items: Iterable[tuple[int, bytes]]
    ) -> dict[int, str]:
        return await self._run_async(
            self.get_or_create_short_codes_batch,
            [(int(a), bytes(k)) for a, k in items],
        )

    async def aget_short_link(self, code: str) -> dict[str, Any] | None:
        return await self._run_async(self.get_short_link, code)

    async def adelete_short_links_for_alias(self, alias_id: int) -> int:
        return await self._run_async(self.delete_short_links_for_alias, alias_id)

    async def adelete_short_code(self, code: str) -> int:
        return await self._run_async(self.delete_short_code, code)

    async def aprune_orphan_records(self, valid_alias_hashes: dict[int, str]) -> dict[str, int]:
        return await self._run_async(self.prune_orphan_records, dict(valid_alias_hashes))

    async def alist_short_link_candidates(self, limit: int = 5000) -> list[tuple[str, int, str]]:
        return await self._run_async(self.list_short_link_candidates, int(limit))

    async def alist_read_alias_ids(self, limit: int = 5000) -> list[int]:
        return await self._run_async(self.list_read_alias_ids, int(limit))

    async def adelete_stale_short_links_exact(
        self, stale_rows: Iterable[tuple[str, int, str]]
    ) -> int:
        return await self._run_async(
            self.delete_stale_short_links_exact, list(stale_rows)
        )

    async def alist_short_link_candidates_after(
        self, after_code: str = "", limit: int = 2000
    ) -> list[tuple[str, int, str]]:
        return await self._run_async(
            self.list_short_link_candidates_after, str(after_code), int(limit)
        )

    async def alist_read_pairs_after(
        self,
        after_alias_id: int = 0,
        after_message_id: int = 0,
        limit: int = 2000,
    ) -> list[tuple[int, int]]:
        return await self._run_async(
            self.list_read_pairs_after,
            int(after_alias_id),
            int(after_message_id),
            int(limit),
        )

    async def adelete_orphan_read_pairs_exact(
        self, pairs: Iterable[tuple[int, int]]
    ) -> int:
        return await self._run_async(
            self.delete_orphan_read_pairs_exact, list(pairs)
        )

    async def adelete_orphan_read_aliases(self, alias_ids: Iterable[int]) -> int:
        return await self._run_async(self.delete_orphan_read_aliases, list(alias_ids))

    async def aadd_vault_alias(
        self, alias_id: int, address: str, account_id: int, note: str = ""
    ) -> dict[str, Any]:
        return await self._run_async(
            self.add_vault_alias, int(alias_id), str(address), int(account_id), str(note)
        )

    async def aupdate_vault_note(self, alias_id: int, note: str) -> dict[str, Any] | None:
        return await self._run_async(self.update_vault_note, int(alias_id), str(note))

    async def aremove_vault_alias(self, alias_id: int) -> bool:
        return await self._run_async(self.remove_vault_alias, int(alias_id))

    async def ais_vaulted(self, alias_id: int) -> bool:
        return await self._run_async(self.is_vaulted, int(alias_id))

    async def aget_vault_alias(self, alias_id: int) -> dict[str, Any] | None:
        return await self._run_async(self.get_vault_alias, int(alias_id))

    async def aget_vault_alias_ids(self, account_id: int | None = None) -> set[int]:
        return await self._run_async(self.get_vault_alias_ids, account_id)

    async def alist_vault_aliases(self, account_id: int | None = None) -> list[dict[str, Any]]:
        return await self._run_async(self.list_vault_aliases, account_id)

    async def alist_vault_alias_ids_after(
        self, after_alias_id: int, limit: int
    ) -> list[int]:
        return await self._run_async(
            self.list_vault_alias_ids_after, int(after_alias_id), int(limit)
        )

    async def adelete_orphan_vault_aliases_exact(
        self, alias_ids: Iterable[int]
    ) -> int:
        return await self._run_async(
            self.delete_orphan_vault_aliases_exact, list(alias_ids)
        )

    def get_read_counts_by_alias(
        self, alias_ids: Iterable[int] | None = None
    ) -> dict[int, int]:
        if alias_ids is None:
            with self._lock:
                conn = self._require_conn()
                rows = conn.execute(
                    "SELECT alias_id, COUNT(*) FROM read_messages GROUP BY alias_id"
                ).fetchall()
            return {int(a): int(c) for a, c in rows if int(c) > 0}
        ids = sorted({int(a) for a in alias_ids})
        if not ids:
            return {}
        counts: dict[int, int] = {}
        with self._lock:
            conn = self._require_conn()
            for start in range(0, len(ids), 500):
                chunk = ids[start:start + 500]
                placeholders = ",".join("?" for _ in chunk)
                rows = conn.execute(
                    f"SELECT alias_id, COUNT(*) FROM read_messages "
                    f"WHERE alias_id IN ({placeholders}) GROUP BY alias_id",
                    chunk,
                ).fetchall()
                for a, c in rows:
                    cnt = int(c)
                    if cnt > 0:
                        counts[int(a)] = cnt
        return counts

    def list_read_pairs_for_aliases_after(
        self,
        alias_ids: Iterable[int],
        after_alias_id: int | None = None,
        after_message_id: int | None = None,
        limit: int = 5000,
    ) -> list[tuple[int, int]]:
        max_rows = max(1, int(limit))
        ids = sorted({int(a) for a in alias_ids})
        if not ids:
            return []
        if after_alias_id is not None:
            cursor_aid = int(after_alias_id)
            ids = [aid for aid in ids if aid >= cursor_aid]
            if not ids:
                return []
        else:
            cursor_aid = None

        out: list[tuple[int, int]] = []
        with self._lock:
            conn = self._require_conn()
            if cursor_aid is not None and ids[0] == cursor_aid:
                cursor_mid = 0 if after_message_id is None else int(after_message_id)
                rows = conn.execute(
                    "SELECT alias_id, message_id FROM read_messages "
                    "WHERE alias_id = ? AND message_id > ? "
                    "ORDER BY message_id LIMIT ?",
                    (cursor_aid, cursor_mid, max_rows),
                ).fetchall()
                out.extend((int(a), int(m)) for a, m in rows)
                ids = ids[1:]

            for start in range(0, len(ids), 500):
                need = max_rows - len(out)
                if need <= 0:
                    break
                chunk = ids[start:start + 500]
                placeholders = ",".join("?" for _ in chunk)
                rows = conn.execute(
                    f"SELECT alias_id, message_id FROM read_messages "
                    f"WHERE alias_id IN ({placeholders}) "
                    f"ORDER BY alias_id, message_id LIMIT ?",
                    [*chunk, need],
                ).fetchall()
                out.extend((int(a), int(m)) for a, m in rows)
        return out

    def count_read_pairs_by_alias(
        self, pairs: Iterable[tuple[int, int]]
    ) -> dict[int, int]:
        by_alias: dict[int, set[int]] = {}
        for aid, mid in pairs:
            by_alias.setdefault(int(aid), set()).add(int(mid))
        if not by_alias:
            return {}
        counts: dict[int, int] = {}
        with self._lock:
            conn = self._require_conn()
            for aid, mids_set in by_alias.items():
                mids = sorted(mids_set)
                total = 0
                for start in range(0, len(mids), 500):
                    chunk = mids[start:start + 500]
                    placeholders = ",".join("?" for _ in chunk)
                    row = conn.execute(
                        f"SELECT COUNT(*) FROM read_messages "
                        f"WHERE alias_id = ? AND message_id IN ({placeholders})",
                        [aid, *chunk],
                    ).fetchone()
                    total += int(row[0]) if row else 0
                if total > 0:
                    counts[aid] = total
        return counts

    async def aget_read_counts_by_alias(
        self, alias_ids: Iterable[int] | None = None
    ) -> dict[int, int]:
        arg = None if alias_ids is None else list(alias_ids)
        return await self._run_async(self.get_read_counts_by_alias, arg)

    async def alist_read_pairs_for_aliases_after(
        self,
        alias_ids: Iterable[int],
        after_alias_id: int | None = None,
        after_message_id: int | None = None,
        limit: int = 5000,
    ) -> list[tuple[int, int]]:
        return await self._run_async(
            self.list_read_pairs_for_aliases_after,
            list(alias_ids),
            after_alias_id,
            after_message_id,
            int(limit),
        )

    async def acount_read_pairs_by_alias(
        self, pairs: Iterable[tuple[int, int]]
    ) -> dict[int, int]:
        return await self._run_async(
            self.count_read_pairs_by_alias,
            [(int(a), int(m)) for a, m in pairs],
        )

#!/bin/bash
set -euo pipefail
umask 077
set -a
. /opt/uapi-mail-viewer/.env
set +a

ALL_USERS="$(docker exec maddy maddy imap-acct list | tr -d '\r' | awk 'NF' | paste -sd, -)"
if [ -z "$ALL_USERS" ]; then
  echo "No Maddy mailboxes found, skipping prune."
  exit 0
fi

MANIFEST="/tmp/maddy-archive-manifest.$$.json"
PASSWORDS="/tmp/maddy-prune-passwords.$$.json"
BUNDLE="/tmp/maddy-prune-bundle.$$.json"
trap 'rm -f "$MANIFEST" "$PASSWORDS" "$BUNDLE"' EXIT

if ! docker exec -i uapi-mail-viewer python3 - > "$BUNDLE" << 'PY'
import json
import os
import sys

import psycopg
from app.crypto import decrypt_imap_password, load_master_key
from app.db import discover_pg_conninfo

LOCAL_HOSTS = ("mail.example.org", "192.0.2.10", "127.0.0.1")

try:
    conninfo = discover_pg_conninfo(
        os.environ.get("PG_SOCKET_DIR", "/var/run/postgresql"),
        os.environ.get("PG_CREDENTIALS_FILE", "/run/icloud-api-database/credentials"),
    )
    master_key_path = os.environ.get("MASTER_KEY_FILE") or "/app/keys/master.key"
    master_key = load_master_key(master_key_path)

    manifest = {}
    passwords = {}
    with psycopg.connect(conninfo) as conn:
        account_rows = conn.execute(
            """
            SELECT a.id, lower(a.imap_username) AS imap_user, a.password_ciphertext
            FROM accounts a
            WHERE a.enabled = true
              AND a.last_sync_status = 'ok'
              AND a.last_synced_at IS NOT NULL
              AND lower(a.imap_host) = ANY(%s)
            """,
            (list(LOCAL_HOSTS),),
        ).fetchall()
        healthy = {}
        for acct_id, imap_user, pw_ct in account_rows:
            if not imap_user:
                continue
            healthy[imap_user] = acct_id
            if pw_ct:
                try:
                    passwords[imap_user] = decrypt_imap_password(master_key, pw_ct)
                except Exception:
                    pass

        by_account_ok = {}
        by_account_unsafe = {}
        by_account_cursors = {}
        if healthy:
            acct_ids = list(healthy.values())
            for account_id, uid_validity, upstream_uid, content_state in conn.execute(
                """
                SELECT am.account_id, am.uid_validity, am.upstream_uid, am.content_state
                FROM archived_messages am
                WHERE am.account_id = ANY(%s)
                """,
                (acct_ids,),
            ).fetchall():
                uv = str(uid_validity)
                uid_int = int(upstream_uid)
                if content_state in ("failed", "missing"):
                    by_account_unsafe.setdefault(account_id, {}).setdefault(uv, set()).add(uid_int)
                else:
                    by_account_ok.setdefault(account_id, {}).setdefault(uv, set()).add(uid_int)

            for account_id, uid_validity, last_uid in conn.execute(
                """
                SELECT account_id, uid_validity, last_uid
                FROM imap_sync_states
                WHERE account_id = ANY(%s)
                  AND uid_validity > 0
                  AND last_uid > 0
                """,
                (acct_ids,),
            ).fetchall():
                by_account_cursors.setdefault(account_id, {})[str(uid_validity)] = int(last_uid)

        for imap_user, account_id in healthy.items():
            ok_uids = by_account_ok.get(account_id, {})
            unsafe_uids = by_account_unsafe.get(account_id, {})
            cursors = by_account_cursors.get(account_id, {})
            manifest[imap_user] = {
                "uid_validities": {uv: sorted(v) for uv, v in ok_uids.items()},
                "sync_cursors": cursors,
                "unsafe_uids": {uv: sorted(v) for uv, v in unsafe_uids.items()},
            }
except Exception as exc:
    print(f"ERROR: cannot build PostgreSQL archive manifest: {exc}", file=sys.stderr)
    sys.exit(2)

print(json.dumps({"manifest": manifest, "passwords": passwords}))
PY
then
  echo "ERROR: failed to build PostgreSQL archive manifest; skipping prune to avoid deleting unarchived mail." >&2
  exit 1
fi

python3 - "$BUNDLE" "$MANIFEST" "$PASSWORDS" << 'PY'
import json, os, sys
bundle_path, manifest_path, pw_path = sys.argv[1], sys.argv[2], sys.argv[3]
with open(bundle_path, "r", encoding="utf-8") as fh:
    data = json.load(fh)
os.unlink(bundle_path)
with open(manifest_path, "w", encoding="utf-8") as fh:
    json.dump(data["manifest"], fh)
with open(pw_path, "w", encoding="utf-8") as fh:
    json.dump(data["passwords"], fh)
os.chmod(pw_path, 0o600)
PY

ACTIVE_USERS="$(python3 - "$MANIFEST" "$ALL_USERS" << 'PY'
import json
import sys

manifest_path, all_users_raw = sys.argv[1], sys.argv[2]
all_users = [u.strip() for u in all_users_raw.split(",") if u.strip()]
with open(manifest_path, "r", encoding="utf-8") as fh:
    manifest = json.load(fh)
keys = {str(k).strip().lower() for k in manifest}
active = []
for user in all_users:
    if user.lower() in keys:
        active.append(user)
    else:
        print(
            f"WARNING: skipping unarchived/unhealthy mailbox {user} "
            "(not in the PostgreSQL archive manifest)",
            file=sys.stderr,
        )
print(",".join(active))
PY
)" || {
  echo "ERROR: failed to intersect mailboxes with PostgreSQL archive manifest; skipping prune." >&2
  exit 1
}

if [ -z "$ACTIVE_USERS" ]; then
  echo "No healthy archived Maddy mailboxes found, skipping prune."
  exit 0
fi

echo "Pruning archived/synced mailboxes: ${ACTIVE_USERS}"
rc=0
/usr/bin/python3 /opt/maddy/prune-old-mail.py \
  --archived-uids-json "$MANIFEST" \
  --passwords-json "$PASSWORDS" \
  --days 3 \
  --users "$ACTIVE_USERS" "$@" || rc=$?
exit "$rc"
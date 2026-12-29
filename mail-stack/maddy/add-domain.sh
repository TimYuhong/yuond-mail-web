#!/bin/bash
set -euo pipefail

if [ $# -lt 1 ]; then
  echo "Usage: $0 <domain>   (e.g. $0 example.com)"
  exit 1
fi

DOMAIN="$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]' | sed 's/^@*//; s/^\.*//; s/\.*$//')"
if ! printf '%s' "$DOMAIN" | grep -Eq '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$' \
  || [ "${#DOMAIN}" -gt 253 ] \
  || [ "$(printf '%s' "$DOMAIN" | awk -F. '{ m=0; for (i=1; i<=NF; i++) { if (length($i) > 63) m=1 } print m }')" = "1" ]; then
  echo "Invalid domain: $DOMAIN" >&2
  exit 1
fi

CONF="/opt/maddy/data/maddy.conf"
CONF_DIR="/opt/maddy/data"
ACCT="inbox@${DOMAIN}"
# Pinned image tag (never :latest) so config validation cannot drift.
MADDY_IMAGE="${MADDY_IMAGE:-foxcpp/maddy:0.9.8}"
LOCK_DIR="/run/maddy-admin"
LOCK_FILE="${LOCK_DIR}/add-domain.lock"

# Global exclusive lock: serialize config writes, creds, restarts across invocations.
mkdir -p "$LOCK_DIR"
exec 200>"$LOCK_FILE"
if ! flock -w 30 200; then
  echo "Timed out waiting for add-domain lock: $LOCK_FILE" >&2
  exit 1
fi

set -a
. /opt/uapi-mail-viewer/.env
set +a

TMP_CONF="${CONF}.tmp.$$"
cleanup() {
  rm -f "$TMP_CONF"
}
trap cleanup EXIT

# 1. Build the new config in a temp file, validate it, then atomically replace.
CHANGED="$(python3 - "$CONF" "$TMP_CONF" "$DOMAIN" << 'PY'
import sys
from pathlib import Path

conf_path, tmp_path, domain = Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3]
lines = conf_path.read_text(encoding="utf-8").splitlines(keepends=True)
changed = False
for i, ln in enumerate(lines):
    if ln.startswith("$(local_domains)"):
        prefix, rhs = ln.split("=", 1)
        doms = rhs.strip().split()
        if domain not in doms:
            doms.append(domain)
            eol = "\r\n" if ln.endswith("\r\n") else "\n"
            lines[i] = f"{prefix.rstrip()} = {' '.join(doms)}{eol}"
            changed = True
        break
if changed:
    tmp_path.write_text("".join(lines), encoding="utf-8")
print("1" if changed else "0")
PY
)"

if [ "$CHANGED" = "1" ]; then
  if ! docker run --rm -v "${CONF_DIR}:/data" "$MADDY_IMAGE" \
      -config "/data/$(basename "$TMP_CONF")" verify-config >/dev/null 2>&1; then
    echo "maddy verify-config failed, ${CONF} left unchanged" >&2
    exit 1
  fi
  mv -f "$TMP_CONF" "$CONF"
  echo "[1/3] Added ${DOMAIN} to maddy.conf"
else
  echo "[1/3] ${DOMAIN} already in maddy.conf"
fi

# 2. Ensure Maddy credentials and IMAP account exist
EXISTING_CREDS="$(docker exec maddy maddy creds list | tr -d '\r')"
EXISTING_ACCTS="$(docker exec maddy maddy imap-acct list | tr -d '\r')"
if ! printf '%s\n' "$EXISTING_CREDS" | grep -F -x -q -- "$ACCT"; then
  printf '%s\n' "$MADDY_IMAP_PASSWORD" | docker exec -i maddy maddy creds create "$ACCT" >/dev/null 2>&1
  echo "[2/3] Created creds: ${ACCT}"
else
  echo "[2/3] Creds already exist: ${ACCT}"
fi
if ! printf '%s\n' "$EXISTING_ACCTS" | grep -F -x -q -- "$ACCT"; then
  docker exec maddy maddy imap-acct create "$ACCT"
  echo "      Created IMAP mailbox: ${ACCT}"
else
  echo "      IMAP mailbox already exists: ${ACCT}"
fi

# 3. Restart Maddy if the config changed, or if a previous run edited maddy.conf
#    but crashed before restarting (maddy.conf newer than container start).
NEED_RESTART=0
if [ "$CHANGED" = "1" ]; then
  NEED_RESTART=1
else
  CONF_MTIME="$(stat -c %Y "$CONF" 2>/dev/null || echo 0)"
  STARTED_AT="$(docker inspect -f '{{.State.StartedAt}}' maddy 2>/dev/null || true)"
  if [ -n "$STARTED_AT" ]; then
    STARTED_EPOCH="$(date -u -d "$STARTED_AT" +%s 2>/dev/null || echo 0)"
    if [ "$CONF_MTIME" -gt "$STARTED_EPOCH" ]; then
      NEED_RESTART=1
      echo "maddy.conf is newer than container start, restarting to apply"
    fi
  fi
fi

if [ "$NEED_RESTART" = "1" ]; then
  docker restart maddy >/dev/null
  echo "[3/3] Restarted maddy OK, waiting for readiness..."
  READY=0
  for _ in $(seq 1 20); do
    if [ "$(docker inspect -f '{{.State.Running}}' maddy 2>/dev/null || echo false)" = "true" ] \
      && timeout 1 bash -c 'exec 3<>/dev/tcp/127.0.0.1/993' 2>/dev/null; then
      READY=1
      break
    fi
    sleep 0.5
  done
  if [ "$READY" != "1" ]; then
    echo "maddy did not become ready (running + IMAP 993) within 10s" >&2
    exit 1
  fi
  echo "maddy is running and 127.0.0.1:993 is ready"
else
  echo "[3/3] No restart needed"
fi

echo ""
echo "Done! Add this custom-domain account in console.example.org:"
echo "  域名后缀: ${DOMAIN}"
echo "  IMAP主机: mail.example.org  端口: 993"
echo "  IMAP账号: ${ACCT}"
echo "  IMAP密码: (与现有中转箱相同)"
echo "  (保存后 60 秒内自动接入独立 IMAP IDLE 实时秒推 & 每日 03:30 自动清理)"

#!/bin/bash
# Keep the cron entry and host lock across upgrades. The Go worker in
# icloud-api reads account credentials and retention evidence in memory.
set -euo pipefail
umask 077
exec 9>>/tmp/maddy-prune.lock
flock -n -E 75 9 || {
  rc=$?
  if [ "$rc" = 75 ]; then
    echo "prune already running, skipping"
    exit 0
  fi
  exit "$rc"
}
users="$(docker exec maddy maddy imap-acct list)"
printf '%s\n' "$users" | docker exec -i icloud-api /app/mail-prune --inventory-stdin "$@"

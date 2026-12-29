#!/bin/bash
set -euo pipefail
SRC="/etc/letsencrypt/live/mail.example.org"
DST="/opt/maddy/data/tls"
[ -f "$SRC/privkey.pem" ] || exit 0
if ! cmp -s "$SRC/fullchain.pem" "$DST/fullchain.pem" || ! cmp -s "$SRC/privkey.pem" "$DST/privkey.pem"; then
  cp -L "$SRC/fullchain.pem" "$DST/fullchain.pem"
  cp -L "$SRC/privkey.pem" "$DST/privkey.pem"
  chmod 644 "$DST/fullchain.pem"
  chmod 600 "$DST/privkey.pem"
  docker restart maddy >/dev/null 2>&1 || true
fi

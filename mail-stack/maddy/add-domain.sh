#!/bin/sh
set -eu
if [ "$#" -ne 1 ]; then
    printf 'Usage: %s <domain>\n' "$0" >&2
    exit 1
fi
exec /opt/maddy/maddy-admin-helper add-domain "$1"

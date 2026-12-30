#!/usr/bin/env bash
# Incremental host kit. Do not redistribute configuration, backups or an older API.
set -euo pipefail
[[ $1 =~ ^[a-f0-9]{40}$ && $2 =~ ^sha256:[a-f0-9]{64}$ ]]
kit="${RUNNER_TEMP:?}/patch"
mkdir "$kit"
mkdir -p "$kit/scripts/v7-host"
printf 'SOURCE=%s\nAPI_IMAGE=ghcr.io/timyuhong/yuond-mail-api@%s\n' "$1" "$2" > "$kit/release.env"
cp scripts/v7-host/{migrate,upgrade701,check-prune}.py "$kit/scripts/v7-host/"
git show 67917d756cc5ba0ab7e5df488362bc2f77cc0564:docs/v7.0.1.md > "$kit/README.md"
python3 -B "$kit/scripts/v7-host/upgrade701.py" --help >/dev/null
python3 -B "$kit/scripts/v7-host/check-prune.py" --help >/dev/null
epoch=$(git show -s --format=%ct "$1")
cd "$RUNNER_TEMP"
file=yuond-v7.0.1-host.tar.gz
tar --sort=name --mtime="@$epoch" --owner=0 --group=0 --numeric-owner --mode='u=rwX,go=rX' -cf - -C patch . | gzip -n > "$file"
sha256sum "$file" | tee SHA256SUMS

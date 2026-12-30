#!/usr/bin/env bash
set -euo pipefail
name=yuond-mail-v7.0.0-web.tar.gz
gh release download v7.0.0 -R "$GITHUB_REPOSITORY" -p "$name" -D "$RUNNER_TEMP"
(
  cd "$RUNNER_TEMP"
  echo "11bd747dbee5f766006cfbd1db1ca12393bdd946e87c1e51c521c8ae17c46c09  $name" | sha256sum -c -
  tar -xzf "$name" -C "$1" dist dist-reader
)
test -s "$1/dist/index.html" && test -s "$1/dist-reader/index.html"

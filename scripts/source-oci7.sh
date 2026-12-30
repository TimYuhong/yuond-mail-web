#!/usr/bin/env bash
set -euo pipefail
test "$SOURCE" = 19528c60277eadc054e959d9228c98c60b4580d8
test "$(git rev-parse refs/tags/v7.0.0)" = 537f09883557c602fa8b080d72eaff3097723ee8
test "$(git rev-parse 'refs/tags/v7.0.0^{commit}')" = "$SOURCE"
git merge-base --is-ancestor "$SOURCE" HEAD
mkdir "$RUNNER_TEMP/source"
git archive "$SOURCE" | tar -xf - -C "$RUNNER_TEMP/source"

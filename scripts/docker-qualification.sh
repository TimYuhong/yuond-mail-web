#!/usr/bin/env bash
# Run each mode on a fresh V7 Actions runner, from a clean full checkout.
set -euo pipefail
umask 077
mode=${1:-}
case "$mode" in
  ci) seconds=45 timeout=30m ;;
  stability) seconds=1800 timeout=58m ;;
  recovery) timeout=30m ;;
  *) echo 'expected ci, stability or recovery, and a new absolute evidence directory' >&2; exit 2 ;;
esac
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted &&
   ${GITHUB_REPOSITORY:-} == TimYuhong/yuond-mail-web &&
   ( ( ${GITHUB_EVENT_NAME:-} == workflow_dispatch && ${GITHUB_REF:-} == refs/heads/main ) ||
     ( ${GITHUB_EVENT_NAME:-} == push && ${GITHUB_REF:-} =~ ^refs/tags/v[0-9]+\.[0-9]+\.[0-9]+$ ) ) ]] || exit 2
out=${2:?missing evidence directory}
[[ $# = 2 && $out = /* && $EUID != 0 && -S /var/run/docker.sock ]]
[[ -z ${DOCKER_HOST:-} && -z ${DOCKER_CONTEXT:-} && -z ${DOCKER_COMPOSE_BIN:-} ]]
export GOWORK=off GOFLAGS= GOENV=off
[[ $(git rev-parse --is-shallow-repository) = false ]]
source_commit=$(git rev-parse HEAD)
[[ ${GITHUB_SHA:-} = "$source_commit" ]]
if [[ $mode = stability ]]; then
  [[ $GITHUB_EVENT_NAME == workflow_dispatch ]] || exit 2
fi
check_source() {
  local extra
  git diff --exit-code --quiet "$source_commit" --
  extra=$(git ls-files --others -- mail-stack/icloud-api)
  [[ -z $extra && $(git rev-parse HEAD) = "$source_commit" ]] ||
    { echo 'use a fresh checkout without additional API files' >&2; exit 1; }
}
check_source
git rev-parse --verify 'd58b9a62ad26414f3553e8cc9fe4e9da790170b7^{commit}' >/dev/null
mkdir -m 700 -- "$out"
work=
finish() {
  local rc=$?
  if [[ -n $work ]]; then sudo -n rm -rf -- "$work/sets" || rc=1; fi
  date -u +%FT%TZ > "$out/end"
  printf "%s\n" "$rc" > "$out/exit-code"
  (
    cd "$out"
    files=(mode commit start end exit-code)
    for f in engine windows.log stack.csv; do
      if [[ -f $f ]]; then files+=("$f"); fi
    done
    sha256sum "${files[@]}" > SHA256SUMS
    sha256sum -c SHA256SUMS
  )
  exit "$rc"
}
trap finish EXIT
printf '%s\n' "$mode" > "$out/mode"
date -u +%FT%TZ > "$out/start"
printf '%s\n' "$source_commit" > "$out/commit"
docker --host unix:///var/run/docker.sock version --format '{{.Server.Version}}' > "$out/engine"
docker compose version >> "$out/engine"
[[ -s dist-reader/index.html ]]
check_source
cd mail-stack/icloud-api
unset YUOND_RELEASE_CLI YUOND_RELEASE_OUT YUOND_DOCKER_STAGE
unset YUOND_DOCKER_FAULT YUOND_DOCKER_LIGHT_SECONDS YUOND_DOCKER_PROGRESS
export YUOND_DOCKER_LAB=true
if [[ $mode = recovery ]]; then
  export YUOND_DOCKER_FAULT=true
  # Only the isolated recovery job exercises the host release CLI as root.
  work="$(mktemp -d "$RUNNER_TEMP/yuond-release.XXXXXXXX")"
  export YUOND_RELEASE_CLI="$work/release" YUOND_RELEASE_OUT="$work/sets"
  mkdir -m 700 "$YUOND_RELEASE_OUT"
  go build -trimpath -mod=readonly -o "$work/" ./cmd/mail-release ./cmd/mail-backup
  cat > "$YUOND_RELEASE_CLI" <<'SCRIPT'
#!/bin/sh
set -eu
bin="$(dirname "$0")"
exec sudo -n env -i HOME="$bin" PATH="$bin:/usr/local/bin:/usr/bin:/bin" "$bin/mail-release" "$@"
SCRIPT
  chmod 700 "$YUOND_RELEASE_CLI"
else
  export YUOND_DOCKER_LIGHT_SECONDS=$seconds YUOND_DOCKER_PROGRESS="$out/windows.log"
fi
go test -mod=readonly -count=1 -timeout="$timeout" -v -run '^Test(Docker(Plan|Lab)80|ComposeLogging85)$' ./docker | tee "$out/lab.log"
grep -q '^--- PASS: TestDockerPlan80 ' "$out/lab.log"
grep -q '^--- PASS: TestComposeLogging85 ' "$out/lab.log"
grep -q '^--- PASS: TestDockerLab80 ' "$out/lab.log"
if [[ $mode = recovery ]]; then
  grep -q 'postgres crash recovery passed' "$out/lab.log"
  for step in restored rollback upgraded recovered; do
    grep -q "authenticated state and delivery checks passed $step" "$out/lab.log"
  done
else
  grep -q 'light delivery passed, remaining_sessions=0' "$out/lab.log"
  grep -q 'full stack verified services=4 samples=.* edge=nginx' "$out/lab.log"
  [[ -s $out/windows.log && -s $out/stack.csv ]]
fi
cd ../..
check_source

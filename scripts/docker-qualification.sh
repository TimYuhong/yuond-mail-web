#!/usr/bin/env bash
# Dedicated Linux Docker host only. Run by CI or a service manager from
# the root of a clean, full checkout with a freshly built reader.
set -euo pipefail
umask 077
case ${1:-} in
  ci) [[ ${GITHUB_ACTIONS:-} == true && ${GITHUB_EVENT_NAME:-} == push &&
         ${GITHUB_REPOSITORY:-} == TimYuhong/yuond-mail-web && ${GITHUB_REF:-} == refs/heads/migration/yuond-v7-inbox ]] || exit 2
      seconds=120 timeout=30m ;;
  day) seconds=86400 timeout=26h ;;
  *) echo 'expected ci or day, and a new absolute evidence directory' >&2; exit 2 ;;
esac
out=${2:?missing evidence directory}
[[ $# = 2 && $out = /* && $EUID != 0 && -S /var/run/docker.sock ]]
[[ -z ${DOCKER_HOST:-} && -z ${DOCKER_CONTEXT:-} && -z ${DOCKER_COMPOSE_BIN:-} ]]
[[ $(git rev-parse --is-shallow-repository) = false && -s dist-reader/index.html ]]
git diff --exit-code --quiet HEAD --
git rev-parse --verify 'd58b9a62ad26414f3553e8cc9fe4e9da790170b7^{commit}' >/dev/null
mkdir -m 700 -- "$out"
work=
finish() {
  local rc=$?
  if [[ -n $work ]]; then sudo -n rm -rf -- "$work/sets" || rc=1; fi
  date -u +%FT%TZ > "$out/end"
  printf "%s\n" "$rc" > "$out/exit-code"
  exit "$rc"
}
trap finish EXIT
date -u +%FT%TZ > "$out/start"
git rev-parse HEAD > "$out/commit"
docker --host unix:///var/run/docker.sock version --format '{{.Server.Version}}' > "$out/engine"
docker compose version >> "$out/engine"
if [[ $1 = day ]]; then
  # Require a disposable engine. Never take down another project's services.
  containers=$(docker --host unix:///var/run/docker.sock ps -aq)
  volumes=$(docker --host unix:///var/run/docker.sock volume ls -q)
  [[ -z $containers && -z $volumes ]] || { echo 'dedicated empty Docker engine required' >&2; exit 1; }
fi
cd mail-stack/icloud-api
unset YUOND_RELEASE_CLI YUOND_RELEASE_OUT
if [[ $1 = ci ]]; then
  # Only the trusted push job exercises the host release CLI as root.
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
fi
export YUOND_DOCKER_LAB=true YUOND_DOCKER_FAULT=true
export YUOND_DOCKER_LOAD_SECONDS=$seconds YUOND_DOCKER_PROGRESS="$out/windows.log"
go test -mod=readonly -count=1 -timeout="$timeout" -v -run '^TestDocker(Plan|Lab)80$' ./docker | tee "$out/lab.log"
for marker in '^--- PASS: TestDockerPlan80 ' '^--- PASS: TestDockerLab80 ' \
  'independent login load passed, remaining_sessions=0' 'postgres crash recovery passed' \
  'authenticated state and delivery checks passed restored' 'authenticated state and delivery checks passed rollback'; do
  grep -q "$marker" "$out/lab.log"
done
if [[ $1 = ci ]]; then
  grep -q 'authenticated state and delivery checks passed recovered' "$out/lab.log"
fi
cd "$out"
sha256sum start commit engine windows.log lab.log >SHA256SUMS
sha256sum -c SHA256SUMS

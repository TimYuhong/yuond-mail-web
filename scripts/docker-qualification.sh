#!/usr/bin/env bash
# Dedicated Linux Docker host only. Run by CI or a service manager from
# the root of a clean, full checkout.
set -euo pipefail
umask 077
case ${1:-} in
  ci) [[ ${GITHUB_ACTIONS:-} == true && ${GITHUB_EVENT_NAME:-} == push &&
         ${GITHUB_REPOSITORY:-} == TimYuhong/yuond-mail-web && ${GITHUB_REF:-} == refs/heads/migration/yuond-v7-inbox ]] || exit 2
      seconds=120 timeout=30m ;;
  day|start-day) seconds=86400 timeout=26h ;;
  *) echo 'expected ci, day or start-day, and a new absolute evidence directory' >&2; exit 2 ;;
esac
out=${2:?missing evidence directory}
[[ $# = 2 && $out = /* && $EUID != 0 && -S /var/run/docker.sock ]]
[[ -z ${DOCKER_HOST:-} && -z ${DOCKER_CONTEXT:-} && -z ${DOCKER_COMPOSE_BIN:-} ]]
export GOWORK=off GOFLAGS= GOENV=off
[[ $(git rev-parse --is-shallow-repository) = false ]]
source_commit=$(git rev-parse HEAD)
check_source() {
  local extra
  git diff --exit-code --quiet "$source_commit" --
  extra=$(git ls-files --others -- mail-stack/icloud-api)
  [[ -z $extra && $(git rev-parse HEAD) = "$source_commit" ]] ||
    { echo 'use a fresh checkout without additional API files' >&2; exit 1; }
}
check_source
git rev-parse --verify 'd58b9a62ad26414f3553e8cc9fe4e9da790170b7^{commit}' >/dev/null
if [[ $1 = start-day ]]; then
  # A user manager without lingering can disappear at SSH logout. Refuse
  # to begin in that case. Do not change the operator's login policy.
  [[ $(loginctl show-user "$UID" -p Linger --value) = yes ]] ||
    { echo 'a persistent systemd user manager is required' >&2; exit 1; }
  [[ ! -e $out && ! -L $out && -w $(dirname "$out") ]]
  exec systemd-run --user --unit=yuond-qualification --collect --service-type=exec \
    --property=Restart=no --property=RuntimeMaxSec=27h --working-directory="$PWD" \
    --setenv="PATH=$PATH" --setenv="YUOND_EXPECT_COMMIT=$source_commit" \
    /bin/bash "$PWD/scripts/docker-qualification.sh" day "$out"
fi
[[ ${YUOND_EXPECT_COMMIT:-$source_commit} = "$source_commit" ]]
mkdir -m 700 -- "$out"
work=
finish() {
  local rc=$?
  if [[ -n $work ]]; then sudo -n rm -rf -- "$work/sets" || rc=1; fi
  date -u +%FT%TZ > "$out/end"
  printf "%s\n" "$rc" > "$out/exit-code"
  (
    cd "$out"
    files=(commit start end exit-code)
    for f in engine windows.log; do
      if [[ -f $f ]]; then files+=("$f"); fi
    done
    sha256sum "${files[@]}" > SHA256SUMS
    sha256sum -c SHA256SUMS
  )
  exit "$rc"
}
trap finish EXIT
date -u +%FT%TZ > "$out/start"
printf '%s\n' "$source_commit" > "$out/commit"
docker --host unix:///var/run/docker.sock version --format '{{.Server.Version}}' > "$out/engine"
docker compose version >> "$out/engine"
if [[ $1 = day ]]; then
  # Require a disposable engine. Never take down another project's services.
  containers=$(docker --host unix:///var/run/docker.sock ps -aq)
  volumes=$(docker --host unix:///var/run/docker.sock volume ls -q)
  [[ -z $containers && -z $volumes ]] || { echo 'dedicated empty Docker engine required' >&2; exit 1; }
  npm ci
  npm run build:reader
fi
[[ -s dist-reader/index.html ]]
check_source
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
cd ../..
check_source

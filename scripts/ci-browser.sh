#!/usr/bin/env bash
# Optional, low-volume test on a disposable GitHub runner. Do not provision
# host services, publish ports, or use a remote Docker daemon.
set -euo pipefail
umask 077
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted &&
   ${GITHUB_REPOSITORY:-} == TimYuhong/yuond-mail-web &&
   ( ( ${GITHUB_EVENT_NAME:-} == workflow_dispatch && ${GITHUB_REF:-} == refs/heads/main ) ||
     ( ${GITHUB_EVENT_NAME:-} == push && ${GITHUB_REF:-} =~ ^refs/tags/v[0-9]+\.[0-9]+\.[0-9]+$ ) ) &&
   ${GITHUB_SHA:-} == "$(git rev-parse HEAD)" &&
   -S /var/run/docker.sock && -z ${DOCKER_HOST:-} && -z ${DOCKER_CONTEXT:-} ]] || exit 2
[[ -s dist/index.html && -s dist-reader/index.html ]]
dir=$(mktemp -d "$RUNNER_TEMP/yuond-browser.XXXXXXXX")
docker_local() { docker --host unix:///var/run/docker.sock "$@"; }
# Extract the same binary as the isolated Compose job, never start this container.
container=$(docker_local create --network none --entrypoint /bin/maddy foxcpp/maddy:0.9.8 version)
trap 'docker_local rm -v "$container" >/dev/null' EXIT
docker_local cp -L "$container:/bin/maddy" "$dir/maddy"
export MADDY_BIN="$dir/maddy"
if ! "$MADDY_BIN" version >/dev/null 2>&1; then
  # Alpine-based releases may need their own loader.
  docker_local cp "$container:/lib" "$dir/lib"
  docker_local cp "$container:/usr/lib" "$dir/usr-lib"
  cat > "$dir/launch-maddy" <<'RUN'
#!/bin/sh
dir=$(dirname "$0")
exec "$dir/lib/ld-musl-x86_64.so.1" --library-path "$dir/lib:$dir/usr-lib" "$dir/maddy" "$@"
RUN
  chmod 700 "$dir/launch-maddy"
  export MADDY_BIN="$dir/launch-maddy"
fi
"$MADDY_BIN" version
"${NGINX_BIN:?prepare Nginx in the checks job}" -v
npm install --prefix "$dir" --ignore-scripts --no-audit --no-fund --no-save playwright@1.62.1
export NODE_PATH="$dir/node_modules"
export CHROMIUM="$(command -v google-chrome)"
"$CHROMIUM" --version
export PATH="$(pg_config --bindir):$PATH" YUOND_BROWSER_84=true YUOND_HEADFUL=true
cd mail-stack/icloud-api
ICLOUD_API_PRUNE_PG_TEST=true go test -mod=readonly -count=1 -v -timeout=4m ./cmd/mail-prune | tee "$dir/prune.log"
grep -q "^--- PASS: TestMaddyPrune " "$dir/prune.log"
grep -q "^--- PASS: TestMaddyPruneScheduled " "$dir/prune.log"
YUOND_MADDY_PAIR_702=true go test -mod=readonly -count=1 -v -timeout=2m -run '^TestMaddyWarmReader702$' ./cmd/icloud-api | tee "$dir/pair.log"
grep -q '^--- PASS: TestMaddyWarmReader702 ' "$dir/pair.log"
xvfb-run -a -s '-screen 0 1920x1080x24' go test -mod=readonly -count=1 -v -timeout=8m \
  -run '^Test(BrowserDelivery84|BrowserLatency702|PublicDelivery85)$' ./cmd/icloud-api | tee "$dir/browser.log"
grep -q '^--- PASS: TestBrowserDelivery84 ' "$dir/browser.log"
grep -q 'metric background_recovered=1 native_visibility=1 headed=1' "$dir/browser.log"
grep -q '^--- PASS: TestPublicDelivery85 ' "$dir/browser.log"
grep -q 'metric public_live=2/2 native_background=1 idle_reads=0 revoked=2/2' "$dir/browser.log"
grep -q '^--- PASS: TestBrowserLatency702 ' "$dir/browser.log"
grep -q 'metric latency702=12 ' "$dir/browser.log"
grep -q 'metric reader_sse_to_row_ms=' "$dir/browser.log"

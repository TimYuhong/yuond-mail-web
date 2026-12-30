#!/usr/bin/env bash
# Optional, low-volume test on a disposable GitHub runner. Do not provision
# host services, publish ports, or use a remote Docker daemon.
set -euo pipefail
umask 077
[[ ${GITHUB_ACTIONS:-} == true && ${GITHUB_EVENT_NAME:-} == push &&
   ${GITHUB_REPOSITORY:-} == TimYuhong/yuond-mail-web &&
   ${GITHUB_REF:-} == refs/heads/migration/yuond-v7-inbox &&
   ${GITHUB_SHA:-} == "$(git rev-parse HEAD)" && ${RUNNER_ENVIRONMENT:-} == github-hosted &&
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
if ! command -v nginx >/dev/null; then
  # Extract only; apt install would start a system-wide web server.
  (cd "$dir" && (apt-get download nginx || { sudo apt-get update -qq && apt-get download nginx; }) &&
    dpkg-deb -x nginx_*.deb nginx)
  export PATH="$dir/nginx/usr/sbin:$PATH"
fi
export NGINX_BIN="$(command -v nginx)"
"$NGINX_BIN" -v
npm install --prefix "$dir" --ignore-scripts --no-audit --no-fund --no-save playwright@1.62.1
export NODE_PATH="$dir/node_modules"
export CHROMIUM="$(command -v google-chrome)"
"$CHROMIUM" --version
export PATH="$(pg_config --bindir):$PATH" YUOND_BROWSER_84=true YUOND_HEADFUL=true
cd mail-stack/icloud-api
xvfb-run -a -s '-screen 0 1920x1080x24' go test -mod=readonly -count=1 -v -timeout=5m \
  -run '^TestBrowserDelivery84$' ./cmd/icloud-api | tee "$dir/browser.log"
grep -q '^--- PASS: TestBrowserDelivery84 ' "$dir/browser.log"

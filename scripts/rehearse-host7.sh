#!/usr/bin/env bash
# Disposable hosted AMD64 runner ONLY. Never package this file or its data.
set +x
set -euo pipefail
[[ $# == 0 || ( $# == 1 && $1 == v701 ) ]] || exit 2
[[ $GITHUB_ACTIONS == true && $RUNNER_ENVIRONMENT == github-hosted &&
   $GITHUB_REPOSITORY == TimYuhong/yuond-mail-web && $GITHUB_EVENT_NAME == push &&
   $GITHUB_REF == refs/heads/migration/yuond-v7-inbox && $RUNNER_OS == Linux && $ARCH == amd64 &&
   $EUID != 0 && $RUNNER_TEMP == /home/runner/work/_temp && -S /var/run/docker.sock &&
   -z ${DOCKER_HOST:-} && -z ${DOCKER_CONTEXT:-} ]] || exit 2
test "$(docker context show)" = default
containers=$(docker ps -aq)
volumes=$(docker volume ls -q)
[[ -z $containers && -z $volumes ]] || exit 2
for path in /opt/icloud-api /opt/uapi-mail-viewer /opt/maddy /home/web /run/maddy-admin /etc/yuond; do
  [[ ! -e $path && ! -L $path ]] || exit 2
done
test "$(git rev-parse 'v6.6.0^{commit}')" = 15ccb5787447d29b28faea86909957d18323be30
mkdir "$RUNNER_TEMP/old"
git archive v6.6.0 mail-stack | tar -xf - -C "$RUNNER_TEMP/old"
old="$RUNNER_TEMP/old/mail-stack"
kit="$RUNNER_TEMP/offline"
run="$kit/scripts/v7-host"
migrate() { sudo python3 -B "$run/migrate.py" "$@"; }
recover() { sudo python3 -B "$run/recovery.py" "$@"; }
site() { sudo python3 -B "$run/nginx.py" "$@" --plan /etc/yuond/v7-host/nginx; }
pg=icloud-api-postgres-1
entry=/usr/local/bin/icloud-api-postgres-entrypoint
sql() { docker exec -i "$pg" "$entry" psql -qXAt -v ON_ERROR_STOP=1 "$@"; }
healthy() {
  for _ in {1..90}; do
    if [[ $(docker inspect -f '{{.State.Health.Status}}' "$1") == healthy ]]; then return 0; fi
    sleep 1
  done
  echo "Timeout waiting for $1" >&2
  return 1
}
echo 'Building the old API, its original PostgreSQL bootstrap and the Python service'
export DOCKER_HUB_MIRROR=docker.io ALPINE_MIRROR=dl-cdn.alpinelinux.org GOPROXY=https://proxy.golang.org,direct
export ICLOUD_API_PORT=20017 ICLOUD_API_IMAPS_PORT=21993 ICLOUD_API_COOKIE_SECURE=true
export PUBLIC_SHORT_ORIGIN=https://links.example.test UAPI_PUBLIC_HOST=console.example.test
export MADDY_IMAP_HOST=127.0.0.1 MADDY_IMAP_SNI=mail.example.test MADDY_IMAP_USER=inbox@example.test
MADDY_IMAP_PASSWORD=$(openssl rand -hex 20)
export MADDY_IMAP_PASSWORD
docker build -q -t uapi-mail-viewer:local "$old/uapi-mail-viewer"
docker compose --project-name icloud-api -f "$old/icloud-api/compose.yaml" build --quiet
tmp=$(docker create icloud-api:local)
sudo mkdir -p /opt/icloud-api/runtime/adaptive-1221 /opt/uapi-mail-viewer /opt/maddy/data /run/maddy-admin
sudo docker cp "$tmp:/app/icloud-api" /opt/icloud-api/runtime/adaptive-1221/icloud-api
docker rm "$tmp"
sudo install -d -o 10001 -g 10001 -m 700 /opt/uapi-mail-viewer/data
sudo cp "$old/uapi-mail-viewer/compose.yaml" /opt/uapi-mail-viewer/
sed '/^      - icloud_api_keys:\/app\/keys$/a\      - ./runtime/adaptive-1221/icloud-api:/app/icloud-api:ro' \
  "$old/icloud-api/compose.yaml" | sudo tee /opt/icloud-api/compose.yaml >/dev/null
docker compose -p icloud-api -f /opt/icloud-api/compose.yaml up -d --wait --wait-timeout 180 --no-build
sql < "$old/uapi-mail-viewer/migrations/001_mail_events.sql" >/dev/null
prefix=$(docker exec icloud-api cat /app/keys/admin-path)
export ADMIN_PREFIX=${prefix%/} UAPI_ADMIN_USER=admin
UAPI_ADMIN_PASSWORD=$(docker exec icloud-api cat /app/keys/admin-password)
export UAPI_ADMIN_PASSWORD
docker compose -p uapi-mail-viewer -f /opt/uapi-mail-viewer/compose.yaml up -d --wait --no-build --wait-timeout 120
curl -fsS http://127.0.0.1:20019/healthz | jq -e '.db==true'
echo 'V6.6 API, Python reader, PG17, original bind and volumes are ready'
# Actual Maddy and V6.6 admin helper. No host port or external relay.
sudo mkdir -p /opt/maddy/data/tls
sudo cp "$old/maddy/maddy-admin-helper.py" /opt/maddy/
{ printf 'state_dir /data\nruntime_dir /tmp\n'; sed -e 's/0.0.0.0:25 /0.0.0.0:2525 /' -e 's/0.0.0.0:993 /0.0.0.0:1993 /' "$old/maddy/maddy.conf"; } | sudo tee /opt/maddy/data/maddy.conf >/dev/null
sudo openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=mail.example.test \
  -keyout /opt/maddy/data/tls/privkey.pem -out /opt/maddy/data/tls/fullchain.pem 2>/dev/null
sudo chown -R 10001:10001 /opt/maddy/data
sudo tee /opt/maddy/compose.yaml >/dev/null <<'YML'
services:
  maddy:
    image: foxcpp/maddy:0.9.8
    container_name: maddy
    user: "10001:10001"
    entrypoint: ["/bin/maddy","--config","/data/maddy.conf"]
    command: ["run"]
    network_mode: none
    volumes: ["./data:/data"]
    healthcheck:
      test: ["CMD-SHELL","printf 'QUIT\\r\\n' | nc -w 2 127.0.0.1 2525 | grep -q '^220 '"]
      interval: 3s
      retries: 12
YML
helper_start() {
  sudo systemd-run --quiet --unit=maddy-admin-helper --collect /usr/bin/python3 /opt/maddy/maddy-admin-helper.py
  for _ in {1..20}; do
    if sudo test -S /run/maddy-admin/admin.sock; then return 0; fi
    sleep 1
  done
  return 1
}
docker compose -f /opt/maddy/compose.yaml up -d --wait --wait-timeout 60
helper_start
sudo mkdir -p /home/web/{conf.d,certs,html/yuond-mail-web/assets}
echo legacy | sudo tee /home/web/html/yuond-mail-web/index.html >/dev/null
for site in console links; do
  sed "s/__ADMIN_PATH__/$(basename "$(dirname "$ADMIN_PREFIX")")/g" "$old/nginx/$site.conf.example" \
    | sudo tee "/home/web/conf.d/$site.conf" >/dev/null
  for suffix in cert key; do
    echo dummy | sudo tee "/home/web/certs/$site.example.org_$suffix.pem" >/dev/null
  done
done
echo 'events {} http {}' | sudo tee /home/web/nginx.conf >/dev/null
sudo tee /home/web/docker-compose.yml >/dev/null <<'YML'
services:
  nginx:
    image: nginx:alpine
    container_name: nginx
    network_mode: none
    entrypoint: ["nginx", "-g", "daemon off;"]
    volumes:
      - ./conf.d:/etc/nginx/conf.d
      - ./certs:/etc/nginx/certs
      - ./html:/var/www/html
      - ./nginx.conf:/etc/nginx/nginx.conf:ro
YML
docker compose -f /home/web/docker-compose.yml up -d
migrate preflight
if [[ ${1:-} == v701 ]]; then migrate prepare; else migrate prepare --offline; fi
migrate pull
if [[ ${1:-} == v701 ]]; then
  # This disposable host models the deployed V7.0.0. Boot the issued digest
  # on its original volumes, including the legacy weak-header override.
  plan=/etc/yuond/v7-host/compose.json
  wrapper=/opt/maddy/run-prune.sh
  api=yuond-v7-api
  patchdir=$RUNNER_TEMP/patch/scripts/v7-host
  change() { sudo python3 -B "$patchdir/upgrade701.py" "$@"; }
  identity() { docker inspect -f '{{.Id}} {{.Image}}' "$@"; }
  assert_prune_refused() {
    local message
    if message=$(change "$@" 2>&1); then echo "Unsafe retention activation" >&2; exit 1; fi
    printf '%s\n' "$message"
    if ! grep -Fq '三天清理只读验收失败' <<< "$message"; then
      change status
      exit 1
    fi
  }
  static_site=/home/web/html/yuond-mail-web
  sudo cp -a "$kit/dist/." "$static_site/"
  config_hashes() {
    sudo sha256sum "$plan" "$wrapper" /home/web/conf.d/*.conf
    sudo find "$static_site" -type f -exec sha256sum {} + | LC_ALL=C sort
  }
  sudo python3 -B - "$plan" <<'PY'
import json, pathlib, sys
path = pathlib.Path(sys.argv[1])
spec = json.loads(path.read_text())
spec["services"]["yuond-v7-api"]["environment"]["ICLOUD_API_ALLOW_WEAK_RECIPIENT_HEADERS"] = "true"
path.write_text(json.dumps(spec, indent=2, sort_keys=True) + "\n")
PY
  sudo tee "$wrapper" >/dev/null <<'SH'
#!/bin/bash
set -eu
umask 077
exec /usr/bin/python3 -B /opt/yuond/v7.0.0/scripts/v7-host/check-prune.py --days 3
SH
  sudo chmod 0755 "$wrapper"
  docker stop -t 60 uapi-mail-viewer icloud-api >/dev/null
  sudo docker compose --env-file /dev/null -p yuond-v7 -f "$plan" up -d \
    --no-deps --no-build --pull never --wait --wait-timeout 120 "$api"
  migrate status
  original=$(identity "$api")
  dependencies=$(identity "$pg" maddy nginx icloud-api uapi-mail-viewer)
  config=$(config_hashes)
  assert_restored() {
    test "$original" = "$(identity "$api")"
    test "$dependencies" = "$(identity "$pg" maddy nginx icloud-api uapi-mail-viewer)"
    test "$config" = "$(config_hashes)"
    test "$(docker inspect -f '{{.State.Health.Status}}' "$api")" = healthy
    docker exec "$api" sh -ec 'test "$ICLOUD_API_ALLOW_WEAK_RECIPIENT_HEADERS" = true'
    docker exec "$api" /app/mail-check --timeout=30s | jq -e .ok
    curl -fsS http://127.0.0.1:20017/html -o /dev/null
  }
  assert_restored
  change check
  change upgrade --maintenance
  change upgrade --maintenance
  change status
  test "$original" = "$(identity yuond-v700-standby)"
  test "$(docker inspect -f '{{.State.Status}}' yuond-v700-standby)" = exited
  test "$dependencies" = "$(identity "$pg" maddy nginx icloud-api uapi-mail-viewer)"
  test "$(docker inspect -f '{{.Image}}' "$api")" = "$(docker image inspect -f '{{.Id}}' "$API@$DIGEST")"
  docker exec "$api" sh -ec '
    test "$ICLOUD_API_ALLOW_WEAK_RECIPIENT_HEADERS" = false
    test "$ICLOUD_API_MADDY_CATCHALL" = true
    test "$MADDY_IMAP_HOST" = 127.0.0.1
    test "$MADDY_IMAP_SNI" = mail.example.test
    test "$MADDY_IMAP_PORT" = 993
    printf "701\n" >/app/mail-archive/.ci_v701'
  sql -c 'CREATE TABLE ci_v701_probe(val int); INSERT INTO ci_v701_probe VALUES (701);'
  # An empty Maddy inventory must never arm deletion. Exercise this both as
  # an operator after the cut and as a required automatic release gate.
  change disable-prune
  assert_prune_refused enable-prune
  sudo grep -Fqx "exec /usr/bin/python3 -B $patchdir/check-prune.py --days 3" "$wrapper"
  echo 'Removing the active API to simulate a lost candidate'
  docker rm -f "$api" >/dev/null
  change rollback --maintenance
  change rollback --maintenance
  assert_restored
  test "$(sql -c 'SELECT val FROM ci_v701_probe')" = 701
  echo 'PostgreSQL sentinel survived'
  test "$(docker exec "$api" cat /app/mail-archive/.ci_v701)" = 701
  echo 'Archive sentinel survived'
  change check --enable-prune
  assert_prune_refused upgrade --maintenance --enable-prune
  change status | grep -Fx 'phase restored'
  assert_restored
  test "$(sql -c 'SELECT val FROM ci_v701_probe')" = 701
  echo 'V7.0.0 -> V7.0.1 -> V7.0.0 passed. Same PG, image, container, new data and cron. Failed gate recovered.'
  exit 0
fi
keydir=$(docker volume inspect -f '{{.Mountpoint}}' icloud-api_icloud_api_keys)
site stage --admin-file "$keydir/admin-path"
pgid=$(docker inspect -f '{{.Id}}' "$pg")
backup="$RUNNER_TEMP/private"
sudo install -d -m 700 "$backup"
sudo systemctl stop maddy-admin-helper.service
docker stop -t 90 uapi-mail-viewer icloud-api maddy
recover backup "$backup/pre" --maintenance
pre=$(sudo sha256sum "$backup/pre/SHA256SUMS" | cut -d' ' -f1)
recover verify "$backup/pre" --host --digest "$pre"
recover restore "$backup/pre" "$backup/restore" --digest "$pre"
sudo cmp "$keydir/master.key" "$backup/restore/icloud_api_keys/master.key"
sudo cmp /opt/icloud-api/runtime/adaptive-1221/icloud-api "$backup/restore/host/opt/icloud-api/runtime/adaptive-1221/icloud-api"
# Restore the logical export to another, independent instance.
db=$(docker run --rm -d --network none --tmpfs /docker-entrypoint-initdb.d:ro,mode=0755 \
   --entrypoint /usr/local/bin/docker-entrypoint.sh -e POSTGRES_HOST_AUTH_METHOD=trust \
   -e POSTGRES_DB=yuond_drill icloud-api-postgres:local postgres -c listen_addresses=)
for _ in {1..60}; do
  if docker exec "$db" sh -c 'test "$(cat /proc/1/comm)" = postgres' &&
      docker exec "$db" pg_isready -q -U postgres -d yuond_drill; then break; fi
  sleep 1
done
sudo cat "$backup/pre/postgres.dump" | docker exec -i "$db" pg_restore -U postgres \
   -d yuond_drill --exit-on-error --single-transaction --no-owner --no-acl
query=$(cd "$run" && python3 -B -c 'import recovery; print(recovery.SQL)')
docker exec "$db" psql -U postgres -d yuond_drill -XAtq -v ON_ERROR_STOP=1 \
  -c "$query" | sudo cmp "$backup/pre/inventory.txt" -
docker stop -t 60 "$db"
echo "Logical export restored. All five counts and UID inventory match."
# Start the detached physical copy without the application's inode-bound
# bootstrap. No shared volumes, external connections or writer on live PGDATA.
docker run -d --name coldcheck --network none -v "$backup/restore/postgres_data:/var/lib/postgresql/data" \
  --entrypoint postgres --user 70:70 icloud-api-postgres:local \
  -D /var/lib/postgresql/data -c listen_addresses= -c unix_socket_directories=/tmp
for _ in {1..30}; do
  if docker exec coldcheck pg_isready -h /tmp -q; then break; fi
  sleep 1
done
docker exec coldcheck sh -ec '
  f=/var/lib/postgresql/data/.icloud-api-database-credentials
  export PGPASSWORD="$(sed -n 3p "$f")"
  psql -XAt -h /tmp -U "$(sed -n 1p "$f")" -d "$(sed -n 2p "$f")" -c "SELECT count(*) FROM archived_messages"
' | grep -Ex '[0-9]+'
docker stop -t 60 coldcheck
echo 'Separate cold copy opened and queried. Bringing the original PG back.'
docker start "$pg" maddy
healthy "$pg"
healthy maddy
helper_start
migrate upgrade --maintenance --backup "$backup/pre" --digest "$pre"
site install
sudo cmp /home/web/html/yuond-mail-web/index.html "$kit/dist/index.html"
curl -fsS http://127.0.0.1:20017/html -o /dev/null
test "$(docker inspect -f '{{.State.Status}}' uapi-mail-viewer)" = exited
# An explicit test marker must survive the second backup and in-place rollback.
sql -c "CREATE TABLE ci_v7_probe(val int); INSERT INTO ci_v7_probe VALUES (7);"
migrate stop --maintenance
sudo systemctl stop maddy-admin-helper.service
docker stop -t 90 maddy
recover backup "$backup/post" --maintenance --candidate yuond-v7-api
post=$(sudo sha256sum "$backup/post/SHA256SUMS" | cut -d' ' -f1)
docker start "$pg" maddy
healthy "$pg"
healthy maddy
helper_start
migrate rollback --maintenance --backup "$backup/post" --digest "$post"
site rollback
sudo grep -qx legacy /home/web/html/yuond-mail-web/index.html
test "$(sql -c 'SELECT val FROM ci_v7_probe')" = 7
test "$pgid" = "$(docker inspect -f '{{.Id}}' "$pg")"
curl -fsS http://127.0.0.1:20019/healthz | jq -e '.db==true'
test "$(docker inspect -f '{{.State.Status}}' yuond-v7-api)" = exited
migrate status
echo 'V6.6 -> V7 -> V6.6 passed with the same PG identity, post-upgrade marker, reader and React rollback'

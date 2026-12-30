#!/usr/bin/env bash
# CI only. Test the extracted distribution on an empty local Docker engine.
set +x
set -euo pipefail
umask 077
[[ $# == 2 && $1 == /* && ${RUNNER_TEMP:-} == /* &&
   ${GITHUB_ACTIONS:-} == true && ${GITHUB_EVENT_NAME:-} == push &&
   ${GITHUB_REPOSITORY:-} == TimYuhong/yuond-mail-web &&
   ( ${GITHUB_REF:-} == refs/heads/main || ${GITHUB_REF:-} == refs/heads/migration/yuond-v7-inbox ) &&
   ${RUNNER_ENVIRONMENT:-} == github-hosted && $EUID != 0 &&
   -S /var/run/docker.sock && -z ${DOCKER_HOST:-} && -z ${DOCKER_CONTEXT:-} ]] || exit 2
root=$(realpath -e -- "$1")
temp=$(realpath -e -- "$RUNNER_TEMP")
[[ $root == "$temp/"* && -s $root/dist/index.html && -s $root/dist-reader/index.html ]] || exit 2
case "$2" in
  pull) file=compose.yaml ;;
  offline) file=compose.offline.yaml ;;
  *) exit 2 ;;
esac
file=$(realpath -e -- "$root/mail-stack/icloud-api/$file")
[[ $file == "$root/"* ]] || exit 2

project="yuond7$(openssl rand -hex 10)"
clean=(env -i "PATH=$PATH" "HOME=$HOME" "DOCKER_CONFIG=${DOCKER_CONFIG:-$HOME/.docker}"
       PUBLIC_SHORT_ORIGIN=https://links.example.test)
docker_local=(docker --host unix:///var/run/docker.sock)
dc=("${docker_local[@]}" compose -p "$project" --env-file /dev/null -f "$file")
compose() { "${clean[@]}" "${dc[@]}" "$@"; }
# The official configuration uses a fixed icloud-api container name.
containers=$("${clean[@]}" "${docker_local[@]}" container ls -aq)
volumes=$("${clean[@]}" "${docker_local[@]}" volume ls -q)
[[ -z $containers && -z $volumes ]] || { echo 'Requires an empty Docker host' >&2; exit 2; }

# Validate ownership before allowing down -v. Never print the expanded config.
compose config --format json | python3 -I -c '
import json, re, sys
mode, project, root = sys.argv[1:]
config = json.load(sys.stdin)
services = config["services"]
assert set(services) == {"icloud-api", "postgres"}
for name, item in config["volumes"].items():
    assert item["name"] == project + "_" + name and not item.get("external")
for name, service in services.items():
    suffix = r"@sha256:[0-9a-f]{64}" if mode == "pull" else r":v7\.0\.0"
    image = "ghcr.io/timyuhong/yuond-mail-" + ("api" if name == "icloud-api" else name)
    assert "build" not in service and re.fullmatch(re.escape(image) + suffix, service["image"])
    for mount in service["volumes"]:
        if mount["type"] == "volume":
            assert mount["source"] in config["volumes"]
        else:
            assert (mount["type"], mount["source"], mount["target"], mount["read_only"]) == (
                "bind", root + "/dist-reader", "/app/reader", True)
assert all(p["host_ip"] == "127.0.0.1" for p in services["icloud-api"]["ports"])
assert services["postgres"]["network_mode"] == "none" and not services["postgres"].get("ports")
' "$2" "$project" "$root"

if [[ $2 == pull ]]; then compose pull; fi
trap 'compose down --volumes --timeout 75' EXIT
# Keep the generated credentials, admin path and session in process memory.
# HTTPConnection uses only loopback, with no redirects or proxy resolution.
"${clean[@]}" python3 -I - "$root" "${dc[@]}" <<'PY'
import http.client, http.cookies, json, os, pathlib, re, subprocess, sys

reader = pathlib.Path(sys.argv[1]) / "dist-reader"
dc = sys.argv[2:]
cookies = http.cookies.SimpleCookie()
csrf = ""
stage = "startup"

def capture(*args):
    return subprocess.check_output([*dc, *args], text=True, stderr=subprocess.DEVNULL).strip()

def api_exec(*args):
    return capture("exec", "-T", "icloud-api", *args)

def request(path, expected=200, payload=None):
    conn = http.client.HTTPConnection("127.0.0.1", 20017, timeout=12)
    headers = {"Origin": "http://127.0.0.1:20017",
               "Cookie": "; ".join(k+"="+v.coded_value for k, v in cookies.items())}
    if payload is not None:
        headers.update({"Content-Type": "application/json", "X-CSRF-Token": csrf})
    try:
        conn.request("GET" if payload is None else "POST", path,
                     None if payload is None else json.dumps(payload), headers)
        resp = conn.getresponse()
        if resp.status != expected:
            sys.exit(f"{stage} failed (HTTP {resp.status}, expected {expected})")
        for key, value in resp.getheaders():
            if key.lower() == "set-cookie":
                cookies.load(value)
        return resp.read()
    finally:
        conn.close()

def verify():
    global stage
    stage = "Compose startup"
    subprocess.run([*dc, "up", "-d", "--no-build", "--pull", "never",
                    "--wait", "--wait-timeout", "180"], check=True)
    stage = "readiness"
    for endpoint in ("/livez", "/readyz", "/healthz"):
        status = json.loads(request(endpoint))
        assert status["status"] == "ok"
    assert status["db"] and status["mail_events"]
    stage = "PostgreSQL and reader state (mail-check)"
    assert json.loads(api_exec("/app/mail-check"))["ok"]
    stage = "public reader"
    entry = request("/html")
    script = re.search(rb"/viewer-assets/reader-[A-Za-z0-9_-]+\.js", entry)[0].decode()
    assert request(script) == (reader / script[1:]).read_bytes()
    request("/viewer-assets/reader-00000000.js", 404)

try:
    verify()
    stage = "admin login"
    base = api_exec("cat", "/app/keys/admin-path").rstrip("/") + "/api/v1"
    inbox = base + "/mail-box/inbox"
    request(inbox, 401)
    csrf = json.loads(request(base + "/auth/csrf"))["data"]["csrf_token"]
    auth = {"username": "admin", "password": api_exec("cat", "/app/keys/admin-password")}
    csrf = json.loads(request(base + "/auth/login", payload=auth))["data"]["csrf_token"]
    assert csrf and json.loads(request(base + "/auth/session"))["data"]["csrf_token"] == csrf
    request(inbox)
    # Remove containers but preserve the volumes, then prove the DB-backed
    # session and admin path survive without logging in or bootstrapping again.
    stage = "container removal"
    subprocess.run([*dc, "down", "--timeout", "75"], check=True)
    os.environ["ICLOUD_API_INIT_EMPTY_STATE"] = "false"
    verify()
    stage = "session persistence"
    assert json.loads(request(base + "/auth/session"))["data"]["csrf_token"] == csrf
    request(inbox)
    stage = "admin logout"
    request(base + "/auth/logout", 204, {})
    request(inbox, 401)
except Exception:
    sys.exit(f"{stage} failed (private details suppressed)")
PY
printf 'OCI %s passed: healthy API and PostgreSQL, mail-check, reader, auth and session persistence\n' "$2"

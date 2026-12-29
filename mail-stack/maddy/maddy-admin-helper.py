#!/usr/bin/env python3
"""Minimal restricted host helper exposing Maddy domain admin over a Unix socket.

Only whitelisted actions are supported (`list_domains`, `add_domain`,
`provision_relay_mailbox`). Runs on the host; containers talk to it through a
mounted socket directory, so `uapi-mail-viewer` never needs the Docker socket
or any privilege.
"""

import argparse
import concurrent.futures
import contextlib
import imaplib
import json
import os
import re
import secrets
import signal
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time

try:
    import fcntl
except ImportError:  # Windows test environment
    fcntl = None

DEFAULT_SOCKET = "/run/maddy-admin/admin.sock"
DEFAULT_CONF_PATH = "/opt/maddy/data/maddy.conf"
DEFAULT_ADD_SCRIPT = "/opt/maddy/add-domain.sh"
DEFAULT_LOCK_FILE = "/run/maddy-admin/add-domain.lock"
DEFAULT_GID = 10001
DEFAULT_MADDY_CONTAINER = "maddy"
DEFAULT_IMAP_CONNECT_HOST = "127.0.0.1"
DEFAULT_IMAP_PORT = 993
DEFAULT_IMAP_SNI = "mail.example.org"

MAX_REQUEST_BYTES = 4096
CONN_TIMEOUT_S = 70.0
ADD_DOMAIN_TIMEOUT_S = 25.0
LOCK_TIMEOUT_S = 30.0
DOCKER_CMD_TIMEOUT_S = 20.0
MADDY_READY_TIMEOUT_S = 20.0
IMAP_VERIFY_TIMEOUT_S = 10.0
MAX_WORKERS = 4

DOMAIN_RE = re.compile(r"^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$")
RELAY_LOCAL_PART_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{1,31}$")
RESERVED_RELAY_LOCAL_PARTS = frozenset({
    "inbox",
    "postmaster",
    "root",
    "abuse",
    "mailer-daemon",
})
_LOCAL_DOMAINS_RE = re.compile(r"^\s*\$\(local_domains\)\s*=\s*(.*?)\s*$", re.M)
_LOCAL_ROUTING_HEADER_RE = re.compile(
    r"^([ \t]*msgpipeline[ \t]+local_routing[ \t]*\{[ \t]*\r?\n)",
    re.M,
)

# Serializes every add_domain run so concurrent requests can never race on
# maddy.conf writes or Maddy restarts.
ADD_DOMAIN_LOCK = threading.Lock()


def validate_domain(raw: str) -> str:
    """Normalize (whitespace/lowercase/leading @/edge dots) and strictly validate."""
    if not isinstance(raw, str):
        raise ValueError("domain must be a string")
    d = raw.strip().lower()
    if d.startswith("@"):
        d = d[1:]
    d = d.strip(".")
    if not d or len(d) > 253 or not DOMAIN_RE.match(d):
        raise ValueError("invalid domain")
    if any(len(label) > 63 for label in d.split(".")):
        raise ValueError("invalid domain")
    return d


def validate_relay_local_part(raw: str) -> str:
    """Normalize (strip/lowercase) and strictly validate a relay mailbox local-part."""
    if not isinstance(raw, str):
        raise ValueError("local_part must be a string")
    lp = raw.strip().lower()
    if not lp or not RELAY_LOCAL_PART_RE.fullmatch(lp):
        raise ValueError("invalid local_part")
    if ".." in lp or lp.endswith("."):
        raise ValueError("invalid local_part")
    if lp in RESERVED_RELAY_LOCAL_PARTS:
        raise ValueError("reserved local_part")
    return lp


def parse_local_domains(conf_text: str) -> list[str]:
    domains: list[str] = []
    for match in _LOCAL_DOMAINS_RE.finditer(conf_text or ""):
        for token in match.group(1).split():
            try:
                d = validate_domain(token)
            except ValueError:
                continue
            if d not in domains:
                domains.append(d)
    return domains


def ensure_relay_rule_in_conf(conf_text: str, address: str) -> tuple[str, bool]:
    """Idempotently insert `destination <address>` at the top of `msgpipeline local_routing`."""
    header_match = _LOCAL_ROUTING_HEADER_RE.search(conf_text or "")
    if header_match is None:
        raise ValueError("msgpipeline local_routing block not found in maddy.conf")

    existing_re = re.compile(
        rf"^[ \t]*destination[ \t]+{re.escape(address)}[ \t]*\{{",
        re.M | re.I,
    )
    if existing_re.search(conf_text):
        return conf_text, False

    eol = "\r\n" if header_match.group(1).endswith("\r\n") else "\n"
    rule = (
        f"    destination {address} {{{eol}"
        f"        deliver_to &local_mailboxes{eol}"
        f"    }}{eol}{eol}"
    )
    insert_at = header_match.end()
    return conf_text[:insert_at] + rule + conf_text[insert_at:], True


def _atomic_write_bytes(path: str, data: bytes) -> None:
    abs_path = os.path.abspath(path)
    parent = os.path.dirname(abs_path) or "."
    mode = None
    try:
        mode = os.stat(abs_path).st_mode & 0o777
    except OSError:
        mode = None
    fd, tmp_path = tempfile.mkstemp(prefix=".maddy.conf.tmp.", dir=parent)
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        if mode is not None:
            try:
                os.chmod(tmp_path, mode)
            except OSError:
                pass
        os.replace(tmp_path, abs_path)
    except Exception:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise


def _atomic_write_text(path: str, text: str) -> None:
    _atomic_write_bytes(path, text.encode("utf-8"))


def _resolve_lock_file(conf_path: str) -> str:
    env_lock = os.environ.get("MADDY_LOCK_FILE", "").strip()
    if env_lock:
        return env_lock
    if os.path.abspath(conf_path) == os.path.abspath(DEFAULT_CONF_PATH):
        return DEFAULT_LOCK_FILE
    parent = os.path.dirname(os.path.abspath(conf_path)) or "."
    return os.path.join(parent, "add-domain.lock")


@contextlib.contextmanager
def _cross_process_lock(lock_path: str, timeout_s: float = LOCK_TIMEOUT_S):
    """Acquire the same exclusive flock as add-domain.sh (no-op on Windows)."""
    if fcntl is None:
        yield
        return
    parent = os.path.dirname(os.path.abspath(lock_path))
    if parent:
        os.makedirs(parent, exist_ok=True)
    fh = open(lock_path, "a+")
    acquired = False
    try:
        deadline = time.monotonic() + max(0.1, float(timeout_s))
        while True:
            try:
                fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                acquired = True
                break
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    raise TimeoutError(f"timed out waiting for maddy lock: {lock_path}")
                time.sleep(0.05)
        yield
    finally:
        if acquired:
            try:
                fcntl.flock(fh.fileno(), fcntl.LOCK_UN)
            except OSError:
                pass
        try:
            fh.close()
        except OSError:
            pass


def _verify_and_replace_conf(conf_path: str, updated_text: str, container: str) -> None:
    """Write candidate config to a temp file beside maddy.conf, validate via maddy verify-config, then atomically replace."""
    abs_path = os.path.abspath(conf_path)
    parent = os.path.dirname(abs_path) or "."
    mode = None
    try:
        mode = os.stat(abs_path).st_mode & 0o777
    except OSError:
        mode = None
    fd, tmp_path = tempfile.mkstemp(prefix=".maddy.conf.tmp.", dir=parent)
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(updated_text.encode("utf-8"))
            fh.flush()
            os.fsync(fh.fileno())
        if mode is not None:
            try:
                os.chmod(tmp_path, mode)
            except OSError:
                pass
        _run_docker(
            [
                "docker",
                "exec",
                container,
                "maddy",
                "-config",
                f"/data/{os.path.basename(tmp_path)}",
                "verify-config",
            ]
        )
        os.replace(tmp_path, abs_path)
    except Exception:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise


def _scrub_secret(text: str, secret: str | None) -> str:
    if not text or not secret:
        return text
    return text.replace(secret, "***")


def _run_docker(
    args: list[str],
    *,
    input_text: str | None = None,
    timeout: float = DOCKER_CMD_TIMEOUT_S,
    secret_to_scrub: str | None = None,
) -> subprocess.CompletedProcess:
    proc = subprocess.run(
        args,
        shell=False,
        input=input_text,
        capture_output=True,
        text=True,
        timeout=timeout,
    )
    if proc.returncode != 0:
        err = _scrub_secret((proc.stderr or proc.stdout or "").strip(), secret_to_scrub)
        raise RuntimeError(
            f"command {args[:4]} failed (exit {proc.returncode})"
            + (f": {err[:300]}" if err else "")
        )
    return proc


def _wait_maddy_ready(
    container: str,
    *,
    host: str = DEFAULT_IMAP_CONNECT_HOST,
    port: int = DEFAULT_IMAP_PORT,
    timeout_s: float = MADDY_READY_TIMEOUT_S,
) -> None:
    deadline = time.monotonic() + max(1.0, float(timeout_s))
    last_reason = "not ready"
    while time.monotonic() < deadline:
        try:
            proc = subprocess.run(
                [
                    "docker",
                    "inspect",
                    "-f",
                    "{{.State.Running}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}",
                    container,
                ],
                shell=False,
                capture_output=True,
                text=True,
                timeout=5.0,
            )
            if proc.returncode == 0:
                raw = (proc.stdout or "").strip()
                parts = raw.split("|", 1)
                running = parts[0].strip().lower() == "true"
                health = parts[1].strip().lower() if len(parts) > 1 else ""
                if running and health != "unhealthy":
                    try:
                        with socket.create_connection((host, int(port)), timeout=1.0):
                            return
                    except OSError as exc:
                        last_reason = f"port {port} not ready: {exc}"
                else:
                    last_reason = f"running={running} health={health or 'none'}"
            else:
                last_reason = f"docker inspect exit {proc.returncode}"
        except Exception as exc:
            last_reason = str(exc)
        time.sleep(0.5)
    raise RuntimeError(f"maddy did not become ready within {timeout_s:.0f}s ({last_reason})")


def _verify_imaps_mailbox(
    address: str,
    password: str,
    *,
    host: str = DEFAULT_IMAP_CONNECT_HOST,
    port: int = DEFAULT_IMAP_PORT,
    sni: str = DEFAULT_IMAP_SNI,
    timeout: float = IMAP_VERIFY_TIMEOUT_S,
) -> int:
    ctx = ssl.create_default_context()

    class _SniIMAP4SSL(imaplib.IMAP4_SSL):
        def _create_socket(self, timeout=None):
            sock = imaplib.IMAP4._create_socket(self, timeout)
            return self.ssl_context.wrap_socket(sock, server_hostname=sni)

    last_exc: Exception | None = None
    for attempt in range(2):
        imap = None
        try:
            imap = _SniIMAP4SSL(host, int(port), ssl_context=ctx, timeout=timeout)
            typ, _ = imap.login(address, password)
            if typ != "OK":
                raise RuntimeError(f"IMAP login failed: {typ}")
            typ, _ = imap.select("INBOX", readonly=True)
            if typ != "OK":
                raise RuntimeError(f"IMAP SELECT INBOX failed: {typ}")
            _rtype, uv_data = imap.response("UIDVALIDITY")
            uv = 0
            if uv_data and uv_data[0]:
                raw_uv = uv_data[0]
                if isinstance(raw_uv, (bytes, bytearray)):
                    raw_uv = raw_uv.decode("ascii", "ignore")
                uv = int(str(raw_uv).strip())
            if uv <= 0:
                raise RuntimeError("missing or invalid INBOX UIDVALIDITY")
            return uv
        except (OSError, EOFError, imaplib.IMAP4.abort) as exc:
            last_exc = exc
            if attempt == 0:
                time.sleep(0.5)
                continue
            raise RuntimeError(_scrub_secret(str(exc), password)) from exc
        except Exception as exc:
            raise RuntimeError(_scrub_secret(str(exc), password)) from exc
        finally:
            if imap is not None:
                try:
                    imap.logout()
                except Exception:
                    pass
    raise RuntimeError(_scrub_secret(str(last_exc or "IMAP verify failed"), password))


def _provision_relay_mailbox(
    local_part: str,
    domain: str,
    *,
    conf_path: str,
    container: str,
    imap_connect_host: str,
    imap_port: int,
    imap_sni: str,
) -> dict:
    lock_file = _resolve_lock_file(conf_path)
    try:
        lock_ctx = _cross_process_lock(lock_file, timeout_s=LOCK_TIMEOUT_S)
    except Exception as exc:
        print(f"cannot prepare maddy lock {lock_file}: {exc}", file=sys.stderr)
        return {"ok": False, "error": "cannot acquire maddy lock"}

    try:
        with lock_ctx:
            try:
                with open(conf_path, "rb") as fh:
                    original_bytes = fh.read()
                conf_text = original_bytes.decode("utf-8", errors="replace")
            except OSError as exc:
                print(f"cannot read maddy.conf at {conf_path}: {exc}", file=sys.stderr)
                return {"ok": False, "error": "cannot read maddy.conf"}

            local_domains = parse_local_domains(conf_text)
            if domain not in local_domains:
                return {"ok": False, "error": f"domain not configured in maddy: {domain}"}

            address = f"{local_part}@{domain}"
            try:
                updated_conf, conf_changed = ensure_relay_rule_in_conf(conf_text, address)
            except ValueError as exc:
                return {"ok": False, "error": str(exc)}

            try:
                creds_proc = _run_docker(["docker", "exec", container, "maddy", "creds", "list"])
                existing_creds = {
                    ln.strip().lower()
                    for ln in (creds_proc.stdout or "").splitlines()
                    if ln.strip()
                }
                accts_proc = _run_docker(["docker", "exec", container, "maddy", "imap-acct", "list"])
                existing_accts = {
                    ln.strip().lower()
                    for ln in (accts_proc.stdout or "").splitlines()
                    if ln.strip()
                }
            except subprocess.TimeoutExpired:
                print(f"provision_relay_mailbox timed out listing accounts for {address}", file=sys.stderr)
                return {"ok": False, "error": "provision_relay_mailbox timed out"}
            except Exception as exc:
                print(f"provision_relay_mailbox precheck failed for {address}: {exc}", file=sys.stderr)
                return {"ok": False, "error": f"provision_relay_mailbox failed: {str(exc)[:200]}"}

            if address in existing_creds or address in existing_accts:
                return {"ok": False, "error": "mailbox_already_exists"}

            password = secrets.token_urlsafe(24)
            conf_written = False
            creds_created = False
            acct_created = False
            restarted = False
            try:
                if conf_changed:
                    _verify_and_replace_conf(conf_path, updated_conf, container)
                    conf_written = True

                _run_docker(
                    ["docker", "exec", "-i", container, "maddy", "creds", "create", address],
                    input_text=f"{password}\n",
                    secret_to_scrub=password,
                )
                creds_created = True

                _run_docker(["docker", "exec", container, "maddy", "imap-acct", "create", address])
                acct_created = True

                if conf_changed:
                    restarted = True
                    _run_docker(["docker", "restart", container])
                    _wait_maddy_ready(container, host=imap_connect_host, port=imap_port)

                uid_validity = _verify_imaps_mailbox(
                    address,
                    password,
                    host=imap_connect_host,
                    port=imap_port,
                    sni=imap_sni,
                )
            except subprocess.TimeoutExpired:
                _rollback_provision(
                    address=address,
                    conf_path=conf_path,
                    original_bytes=original_bytes,
                    container=container,
                    imap_connect_host=imap_connect_host,
                    imap_port=imap_port,
                    conf_written=conf_written,
                    creds_created=creds_created,
                    acct_created=acct_created,
                    restarted=restarted,
                )
                print(f"provision_relay_mailbox timed out for {address}", file=sys.stderr)
                return {"ok": False, "error": "provision_relay_mailbox timed out"}
            except Exception as exc:
                _rollback_provision(
                    address=address,
                    conf_path=conf_path,
                    original_bytes=original_bytes,
                    container=container,
                    imap_connect_host=imap_connect_host,
                    imap_port=imap_port,
                    conf_written=conf_written,
                    creds_created=creds_created,
                    acct_created=acct_created,
                    restarted=restarted,
                )
                safe_msg = _scrub_secret(str(exc), password)
                print(f"provision_relay_mailbox failed for {address}: {safe_msg}", file=sys.stderr)
                return {"ok": False, "error": f"provision_relay_mailbox failed: {safe_msg[:200]}"}

            return {
                "ok": True,
                "address": address,
                "imap_host": imap_sni,
                "imap_port": int(imap_port),
                "password": password,
                "uid_validity": int(uid_validity),
            }
    except TimeoutError as exc:
        print(f"provision_relay_mailbox lock timeout: {exc}", file=sys.stderr)
        return {"ok": False, "error": "maddy lock timed out"}


def _rollback_provision(
    *,
    address: str,
    conf_path: str,
    original_bytes: bytes,
    container: str,
    imap_connect_host: str,
    imap_port: int,
    conf_written: bool,
    creds_created: bool,
    acct_created: bool,
    restarted: bool,
) -> None:
    if acct_created:
        try:
            _run_docker(
                ["docker", "exec", "-i", container, "maddy", "imap-acct", "remove", "-y", address],
                input_text="y\n",
            )
        except Exception as rb_exc:
            print(f"rollback imap-acct remove failed for {address}: {rb_exc}", file=sys.stderr)
    if creds_created:
        try:
            _run_docker(
                ["docker", "exec", "-i", container, "maddy", "creds", "remove", "-y", address],
                input_text="y\n",
            )
        except Exception as rb_exc:
            print(f"rollback creds remove failed for {address}: {rb_exc}", file=sys.stderr)
    if conf_written:
        try:
            _atomic_write_bytes(conf_path, original_bytes)
        except Exception as rb_exc:
            print(f"rollback maddy.conf restore failed for {address}: {rb_exc}", file=sys.stderr)
        if restarted:
            try:
                _run_docker(["docker", "restart", container])
                _wait_maddy_ready(container, host=imap_connect_host, port=imap_port)
            except Exception as rb_exc:
                print(f"rollback maddy restart failed for {address}: {rb_exc}", file=sys.stderr)


def handle_request(
    payload: dict,
    *,
    conf_path: str | None = None,
    add_domain_script: str | None = None,
) -> dict:
    if not isinstance(payload, dict):
        return {"ok": False, "error": "payload must be a JSON object"}

    action = payload.get("action")

    if action == "list_domains":
        path = conf_path or os.environ.get("MADDY_CONF_PATH", DEFAULT_CONF_PATH)
        try:
            with open(path, "r", encoding="utf-8", errors="replace") as fh:
                text = fh.read()
        except OSError as exc:
            print(f"cannot read maddy.conf at {path}: {exc}", file=sys.stderr)
            return {"ok": False, "error": "cannot read maddy.conf"}
        return {"ok": True, "domains": parse_local_domains(text)}

    if action == "add_domain":
        try:
            domain = validate_domain(payload.get("domain"))
        except ValueError:
            return {"ok": False, "error": "invalid domain"}
        script = add_domain_script or os.environ.get("MADDY_ADD_DOMAIN_SCRIPT", DEFAULT_ADD_SCRIPT)
        try:
            with ADD_DOMAIN_LOCK:
                proc = subprocess.run(
                    [script, domain],
                    shell=False,
                    capture_output=True,
                    text=True,
                    timeout=ADD_DOMAIN_TIMEOUT_S,
                )
        except subprocess.TimeoutExpired:
            print(
                f"add-domain timed out after {ADD_DOMAIN_TIMEOUT_S}s for {domain}",
                file=sys.stderr,
            )
            return {"ok": False, "error": "add-domain script timed out"}
        except Exception as exc:
            print(f"failed to run add-domain script for {domain}: {exc!r}", file=sys.stderr)
            return {"ok": False, "error": "failed to run add-domain script"}
        stdout = (proc.stdout or "").strip()
        stderr = (proc.stderr or "").strip()
        if proc.returncode != 0:
            # Full script output stays in the host journal; callers get a concise error.
            print(
                f"add-domain failed for {domain} (exit {proc.returncode})\n"
                f"--- stdout ---\n{stdout}\n--- stderr ---\n{stderr}",
                file=sys.stderr,
            )
            return {
                "ok": False,
                "error": f"add-domain script failed (exit {proc.returncode})",
            }
        return {
            "ok": True,
            "domain": domain,
            "mailbox": f"inbox@{domain}",
            "output": stdout[:4000],
        }

    if action == "provision_relay_mailbox":
        try:
            domain = validate_domain(payload.get("domain"))
        except ValueError:
            return {"ok": False, "error": "invalid domain"}
        try:
            local_part = validate_relay_local_part(payload.get("local_part"))
        except ValueError as exc:
            return {"ok": False, "error": str(exc)}
        path = conf_path or os.environ.get("MADDY_CONF_PATH", DEFAULT_CONF_PATH)
        container = os.environ.get("MADDY_CONTAINER", DEFAULT_MADDY_CONTAINER)
        imap_connect_host = os.environ.get("MADDY_IMAP_CONNECT_HOST", DEFAULT_IMAP_CONNECT_HOST)
        imap_port = int(os.environ.get("MADDY_IMAP_PORT", str(DEFAULT_IMAP_PORT)))
        imap_sni = os.environ.get("MADDY_IMAP_SNI", DEFAULT_IMAP_SNI)
        with ADD_DOMAIN_LOCK:
            return _provision_relay_mailbox(
                local_part,
                domain,
                conf_path=path,
                container=container,
                imap_connect_host=imap_connect_host,
                imap_port=imap_port,
                imap_sni=imap_sni,
            )

    return {"ok": False, "error": "unknown action"}


def _read_request(conn: socket.socket) -> dict:
    buf = b""
    while b"\n" not in buf and len(buf) <= MAX_REQUEST_BYTES:
        chunk = conn.recv(1024)
        if not chunk:
            break
        buf += chunk
    if len(buf) > MAX_REQUEST_BYTES:
        raise ValueError("request too large")
    line = buf.split(b"\n", 1)[0].strip()
    if not line:
        raise ValueError("empty request")
    payload = json.loads(line.decode("utf-8"))
    if not isinstance(payload, dict):
        raise ValueError("payload must be a JSON object")
    return payload


def _handle_connection(
    conn: socket.socket, *, conf_path: str | None, add_domain_script: str | None
) -> None:
    try:
        conn.settimeout(CONN_TIMEOUT_S)
        try:
            payload = _read_request(conn)
            resp = handle_request(
                payload, conf_path=conf_path, add_domain_script=add_domain_script
            )
        except ValueError as exc:
            resp = {"ok": False, "error": str(exc)}
        except Exception as exc:
            print(f"connection handler error: {exc!r}", file=sys.stderr)
            resp = {"ok": False, "error": "internal error"}
        conn.sendall((json.dumps(resp, ensure_ascii=False) + "\n").encode("utf-8"))
    except OSError:
        pass
    finally:
        try:
            conn.close()
        except OSError:
            pass


def _is_root() -> bool:
    return hasattr(os, "geteuid") and os.geteuid() == 0


def _apply_perm(fn, args: tuple, *, strict: bool, what: str) -> None:
    try:
        fn(*args)
    except OSError as exc:
        if strict:
            raise RuntimeError(f"failed to set {what}: {exc}") from exc


def prepare_socket_dir(sock_dir: str, gid: int) -> None:
    """Create socket dir and set 0750 + group; fail fast when running as root."""
    root = _is_root()
    os.makedirs(sock_dir, exist_ok=True)
    if hasattr(os, "chown"):
        _apply_perm(os.chown, (sock_dir, -1, gid), strict=root, what="socket directory group")
    _apply_perm(os.chmod, (sock_dir, 0o750), strict=root, what="socket directory mode")


def secure_socket_path(socket_path: str, gid: int) -> None:
    """Set socket 0660 + group; fail fast when running as root."""
    root = _is_root()
    if hasattr(os, "chown"):
        _apply_perm(os.chown, (socket_path, -1, gid), strict=root, what="socket group")
    _apply_perm(os.chmod, (socket_path, 0o660), strict=root, what="socket mode")


def _reject_connection(conn: socket.socket, message: str) -> None:
    try:
        conn.settimeout(1.0)
    except OSError:
        pass
    try:
        conn.sendall((json.dumps({"ok": False, "error": message}) + "\n").encode("utf-8"))
    except OSError:
        pass
    finally:
        try:
            conn.close()
        except OSError:
            pass


def dispatch_connection(
    conn: socket.socket,
    executor: concurrent.futures.ThreadPoolExecutor,
    slots: threading.BoundedSemaphore,
    *,
    conf_path: str | None,
    add_domain_script: str | None,
) -> bool:
    """Submit one connection to the bounded pool; reject cleanly when saturated."""
    if not slots.acquire(blocking=False):
        _reject_connection(conn, "server busy")
        return False

    def _run() -> None:
        try:
            _handle_connection(
                conn, conf_path=conf_path, add_domain_script=add_domain_script
            )
        finally:
            slots.release()

    try:
        executor.submit(_run)
    except RuntimeError:
        slots.release()
        _reject_connection(conn, "server unavailable")
        return False
    return True


def serve(
    socket_path: str,
    *,
    gid: int = DEFAULT_GID,
    conf_path: str | None = None,
    add_domain_script: str | None = None,
    max_workers: int = MAX_WORKERS,
) -> None:
    sock_dir = os.path.dirname(os.path.abspath(socket_path))
    prepare_socket_dir(sock_dir, gid)

    if os.path.exists(socket_path):
        os.unlink(socket_path)

    server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        server.bind(socket_path)
        secure_socket_path(socket_path, gid)
        server.listen(8)
    except Exception:
        server.close()
        try:
            os.unlink(socket_path)
        except OSError:
            pass
        raise

    def _stop(signum, frame):
        raise SystemExit(0)

    signal.signal(signal.SIGTERM, _stop)
    signal.signal(signal.SIGINT, _stop)

    executor = concurrent.futures.ThreadPoolExecutor(
        max_workers=max_workers, thread_name_prefix="maddy-admin"
    )
    slots = threading.BoundedSemaphore(max_workers)
    try:
        while True:
            try:
                conn, _ = server.accept()
            except SystemExit:
                raise
            except OSError:
                continue
            dispatch_connection(
                conn,
                executor,
                slots,
                conf_path=conf_path,
                add_domain_script=add_domain_script,
            )
    finally:
        executor.shutdown(wait=False, cancel_futures=True)
        server.close()
        try:
            os.unlink(socket_path)
        except OSError:
            pass


def main() -> None:
    parser = argparse.ArgumentParser(description="Restricted Maddy domain admin helper")
    parser.add_argument(
        "--socket",
        default=os.environ.get("MADDY_ADMIN_SOCKET", DEFAULT_SOCKET),
    )
    parser.add_argument(
        "--gid",
        type=int,
        default=int(os.environ.get("MADDY_ADMIN_GID", DEFAULT_GID)),
    )
    parser.add_argument("--conf", default=os.environ.get("MADDY_CONF_PATH", DEFAULT_CONF_PATH))
    parser.add_argument(
        "--add-script",
        default=os.environ.get("MADDY_ADD_DOMAIN_SCRIPT", DEFAULT_ADD_SCRIPT),
    )
    args = parser.parse_args()
    try:
        serve(args.socket, gid=args.gid, conf_path=args.conf, add_domain_script=args.add_script)
    except RuntimeError as exc:
        print(f"maddy-admin-helper startup failed: {exc}", file=sys.stderr)
        raise SystemExit(1)


if __name__ == "__main__":
    main()

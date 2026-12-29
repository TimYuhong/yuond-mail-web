#!/usr/bin/env python3
import gzip
import json
import os
import shutil
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

BACKUP_DIR = Path("/opt/backups/postgres")
RETAIN_DAYS = 7

BACKUP_DIR.mkdir(parents=True, exist_ok=True)
os.chmod(BACKUP_DIR, 0o700)

raw = subprocess.check_output(
    [
        "docker", "exec", "uapi-mail-viewer", "python3", "-c",
        "import json, os, psycopg; from app.db import discover_pg_conninfo; "
        "ci = discover_pg_conninfo(os.environ['PG_SOCKET_DIR'], os.environ['PG_CREDENTIALS_FILE']); "
        "print(json.dumps(psycopg.conninfo.conninfo_to_dict(ci)))",
    ],
    text=True,
)
info = json.loads(raw)
ts = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
out_path = BACKUP_DIR / f"icloud-api-{ts}.sql.gz"
tmp_path = BACKUP_DIR / f".icloud-api-{ts}.sql.gz.tmp.{os.getpid()}"

try:
    proc = subprocess.Popen(
        [
            "docker", "exec",
            "-e", f"PGPASSWORD={info['password']}",
            "icloud-api-postgres-1",
            "pg_dump",
            "-h", "/var/run/postgresql",
            "-U", info["user"],
            "-d", info["dbname"],
            "--no-owner",
            "--no-privileges",
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    os.umask(0o077)
    with gzip.open(tmp_path, "wb", compresslevel=9) as gz:
        assert proc.stdout is not None
        shutil.copyfileobj(proc.stdout, gz, length=65536)
    err = proc.stderr.read().decode("utf-8", errors="replace") if proc.stderr else ""
    rc = proc.wait()
    if rc != 0:
        raise RuntimeError(f"pg_dump exited {rc}: {err.strip()}")
    # Verify gzip integrity
    subprocess.check_call(["gzip", "-t", str(tmp_path)])
    os.chmod(tmp_path, 0o600)
    os.replace(tmp_path, out_path)
finally:
    if tmp_path.exists():
        tmp_path.unlink(missing_ok=True)

cutoff = time.time() - RETAIN_DAYS * 86400
for f in BACKUP_DIR.glob("icloud-api-*.sql.gz"):
    try:
        if f.stat().st_mtime < cutoff:
            f.unlink()
    except OSError:
        pass

print(f"{datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')} backup ok: {out_path} ({out_path.stat().st_size} bytes)")

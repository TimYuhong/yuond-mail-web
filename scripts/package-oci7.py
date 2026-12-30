#!/usr/bin/env python3
"""Stage the v7.0.0 image-only deployment files, without frontend assets."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile


API = "mail-stack/icloud-api"
BASE = f"{API}/compose.yaml"
FILES = (
    f"{API}/.env.example",
    f"{API}/compose.production.yaml",
    BASE,
    "mail-stack/maddy/add-domain.sh",
    "mail-stack/maddy/compose.yaml",
    "mail-stack/maddy/maddy-admin-helper.service",
    "mail-stack/maddy/maddy.conf",
    "mail-stack/maddy/run-prune.sh",
    "mail-stack/maddy/sync-cert.sh",
    "mail-stack/nginx/console.conf.example",
    "mail-stack/nginx/links.conf.example",
    "scripts/console-release.mjs",
)
# Bind these templates to release 19528c6, including the sample .env and
# Maddy configuration. Never package local customizations or walk data dirs.
TEMPLATE_SHA256 = "b6f6028da81a3ec375e81b788ce13fadf612d29b4aa327b3dcf16f225d048d9a"
REPOS = {
    "icloud-api": "ghcr.io/timyuhong/yuond-mail-api",
    "postgres": "ghcr.io/timyuhong/yuond-mail-postgres",
}


def read_templates(source):
    files = {}
    manifest = hashlib.sha256()
    for name in sorted(FILES):
        path = source / name
        if path.resolve() != path or not path.is_file():
            raise SystemExit(f"Expected regular file at {path}")
        files[name] = path.read_bytes()
        manifest.update(name.encode() + b"\0" + hashlib.sha256(files[name]).digest())
    if manifest.hexdigest() != TEMPLATE_SHA256:
        raise SystemExit("Deployment templates differ from the v7.0.0 release")
    return files


def render(template, images):
    # Preserve Compose interpolation and comments for the server's .env.
    for service, original in (
        ("icloud-api", "${YUOND_API_IMAGE:-icloud-api:local}"),
        ("postgres", "icloud-api-postgres:local"),
    ):
        pattern = r"^    build:\n(?:      .*\n)+    image: " + re.escape(original) + "$"
        template, count = re.subn(pattern, f"    image: {images[service]}", template, flags=re.M)
        if count != 1:
            raise SystemExit(f"Unexpected build block for {service}")
    return template.encode()


def config(directory, base, production=False):
    binary = os.environ.get("DOCKER_COMPOSE_BIN")
    command = [binary] if binary else ["docker", "compose"]
    command += ["--env-file", os.devnull, "-p", "yuond-check", "-f", "-"]
    env = {"PATH": os.environ["PATH"], "HOME": str(directory.parents[2])}
    if production:
        command += ["-f", "compose.production.yaml"]
        env.update(
            PUBLIC_SHORT_ORIGIN="https://links.example.test",
            YUOND_API_IMAGE="ignored:local",
            ICLOUD_API_VIEWER_VOLUME="/srv/example-viewer",
            ICLOUD_API_INIT_EMPTY_STATE="false",
        )
    result = subprocess.run(
        command + ["config", "--format", "json"],
        input=base, cwd=directory, env=env, stdout=subprocess.PIPE, check=True,
    )
    return json.loads(result.stdout)


def verify(stage, original, variants):
    directory = stage / API
    for production in (False, True):
        expected = config(directory, original, production)
        if expected["services"].keys() != REPOS.keys():
            raise SystemExit("Unexpected v7.0.0 service list")
        for service in expected["services"].values():
            del service["build"]
        for name, images in variants.items():
            for service, image in images.items():
                expected["services"][service]["image"] = image
            actual = config(directory, (directory / name).read_bytes(), production)
            if actual != expected:
                raise SystemExit(f"Compose model drift in {name} (production={production})")
    maddy = stage / "mail-stack/maddy"
    model = config(maddy, (maddy / "compose.yaml").read_bytes())
    if any("build" in service for service in model["services"].values()):
        raise SystemExit("Maddy must use a prebuilt image")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--api", required=True)
    parser.add_argument("--postgres", required=True)
    args = parser.parse_args()
    if args.out.is_symlink() or (args.out.exists() and (not args.out.is_dir() or any(args.out.iterdir()))):
        parser.error("--out must be absent or an empty directory")
    pinned = {"icloud-api": args.api, "postgres": args.postgres}
    for service, repo in REPOS.items():
        if not re.fullmatch(re.escape(repo) + "@sha256:[0-9a-f]{64}", pinned[service]):
            parser.error(f"Expected a pinned image digest for {repo}")
    variants = {
        "compose.yaml": pinned,
        "compose.offline.yaml": {service: repo + ":v7.0.0" for service, repo in REPOS.items()},
    }
    files = read_templates(args.source.resolve())
    original = files[BASE]
    for name, images in variants.items():
        files[f"{API}/{name}"] = render(original.decode(), images)
    with tempfile.TemporaryDirectory() as temp:
        stage = Path(temp) / "deployment"
        for name, data in files.items():
            path = stage / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
            path.chmod(0o755 if name.endswith(".sh") else 0o644)
        verify(stage, original, variants)
        shutil.copytree(stage, args.out, dirs_exist_ok=True)
    print(f"Verified both image-only Compose variants and Maddy, staged {len(files)} files")


if __name__ == "__main__":
    main()

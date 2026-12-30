#!/bin/sh
# Run only in the build stage. No Python or mail database in the web container.
set -eu
case "${1-}" in /*) ;; *) echo 'Pass an absolute output directory' >&2; exit 2 ;; esac
script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
python3 -B - "$script_dir/../mail-stack/uapi-mail-viewer/app/public_view.py" "$1" <<'PY'
import html
import json
from pathlib import Path
import runpy
import sys

source = runpy.run_path(sys.argv[1])
out = Path(sys.argv[2])
out.mkdir(parents=True, exist_ok=True)
address = "YUOND<recipient>"
def export(name, page):
    if page.count("<script>") != 1 or page.count("</script>") != 1:
        raise ValueError("legacy reader script changed")
    body = page.replace("<html ", '<html data-reader-legacy="v1" ', 1)
    (out / name).write_text(body, encoding="utf-8", newline="\n")

export("entry.html", source["render_public_token_entry_page"]())
for short in (True, False):
    page = source["render_public_view_page"](address, "TOKEN_SENTINEL", short_code="SHORT_SENTINEL" if short else None)
    # Credentials are read only in this document, never copied into rendered HTML.
    page = page.replace('"TOKEN_SENTINEL"', '(new URLSearchParams(location.search).get("token") || "").trim()')
    page = page.replace('"SHORT_SENTINEL"', 'location.pathname.split("/")[2]')
    page = page.replace(html.escape(address), "__ADDRESS_HTML__")
    page = page.replace(json.dumps(address).replace("<", "\\u003c"), "__ADDRESS_JSON__")
    if page.count("__ADDRESS_HTML__") != 2 or page.count("__ADDRESS_JSON__") != 1 or "SENTINEL" in page:
        raise ValueError("legacy placeholder mismatch")
    export("short.html" if short else "token.html", page)
PY

"""Generate deterministic legacy read-state transitions on a private RAM database."""

from contextlib import closing
from datetime import datetime
import json
from pathlib import Path
from random import Random
import sys
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tests/.v76-reference/mail-stack/uapi-mail-viewer"))
from app import db

# Both aliases receive all three archive IDs. Each write sees a different
# second, so a duplicate that accidentally changes read_at is detectable.
ops = [
    ("preview", 1, 1),
    ("open", 1, 1),
    ("open", 1, 1),
    ("preview", 2, 1),
    ("html", 2, 1),
    ("unread", 1, 1),
    ("unread", 1, 1),
    ("open", 1, 1),
]
rng = Random(72)
ops.extend(
    (rng.choice(("open", "html", "preview", "unread")), rng.randint(1, 2), rng.randint(1, 3))
    for _ in range(256)
)
steps = []
with closing(db.ReadStateStore(":memory:")) as state, patch.object(db, "datetime") as clock:
    for second, (op, alias, message) in enumerate(ops, start=1_800_000_000):
        clock.now.return_value = datetime.fromtimestamp(second, db.timezone.utc)
        if op == "unread":
            state.unmark_read(alias, message)
        elif op in ("open", "html"):
            state.mark_read(alias, [message])
        rows = (
            state._require_conn()
            .execute("SELECT alias_id,message_id,read_at FROM read_messages ORDER BY alias_id,message_id")
            .fetchall()
        )
        steps.append(dict(op=op, alias=alias, message=message, second=second, rows=rows))
json.dump(steps, sys.stdout)

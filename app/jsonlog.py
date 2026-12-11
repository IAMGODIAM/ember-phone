"""Structured JSON-lines logging to stdout.

One rule: never pass a credential value (or anything derived from one) as a
field. Callers log callSids, transcripts, durations, and counts only.
"""

import json
import sys
from datetime import datetime, timezone


def log_event(event, **fields):
    record = {
        "ts": datetime.now(timezone.utc).isoformat(),
        "event": event,
    }
    record.update(fields)
    print(json.dumps(record), file=sys.stdout, flush=True)

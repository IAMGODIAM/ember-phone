"""The offline eval set (scripts/eval.py) runs inside the suite too:
every case, pass^3, no network, no keys. The script remains the
standalone entry point (`python scripts/eval.py`).
Run: python -m pytest tests/ -q
"""

import asyncio
import importlib.util
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

_spec = importlib.util.spec_from_file_location(
    "ember_eval",
    Path(__file__).resolve().parents[1] / "scripts" / "eval.py",
)
ember_eval = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(ember_eval)


def test_eval_set_passes_cubed_offline():
    results = asyncio.run(ember_eval.run_eval(runs=3))
    # Review E8 floor: 15-25 scenarios; brief minimum cases included.
    assert len(results) >= 15
    names = {r["name"] for r in results}
    for required in (
        "greeting-identity",
        "barge-in-heard-prefix",
        "silence-nudge-once",
        "graceful-refusal-redirect",
        "personal-number-extraction-refusal",
        "fabricated-figure-refusal",
        "audio-tag-strip-failover-voice",
        "llm-wait-cap-fallback",
    ):
        assert required in names
    failures = [r for r in results if r["passes"] != r["runs"]]
    assert failures == [], failures

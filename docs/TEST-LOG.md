# Test-call log

Fill one row per call. No transcripts of judges; session summaries only.

## Pre-call checks (SPEC.md §6.1)

| Check | Result | Date | Notes |
|---|---|---|---|
| P0 `GET /health` → `{"ok": true}`, 200, <500 ms | | | |
| P1 `POST /voice` returns TwiML with the Ember voice string | | | |
| P2 WebSocket handshake without relay secret rejected | | | |
| P3 Groq probe: streamed completion, first token <2 s | | | |
| P4 unit tests pass (`pytest tests/ -q`) | | | |

## Scripted test calls (SPEC.md §6.2)

| Call | Date | Caller | Duration | Gates passed / failed | Notes |
|---|---|---|---|---|---|
| T1 identity + Miami | | | | | |
| T2 barge-in | | | | | |
| T3 silence (15 s) | | | | | |
| T4 rapid questions | | | | | |
| T5 refusal + redirect | | | | | |

## Prompt-tuning pass (SPEC.md §6.4)

| Date | Change made | Re-run T1 | Re-run T2 |
|---|---|---|---|
| | | | |

## Demo rehearsal (SPEC.md §6.5)

| Date | Duration | Clean end-to-end? | Notes |
|---|---|---|---|
| | | | |

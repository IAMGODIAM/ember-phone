# Ember — a voice-first persona on the phone

Call Ember and she answers. Ember is a Track 2 (Voice-First NPC) entry for the
[Twilio Voice AI Hackathon](https://twilio.devpost.com/): a character who holds
a natural phone conversation, built on Twilio Conversation Relay with the
team's own LLM backend.

**Call it: +1 762-362-5283**

## How it works

```
Caller dials +1 762-362-5283
  → Twilio Voice (PSTN)
  → Number Voice Configuration → TwiML App
  → POST /voice returns <ConversationRelay> TwiML
  → Conversation Relay opens wss://<host>/relay
  → Deepgram STT transcribes the caller → WebSocket `prompt`
  → Server: Ember system prompt → Groq (gpt-oss-20b, streamed)
  → Server streams tokens back as `text` messages
  → Relay: ElevenLabs TTS speaks Ember's voice (Ember Alt2, v4)
  → Caller barges in → Relay sends `interrupt` → LLM stream aborts
```

Twilio owns the carrier, call control, STT, TTS, turn detection, interruption,
and session management. We own the TwiML, the WebSocket server, the Ember
system prompt, conversation memory, the LLM call, and the logging.

- **Voice:** ElevenLabs is Conversation Relay's default TTS provider. Ember's
  voice is her own commissioned ElevenLabs voice (Alt2), not a stock voice.
- **Brain:** Groq free tier, `openai/gpt-oss-20b`, with
  `qwen/qwen3.8-27b` as the automatic fallback on 429/5xx. The persona
  and dialogue logic are ours; the model is an open-weight model served by
  Groq. (Model swap 2026-12-10: the SPEC §3.2 Llama names do not exist on
  this Groq account. P3's first-token latency bar is not yet passed on the
  live models — see `docs/TEST-LOG.md` when it is measured.)
- **The beat:** Ember is tending two seedlings on her imagined Miami
  windowsill — a mango and a key lime — and only one fits the good light
  in her one clay pot. She learns the caller's name, asks them to pick,
  commits to the pick, and near the end tells them what their choice
  did (their name goes on the pot) and why to call back tomorrow. The
  state — name, stage, choice, consequence pending — lives in the relay
  loop (`app/beat.py`), outside the LLM, injected as a private context
  block each turn; code owns the transitions, the model fills the
  language, and no extra LLM call is spent per turn. Ignore the beat
  and she re-offers once, then drops it and just talks. Memory is
  per-call only, so the call-back line honestly asks the caller to
  remind her of their pick.
- **Hosting:** the server runs on the team's own seat, exposed through a free
  Cloudflare Tunnel. No new spend anywhere in the stack.
- **Failover, in order:** first hop is Conversation Relay's native
  `<Failover>` element on attempt 1 — if ElevenLabs TTS or Deepgram STT
  fails mid-call, Twilio switches in-session to the Google backup voice
  (`en-US-Journey-O`) and Google `telephony` transcription, call stays up.
  If the session still ends on a provider error, the `/relay-ended`
  handler branches on `ErrorCode` and rebuilds the session with the next
  provider (ElevenLabs → Google → Amazon `Joanna-Neural` for TTS, Deepgram
  → Google for STT, max 3 attempts), then a closing `<Say>` goodbye. A
  failover-voice call keeps the persona but not Ember's voice; it is never
  the demo take.

## Run it locally

```bash
python -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env   # fill in GROQ_API_KEY, RELAY_SECRET, PUBLIC_HOST
uvicorn app.main:app --host 0.0.0.0 --port 8000 --no-access-log
```

Smoke test (a dummy relay secret is fine locally — start the server with
the same value):

```bash
RELAY_SECRET=dummy-secret PUBLIC_HOST=127.0.0.1:8000 \
  python scripts/smoke.py --mock-call
```

Unit tests (no live calls, no credentials):

```bash
python -m pytest tests/ -q
```

Offline eval set (fake-Twilio WebSocket harness + stubbed LLM driving the
real relay loop; 21 choreography, persona-break, and stateful-beat cases
scored pass^3 —
three runs each, all must pass; no network, no keys, $0):

```bash
python scripts/eval.py
```

The eval measures loop choreography for real (barge-in heard-prefix,
silence nudge, 12 s wait-cap fallback, audio-tag strip on failover
voices); ear-measured latency (TTFA p50/p95) and cut-off rate measure on
live calls only and are reported NOT MEASURED offline.

## Deploy

1. Start the server on the seat under a supervisor that restarts it.
   Run uvicorn with `--no-access-log`: the relay secret rides in request
   URLs, and the access log records full URLs.
2. Expose it with Cloudflare Tunnel on a subdomain of `e5enclave.com`;
   set `PUBLIC_HOST` to that hostname.
3. Generate the relay secret (`python3 -c "import secrets;
   print(secrets.token_urlsafe(32))"`) and create a TwiML App (Console →
   Builder tools → TwiML host & config → TwiML apps) with Voice URL
   `https://<PUBLIC_HOST>/voice?secret=<RELAY_SECRET>`. The server checks
   that secret — constant-time, fail-closed — on `/voice`, `/relay-ended`,
   and the Relay WebSocket; the TwiML it returns carries the secret onward
   to the callback and socket URLs. Twilio signature validation is not
   used: it needs the account's literal auth token, which this server
   never holds.
4. Point +1 762-362-5283's Voice Configuration at that TwiML App.
   **Record the number's current configuration verbatim before changing it**
   (rollback is restoring it): as of 2026-12-11 the primary and backup
   voice handlers are both the Function "E5 Inbound", path `/voice`, and
   the status callback is cleared.
5. Set `GROQ_API_KEY` (runtime surrogate) and `RELAY_SECRET` in the server
   process environment at start (never in a file or the repo).

## Test

See `docs/TEST-LOG.md`. No demo is recorded until the pre-call checks
(P0–P4) and the five scripted test calls (T1–T5) all pass, plus one full
unscripted 2-minute call runs clean.

## License

MIT — see `LICENSE`. Built by E5 Enclave Inc. for the Twilio Voice AI
Hackathon, Track 2.

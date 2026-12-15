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
- **Hosting:** the server runs on the team's own seat, exposed through a free
  Cloudflare Tunnel. No new spend anywhere in the stack.

## Run it locally

```bash
python -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env   # fill in GROQ_API_KEY, TWILIO_AUTH_TOKEN, PUBLIC_HOST
uvicorn app.main:app --host 0.0.0.0 --port 8000
```

Smoke test (dummy Twilio token is fine locally):

```bash
TWILIO_AUTH_TOKEN=dummy-token PUBLIC_HOST=127.0.0.1:8000 \
  python scripts/smoke.py --mock-call
```

Unit tests (no live calls, no credentials):

```bash
python -m pytest tests/ -q
```

## Deploy

1. Start the server on the seat under a supervisor that restarts it.
2. Expose it with Cloudflare Tunnel on a subdomain of `e5enclave.com`;
   set `PUBLIC_HOST` to that hostname.
3. Create a TwiML App (Console → Builder tools → TwiML host & config →
   TwiML apps) with Voice URL `https://<PUBLIC_HOST>/voice`.
4. Point +1 762-362-5283's Voice Configuration at that TwiML App.
   **Record the number's current configuration verbatim before changing it**
   (rollback is restoring it): as of 2026-12-09 it is a Webhook, HTTP POST.
5. Set `GROQ_API_KEY` and `TWILIO_AUTH_TOKEN` in the server process
   environment at start (runtime surrogates; never in a file or the repo).

## Test

See `docs/TEST-LOG.md`. No demo is recorded until the pre-call checks
(P0–P4) and the five scripted test calls (T1–T5) all pass, plus one full
unscripted 2-minute call runs clean.

## License

MIT — see `LICENSE`. Built by E5 Enclave Inc. for the Twilio Voice AI
Hackathon, Track 2.

# Ember — a voice-first persona on the phone

Call Ember and she answers. Ember is a Track 2 (Voice-First NPC) entry for the
[Twilio Voice AI Hackathon](https://twilio.devpost.com/): a character who holds
a natural phone conversation, with her own exact voice, a stateful story beat,
consent-first memory, and a tier-gated tool registry for authenticated callers.

**Call it (testing number): +1 762-362-5283**

## License

MIT — see [`LICENSE`](LICENSE). Copyright (c) 2026 E5 Enclave Inc.

## Current live shape (synced 2026-12-24)

The judged path runs on a Cloudflare Worker (`worker/worker.js`, Durable
Objects for call state); the Python server (`app/`) is the original behavior
contract the Worker ports. Two Twilio lanes:

- **Media Streams — exact voice (live since 2026-12-17, ear-verified).**
  Twilio `<Connect><Stream>` carries mulaw 8 kHz audio to the Worker, which
  bridges Deepgram streaming STT, the LLM, and ElevenLabs streaming TTS on
  the team's own key — so Ember speaks in her own commissioned voice, not a
  catalog substitute. Conversation Relay remains the failover lane (catalog
  voice primary there, then Google, then Amazon), because Relay synthesizes
  from Twilio's ElevenLabs inventory and cannot reach a workspace voice.
- **Brain:** Groq, `qwen/qwen3.8-27b` primary with `openai/gpt-oss-120b`
  fallback (brain flip 2026-12-17, measured on Worker egress). The persona
  and dialogue logic are ours; the model is an open-weight model served by
  Groq. Latency, stated plainly: an early probe measured an 86 ms median
  first token on a one-token prompt (N=5, Worker egress, 2026-12-17); the
  full persona prompt ran 151–269 ms first-token in the same probe. That
  86 ms figure is not a headline claim. A persona-path re-measure at N≥30
  is NOT MEASURED yet (attempted 2026-12-24, blocked by the Groq daily
  request cap), and live-call time-to-first-audio p50/p95 is NOT MEASURED
  yet either.
- **The beat + callback:** Ember is tending two seedlings on her imagined
  Miami windowsill — a mango and a key lime — and only one fits the good
  light in her one clay pot. Code owns the state machine (name, stage,
  choice, consequence); the model fills the language. Ignore the beat and
  she re-offers once, then drops it and just talks. Callback fix
  2026-12-24: "it's Maya" / "it is Maya" name capture repaired, and
  mango/lime/citrus/seedling can no longer be captured as the caller's name
  (previously a bare answer could make her address the caller as "Mango").
  Simulated callback suite: 8 scenarios × 3 runs, all pass; Worker suite
  65/65, Python beat suite 13/13. Live-call beat completion rate is
  NOT MEASURED.
- **Memory, consent-first:** strangers (Tier 0) get persona chat only — no
  memory read or write. Cross-call memory unlocks only at Tier 1:
  caller-ID hash match **and** a spoken passphrase, both code-enforced,
  and only after explicit spoken consent ("yes" stores consent; "no" is
  stored and honored). Callers can ask "what do you remember?" and say
  "forget …" to delete. Facts expire (180 days; unverified claims 30).
  Caller identity is stored only as a salted hash, never a raw number.
  Wrong passphrase, unknown caller, and missing fact all get the same
  uniform deflection — no existence oracle.
- **Jarvis tools (authenticated tier only):** a deterministic, code-routed
  tool registry — time, weather, fleet/dispatch status, mail counts,
  digest, calendar summary, scheduling drafts. Read-only and draft-only by
  construction: send/spend/publish/disclose tools are absent from the
  registry, so hostile asks deflect uniformly. The LLM proposes nothing
  here; routing is code, results are relayed plainly with nothing added.
  Tier-0 callers never reach a tool.
- **Silence + latency instrumentation:** 15 s after the greeting or her
  last speech, Ember nudges once per silence period ("Still there? I'm
  here when you're ready.") on both the Media Streams and Relay paths;
  caller speech resets the period, and she never nudges over her own
  speech or processing. Stream turns log TTFA and a first-sentence
  stamp (exact/upper/censored structural bounds); live median/p90 is
  NOT MEASURED yet.
- **Overflow brain (dark):** a Workers AI `gpt-oss-120b` rung sits
  behind the Groq ladder behind a flag that is off by default; the
  judged path is unchanged while it is off.

## How it works

```
Caller dials +1 762-362-5283
  → Twilio Voice (PSTN) → TwiML App → POST /voice (Worker)
  → Media Streams lane: <Connect><Stream> → StreamCall Durable Object
      Deepgram STT → beat/memory/tool gates (code) → Groq (streamed)
      → ElevenLabs stream-input TTS (exact Ember voice) → caller
  → Relay failover lane: <ConversationRelay> → RelayCall Durable Object
      Deepgram STT → same gates → Groq → catalog-voice TTS, native
      <Failover> to Google, then manual provider chain on session error
```

Secrets live only in the Worker's KV store, generated or pasted in-Worker;
none are in this repo. Secret-gated routes fail closed, and secret-bearing
URLs are never logged. Five expired one-time setup tokens are stripped
to empty strings at source (empty fails closed), in the deployed Worker
and this repo alike; the KV namespace ID in `worker/wrangler.toml` is a
placeholder — the only divergence from the deployed Worker, whose live
binding is preserved from Cloudflare settings at deploy.

## Run the tests

```bash
node --test worker/worker.test.mjs   # Worker suite, 65 tests, no network
                                     # (one graph test reads a local
                                     #  ../graph-index.json, not published)
python -m pytest tests/ -q           # Python contract suite
python scripts/eval.py               # offline pass^3 choreography eval
```

## Run the Python server locally

```bash
python -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env   # fill in GROQ_API_KEY, RELAY_SECRET, PUBLIC_HOST
uvicorn app.main:app --host 0.0.0.0 --port 8000 --no-access-log
```

Run with `--no-access-log`: the relay secret rides in request URLs, and the
access log records full URLs.

## Test status, honestly

See `docs/TEST-LOG.md`. T1 and the exact-voice ear gate passed live
2026-12-17. Scripted live calls T2–T5 (barge-in, silence, rapid, refusal)
have offline/harness evidence only and are NOT MEASURED live yet; no demo
is recorded until they pass.

Built by E5 Enclave Inc. for the Twilio Voice AI Hackathon, Track 2.

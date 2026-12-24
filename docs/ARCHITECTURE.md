# Architecture — Ember on the phone

Adapted from the staged build spec (`../SPEC.md`, 2026-12-09). This is the
architecture write-up for the Devpost submission's optional attachment.

## The entry

Track 2 (Voice-First NPC), Twilio Voice AI Hackathon. Persona: Ember — a
young Black American woman in her early twenties, Miami-raised, warm, bright,
curious. She answers a live phone call on **+1 762-362-5283** and holds a
natural conversation, reacting to what the caller says.

## Stack diagram

```
Caller (any phone)
  │ PSTN, inbound local $0.0085/min
  ▼
Twilio Voice — number +1 762-362-5283
  │ Voice Configuration → TwiML App
  ▼
POST /voice  (this server, behind a Cloudflare Tunnel)
  │ returns <Response><Connect action="…/relay-ended">
  │         <ConversationRelay url="wss://<host>/relay" …/></Connect></Response>
  ▼
Twilio Conversation Relay  ($0.07/min)
  │ Deepgram STT (nova-3-general) → WebSocket `prompt`
  │ ElevenLabs TTS (Ember Alt2, v4) speaks `text` tokens
  │ turn detection, barge-in, session management, provider failover
  ▼
This server (Python 3.12, FastAPI, websockets, uvicorn)
  │ Ember system prompt + per-call history (last 12 turns)
  ▼
Groq — openai/gpt-oss-20b, streamed (fallback: qwen/qwen3.8-27b).
Model swap 2026-12-10: the SPEC §3.2 Llama names do not exist on this
Groq account. P3's first-token latency bar is not yet passed on the live
models.
```

## Message flow

1. Caller dials. Twilio POSTs to `/voice?secret=…`; the server validates
   the relay secret (constant-time, fail-closed) and returns the
   `<ConversationRelay>` TwiML, whose callback and socket URLs carry the
   secret onward.
2. Relay opens `wss://<host>/relay?secret=…` and sends `setup` (with
   `callSid` and the TTS provider as a custom parameter). The server
   validates the secret before accepting.
3. Relay greets the caller with Ember's welcome line, then transcribes
   speech and sends `prompt` messages (`last=true` at turn end, via
   semantics-aware turn detection).
4. The server appends the turn to the call history, streams a Groq chat
   completion, buffers tokens into sentence chunks, normalizes each chunk
   into speakable plain text (no SSML, no markdown, numbers expanded),
   and sends `{type:"text", token, last}` messages. Relay speaks them
   in Ember's voice.
5. Caller barges in: Relay sends `interrupt`; the server cancels the
   in-flight LLM stream and records only the heard prefix of Ember's turn
   in history (Relay's `utteranceUntilInterrupt`, else what was sent), so
   she never references lines the caller never heard. Total LLM wait per
   turn is capped at about 12 seconds; past the cap the fallback line is
   spoken and the call continues.
6. Silence for 15 s: the server sends one nudge ("Still there? I'm here
   when you're ready."), then waits.
7. At 570 s the server sends a goodbye token; at 600 s it sends
   `{type:"end"}`. Cost per call is bounded at ~$0.79 Twilio-side.
8. Call ends: Relay POSTs to `/relay-ended` with `SessionStatus`,
   `SessionDuration`, `ErrorCode`, `HandoffData`. The handler logs the
   session and, on a provider error, returns failover TwiML (next TTS or
   STT provider, max 3 attempts) or a closing `<Say>` + `<Hangup/>`.

Failover order: the first hop is native and in-session — attempt 1's
TwiML carries a Conversation Relay `<Failover>` element naming the Google
backup (`en-US-Journey-O` TTS, `telephony` STT), so a provider failure
switches voices without dropping the call. Only if the session still
ends on an error does the manual chain engage: `/relay-ended` branches
on `ErrorCode` (64111/64112 advance TTS, 64114 advances STT; the socket
watchdog ends the session with a `tts-failure` handoff on a mid-call TTS
error) and rebuilds the session, ElevenLabs → Google → Amazon
`Joanna-Neural`, max 3 attempts, no second greeting. The native element
allows one backup per language, so it augments the chain rather than
replacing it; its exact TwiML spelling is verified against the reference
at deploy, with `NATIVE_FAILOVER_ENABLED` in `app/main.py` as the
kill-switch.

Stateful beat (E2): Ember tends two seedlings on her imagined Miami
windowsill — a mango and a key lime — and only one fits the good light
in her one clay pot. She learns the caller's name in the first turns,
offers the pick mid-call, commits to it, and near the end lands the
consequence (their name on the pot) with a call-back reason for
tomorrow. The state object (`app/beat.py`: caller name, stage, choice,
consequence pending, call-back reason) lives in the relay loop,
outside the LLM; each turn injects a private state block plus one
directive beside the system prompt, transitions are deterministic
(keyword/turn-count driven, no extra LLM calls), and an ignored beat
is re-offered once, then dropped for the rest of the call. Memory
stays per-call only, so the call-back line asks the caller to remind
her of their pick rather than pretending to cross-call memory.

Offline evaluation: `scripts/eval.py` is a fake-Twilio WebSocket harness
that drives the real relay loop with a stubbed LLM — 21 choreography,
persona-break, and stateful-beat cases (greeting identity, barge-in heard-prefix, silence
nudge once, refusal + redirect, personal-number and fabricated-figure
refusals, audio-tag strip on failover voices, 12 s wait-cap fallback,
double-interrupt, DTMF/unknown frames, TTS-error watchdog, native
failover TwiML shape, beat offered / choice + consequence + call-back /
ignored-beat graceful drop / name captured + reused / state survives
interrupt) scored pass^3, three runs each, all must pass, no
network and no keys. Choreography is measured against the production
loop; persona scorers check output properties and prompt guardrails and
judge the live model unchanged when wired in. Ear-measured TTFA p50/p95
and cut-off rate are live-call measures (test plan thresholds) and are
reported NOT MEASURED offline, never estimated.

## Voice configuration

| Setting | Value |
|---|---|
| TTS provider | ElevenLabs (Conversation Relay's default) |
| Voice | `OnoQZ92BOK5tmP2lxCW5-v4-0.55_0.75` — Ember Alt2, v4, stability 0.55, similarity 0.75 |
| STT provider | Deepgram, model `nova-3-general` |
| Language | `en-US` |
| Turn detection | on (semantics-aware; `last=true` at turn end) |
| Interruptible | `any`; sensitivity `medium`; backchannel ignored; echo-prompt filtering on |
| Turn-taking | `eotThreshold` 0.8, `turnMinSilence` 300, `reportInputDuringAgentSpeech` `any` — set explicitly, tuned on real calls |
| Audio tags | Allow-listed ElevenLabs tags (`[laughs]`, `[whispers]`, …) kept for Ember's voice, stripped before any failover voice speaks |
| Failover | First hop native `<Failover>` in-session (attempt 1 → Google backup); then manual chain TTS ElevenLabs → Google `en-US-Journey-O` → Amazon `Joanna-Neural`, STT Deepgram → Google `telephony`; branch on `ErrorCode`, max 3 attempts |

## What Twilio owns vs what we own

- **Twilio:** carrier, call control, STT, TTS, turn detection, interruption,
  session management, provider failover at the speech layer.
- **Us:** the TwiML, the WebSocket server, the Ember system prompt,
  conversation memory, the LLM call, logging, the demo, the repo, the
  submission.

## Hosting and credentials

- The server runs on the team's own seat, exposed through a free Cloudflare
  Tunnel (`wss://<PUBLIC_HOST>/relay`). A Cloudflare Worker was rejected
  for the relay server because the Groq credential is a runtime surrogate
  that only authenticates from the seat's egress.
- `GROQ_API_KEY` arrives only as process environment at server start (a
  runtime surrogate minted from the Secure Vault), held in process memory
  only — never in a file, a log, or the repo.
- Webhook and socket authentication uses a server-generated relay secret
  (`RELAY_SECRET`, also process environment only), presented by Twilio as
  a query parameter on the TwiML App voice URL and carried onward by the
  TwiML this server emits. Twilio signature validation is not used: it
  needs the account's literal auth token, which this server never holds.
- ElevenLabs needs no key on our side: Twilio performs the synthesis
  server-side inside Conversation Relay.

## Cost

$0.0785 per call minute Twilio-side ($0.07 Relay + $0.0085 inbound),
drawn from the existing $119.05 account balance (~1,516 minutes).
Groq, ElevenLabs, hosting, repo, and video are all $0. No top-up, no new
subscription, no new spend anywhere in the stack.

## Addendum 2026-12-24 — Worker, Media Streams, memory, Jarvis

The Python server above is the behavior contract; the live judged path is
the Cloudflare Worker in `worker/worker.js` (Durable Objects `RelayCall`
and `StreamCall`, KV for secrets/memory/feeds). Since the Dec 17 sync:

- **Media Streams exact voice (live 2026-12-17, ear-verified):**
  `<Connect><Stream>` mulaw 8 kHz ↔ Worker ↔ Deepgram streaming STT +
  ElevenLabs stream-input TTS on the team's own key, Ember's exact
  commissioned voice. Conversation Relay (catalog voice → Google →
  Amazon, native `<Failover>` first hop) is the failover lane.
- **Brain flip (2026-12-17):** `qwen/qwen3.8-27b` primary,
  `openai/gpt-oss-120b` fallback, measured on Worker egress
  (first-token median 86 ms, N=5 probe; live TTFA NOT MEASURED).
- **Consent-first memory:** Tier 0 strangers, no memory. Tier 1 =
  caller-ID salted-hash match + spoken passphrase, then explicit spoken
  consent before any write; audit ("what do you remember?") and forget
  commands in code; fact TTL 180 d, claim TTL 30 d; uniform deflection
  for wrong passphrase / unknown caller / missing fact.
- **Jarvis tool registry:** deterministic code routing, Tier 1 only,
  read/draft tools only (time, weather, fleet/dispatch status, mail
  counts, digest, calendar, scheduling drafts); send/spend/publish/
  disclose absent from the registry.
- **Callback beat fix (2026-12-24):** "it's <Name>" capture repaired;
  mango/lime/citrus/seedling excluded from name capture. Simulated
  callback 8/8 × 3 runs; Worker suite 51/51; Python beat suite 13/13.
  Live-call completion and T2–T5 remain NOT MEASURED.

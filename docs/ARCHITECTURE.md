# Architecture — Ember on the phone

Adapted from the staged build spec (`../SPEC.md`, 2026-12-09). This is the
architecture write-up for the Devpost submission's optional attachment.

## The entry

Track 2 (Voice-First NPC), Twilio Voice AI Hackathon. Persona: Ember — a
young Black American woman in her early twenties, Miami-raised, warm, bright,
curious. She answers a live phone call on **+1 305-257-8719** and holds a
natural conversation, reacting to what the caller says.

## Stack diagram

```
Caller (any phone)
  │ PSTN, inbound local $0.0085/min
  ▼
Twilio Voice — number +1 305-257-8719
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

1. Caller dials. Twilio POSTs to `/voice`; the server validates
   `X-Twilio-Signature` and returns the `<ConversationRelay>` TwiML.
2. Relay opens `wss://<host>/relay` and sends `setup` (with `callSid`).
   The server validates the handshake signature and accepts.
3. Relay greets the caller with Ember's welcome line, then transcribes
   speech and sends `prompt` messages (`last=true` at turn end, via
   semantics-aware turn detection).
4. The server appends the turn to the call history, streams a Groq chat
   completion, buffers tokens into sentence chunks, normalizes each chunk
   into speakable plain text (no SSML, no markdown, numbers expanded),
   and sends `{type:"text", token, last}` messages. Relay speaks them
   in Ember's voice.
5. Caller barges in: Relay sends `interrupt`; the server cancels the
   in-flight LLM stream and discards the partial turn.
6. Silence for 15 s: the server sends one nudge ("Still there? I'm here
   when you're ready."), then waits.
7. At 570 s the server sends a goodbye token; at 600 s it sends
   `{type:"end"}`. Cost per call is bounded at ~$0.79 Twilio-side.
8. Call ends: Relay POSTs to `/relay-ended` with `SessionStatus`,
   `SessionDuration`, `ErrorCode`, `HandoffData`. The handler logs the
   session and, on a provider error, returns failover TwiML (next TTS or
   STT provider, max 3 attempts) or a closing `<Say>` + `<Hangup/>`.

## Voice configuration

| Setting | Value |
|---|---|
| TTS provider | ElevenLabs (Conversation Relay's default) |
| Voice | `OnoQZ92BOK5tmP2lxCW5-v4-0.55_0.75` — Ember Alt2, v4, stability 0.55, similarity 0.75 |
| STT provider | Deepgram, model `nova-3-general` |
| Language | `en-US` |
| Turn detection | on (semantics-aware; `last=true` at turn end) |
| Interruptible | `any`; sensitivity `medium`; backchannel ignored; echo-prompt filtering on |
| Failover | TTS ElevenLabs → Google `en-US-Journey-O` → Amazon `Joanna-Neural`; STT Deepgram → Google `telephony`; branch on `ErrorCode`, max 3 attempts |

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
- `GROQ_API_KEY` and `TWILIO_AUTH_TOKEN` arrive only as process
  environment at server start (runtime surrogates minted from the Secure
  Vault). They are held in process memory only — never in a file, a log,
  or the repo.
- ElevenLabs needs no key on our side: Twilio performs the synthesis
  server-side inside Conversation Relay.

## Cost

$0.0785 per call minute Twilio-side ($0.07 Relay + $0.0085 inbound),
drawn from the existing $119.05 account balance (~1,516 minutes).
Groq, ElevenLabs, hosting, repo, and video are all $0. No top-up, no new
subscription, no new spend anywhere in the stack.

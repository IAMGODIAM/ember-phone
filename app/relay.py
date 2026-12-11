"""Conversation Relay WebSocket handler: one call, one connection.

Message flow (SPEC.md SS1, SS5):
- `setup`     -> record callSid, start silence timer + 600s call cap.
- `prompt`    -> on last=true, cancel any in-flight generation and stream a
                 new reply (tokens buffered into sentence chunks, normalized,
                 sent as {type:"text"} messages).
- `interrupt` -> cancel the in-flight LLM stream; discard the partial turn.
- `error`     -> log; 64111/64112 (TTS failure) ends the session with
                 handoffData {reasonCode:"tts-failure"} so /relay-ended can
                 fail over instead of leaving the caller in silence.
- `dtmf`      -> logged, ignored in v1 (no keypad menu).

Per-call memory only: history is capped at the last 12 turns and dropped
when the call ends. No cross-call memory in v1.
"""

import asyncio
import json
import time

from .ember import (
    SYSTEM_PROMPT,
    limit_sentences,
    normalize_for_speech,
)
from .jsonlog import log_event
from .llm import GroqError

MAX_HISTORY_TURNS = 12
CALL_CAP_SECONDS = 600
GOODBYE_AT_SECONDS = 570
SILENCE_NUDGE_AFTER_SECONDS = 15
GOODBYE_TEXT = "I've loved talking — I have to run, but call back anytime."
SILENCE_NUDGE_TEXT = "Still there? I'm here when you're ready."
# Spoken when the LLM call fails. smoke.py treats a mock-call reply equal
# to this string as a FAIL, never a pass (model-swap fix 2026-12-10: the
# old mock_call() counted any non-empty reply, including this fallback).
FALLBACK_REPLY = "Sorry — my brain just skipped a beat. Say that again?"
CHUNK_FLUSH_CHARS = 120


class TokenBuffer:
    """Accumulate streamed tokens; flush on sentence boundaries or size."""

    def __init__(self):
        self.parts = []

    def add(self, token):
        self.parts.append(token)
        text = "".join(self.parts)
        if len(text) >= CHUNK_FLUSH_CHARS or self._ends_sentence(text):
            self.parts = []
            return normalize_for_speech(text)
        return None

    def flush(self):
        text = "".join(self.parts)
        self.parts = []
        return normalize_for_speech(text) if text.strip() else None

    @staticmethod
    def _ends_sentence(text):
        stripped = text.rstrip()
        return stripped.endswith((".", "!", "?", "…"))


def _join_chunk(chunk, last_sent):
    """Space-join consecutive TTS chunks.

    TokenBuffer can flush exactly on a sentence boundary, before the
    following space token arrives, so two chunks can join as "Hey!I’m".
    If the previous chunk does not end with whitespace and this one does
    not start with it, prepend one space. (Found by the 2026-12-10
    mock-call re-run: the reply read "Hey!I’m Ember" and "mind.What’s".)
    """
    if last_sent and not last_sent[-1].isspace() and chunk and not chunk[0].isspace():
        return " " + chunk
    return chunk


async def handle_relay_socket(websocket, groq_client, auth_token, public_host):
    """Serve one Conversation Relay WebSocket connection."""
    from .twilio_signing import validate_websocket_signature

    if not validate_websocket_signature(
        websocket.headers, auth_token, public_host
    ):
        log_event("relay_rejected_unsigned", host=public_host)
        await websocket.close(code=1008)
        return

    await websocket.accept()
    call_sid = None
    history = []
    llm_task = None
    nudge_sent = False
    errors = []
    turns = 0
    started_at = time.monotonic()

    async def silence_nudge():
        nonlocal nudge_sent
        await asyncio.sleep(SILENCE_NUDGE_AFTER_SECONDS)
        if not nudge_sent:
            nudge_sent = True
            await websocket.send_json(
                {"type": "text", "token": SILENCE_NUDGE_TEXT, "last": True}
            )
            log_event("silence_nudge", call_sid=call_sid)

    async def call_cap():
        await asyncio.sleep(GOODBYE_AT_SECONDS)
        await websocket.send_json(
            {"type": "text", "token": GOODBYE_TEXT, "last": True}
        )
        await asyncio.sleep(CALL_CAP_SECONDS - GOODBYE_AT_SECONDS)
        await websocket.send_json(
            {"type": "end", "handoffData": json.dumps({"reason": "call-cap"})}
        )
        log_event("call_cap_reached", call_sid=call_sid)

    nudge_task = asyncio.create_task(silence_nudge())
    cap_task = asyncio.create_task(call_cap())

    async def stream_reply(voice_prompt):
        # The caller is NOT silent while a reply is generating — they asked
        # a question and are waiting. Cancel the silence nudge for the
        # duration of the generation, or it fires mid-answer ("Still
        # there?") whenever the first token takes longer than 15 s, which
        # on this seat's egress it usually does. Found by the 2026-12-10
        # mock-call re-run: the nudge text came back as the "reply".
        nonlocal turns, nudge_task
        nudge_task.cancel()
        history.append({"role": "user", "content": voice_prompt})
        messages = [{"role": "system", "content": SYSTEM_PROMPT}] + history[
            -MAX_HISTORY_TURNS * 2:
        ]
        buffer = TokenBuffer()
        full_reply = []
        last_sent = ""
        try:
            async for token in groq_client.stream(messages):
                full_reply.append(token)
                chunk = buffer.add(token)
                if chunk:
                    out = _join_chunk(chunk, last_sent)
                    await websocket.send_json(
                        {"type": "text", "token": out, "last": False}
                    )
                    last_sent = out
            tail = buffer.flush()
            if tail:
                out = _join_chunk(tail, last_sent)
                await websocket.send_json(
                    {"type": "text", "token": out, "last": False}
                )
                last_sent = out
            await websocket.send_json({"type": "text", "token": "", "last": True})
            reply = limit_sentences("".join(full_reply))
            history.append({"role": "assistant", "content": reply})
            turns += 1
            log_event(
                "reply_sent",
                call_sid=call_sid,
                turns=turns,
                reply_chars=len(reply),
                rate_limit=groq_client.last_rate_limit,
            )
            # Reply done: silence after it is real silence again, so the
            # one-nudge timer restarts here.
            reset_nudge()
        except asyncio.CancelledError:
            # Barge-in: the partial turn is discarded, not remembered.
            log_event("reply_cancelled", call_sid=call_sid)
            raise
        except GroqError as exc:
            errors.append(str(exc))
            log_event("llm_error", call_sid=call_sid, error=str(exc))
            await websocket.send_json(
                {
                    "type": "text",
                    "token": FALLBACK_REPLY,
                    "last": True,
                }
            )
            # The fallback is a reply; silence after it is real silence.
            reset_nudge()

    def reset_nudge():
        nonlocal nudge_task, nudge_sent
        nudge_task.cancel()
        nudge_sent = False
        nudge_task = asyncio.create_task(silence_nudge())

    try:
        async for raw in websocket.iter_text():
            try:
                msg = json.loads(raw)
            except json.JSONDecodeError:
                continue
            mtype = msg.get("type")
            if mtype == "setup":
                call_sid = msg.get("callSid")
                log_event(
                    "setup",
                    call_sid=call_sid,
                    from_number=msg.get("from"),
                    connection_type=msg.get("connectionType"),
                )
            elif mtype == "prompt":
                reset_nudge()
                if msg.get("last") and msg.get("voicePrompt"):
                    if llm_task and not llm_task.done():
                        llm_task.cancel()
                    llm_task = asyncio.create_task(
                        stream_reply(msg["voicePrompt"])
                    )
            elif mtype == "interrupt":
                if llm_task and not llm_task.done():
                    llm_task.cancel()
                log_event(
                    "interrupt",
                    call_sid=call_sid,
                    utterance_until_interrupt=msg.get("utteranceUntilInterrupt"),
                )
            elif mtype == "error":
                code = msg.get("code")
                errors.append(str(code))
                log_event(
                    "relay_error", call_sid=call_sid, code=code,
                    description=msg.get("description"),
                )
                if code in (64111, 64112):
                    # Mid-call TTS failure: end so /relay-ended can fail over.
                    await websocket.send_json(
                        {
                            "type": "end",
                            "handoffData": json.dumps(
                                {"reasonCode": "tts-failure"}
                            ),
                        }
                    )
            elif mtype == "dtmf":
                log_event("dtmf", call_sid=call_sid, digit=msg.get("dtmf"))
            # Unknown message types are ignored.
    except Exception as exc:  # noqa: BLE001 - log and close cleanly
        log_event("socket_error", call_sid=call_sid, error=str(exc))
    finally:
        for task in (llm_task, nudge_task, cap_task):
            if task and not task.done():
                task.cancel()
        duration = round(time.monotonic() - started_at, 1)
        log_event(
            "session_end",
            call_sid=call_sid,
            duration_seconds=duration,
            turns=turns,
            errors=errors,
        )

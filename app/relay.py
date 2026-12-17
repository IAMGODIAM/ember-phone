"""Conversation Relay WebSocket handler: one call, one connection.

Message flow (SPEC.md SS1, SS5):
- `setup`     -> record callSid + TTS provider, start silence timer +
                 600s call cap.
- `prompt`    -> on last=true, cancel any in-flight generation and stream a
                 new reply (tokens buffered into sentence chunks, normalized,
                 sent as {type:"text"} messages).
- `interrupt` -> cancel the in-flight LLM stream; history keeps only the
                 heard prefix of Ember's turn (Relay's
                 utteranceUntilInterrupt when present, else what was sent).
- `error`     -> log; 64111/64112 (TTS failure) ends the session with
                 handoffData {reasonCode:"tts-failure"} so /relay-ended can
                 fail over instead of leaving the caller in silence.
- `dtmf`      -> logged, ignored in v1 (no keypad menu).

Authentication happens in app.main before this handler runs (relay
secret, fail-closed); this handler trusts its caller.

Total LLM wait per turn is capped at LLM_WAIT_CAP_SECONDS (~12s, deploy
decision): on cap expiry the fallback line is spoken and the call
continues, instead of leaving the caller in dead air through the LLM
client's full retry ladder.

Per-call memory only: history is capped at the last 12 turns and dropped
when the call ends. No cross-call memory in v1.

E2 stateful beat (app/beat.py): structured per-call state (caller
name, beat stage, choice, consequence pending) lives in this loop,
outside the LLM; each turn injects the state block + one directive
beside the system prompt. No extra LLM calls per turn.
"""

import asyncio
import json
import time

from .beat import CallBeat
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
# Spoken when the LLM call fails or exceeds the wait cap. smoke.py treats
# a mock-call reply equal to this string as a FAIL, never a pass
# (model-swap fix 2026-12-10: the old mock_call() counted any non-empty
# reply, including this fallback).
FALLBACK_REPLY = "Sorry — my brain just skipped a beat. Say that again?"
CHUNK_FLUSH_CHARS = 120
LLM_WAIT_CAP_SECONDS = 12.0
INTERRUPTED_MARKER = "[caller interrupted here]"


class TokenBuffer:
    """Accumulate streamed tokens; flush on sentence boundaries or size."""

    def __init__(self, strip_audio_tags=False):
        self.parts = []
        self.strip_audio_tags = strip_audio_tags

    def add(self, token):
        self.parts.append(token)
        text = "".join(self.parts)
        if len(text) >= CHUNK_FLUSH_CHARS or self._ends_sentence(text):
            self.parts = []
            return normalize_for_speech(
                text, strip_audio_tags=self.strip_audio_tags
            )
        return None

    def flush(self):
        text = "".join(self.parts)
        self.parts = []
        if not text.strip():
            return None
        return normalize_for_speech(
            text, strip_audio_tags=self.strip_audio_tags
        )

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


async def _tokens_with_deadline(token_stream, cap_seconds):
    """Yield tokens, raising TimeoutError past the total wait cap.

    The cap covers the whole turn (first token plus streaming), so a
    slow-drip generation is cut at the same bound as a silent one.
    """
    deadline = time.monotonic() + cap_seconds
    iterator = token_stream.__aiter__()
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError
        try:
            token = await asyncio.wait_for(iterator.__anext__(), remaining)
        except StopAsyncIteration:
            return
        yield token


async def handle_relay_socket(websocket, groq_client,
                              llm_cap_seconds=LLM_WAIT_CAP_SECONDS,
                              silence_nudge_seconds=SILENCE_NUDGE_AFTER_SECONDS):
    """Serve one Conversation Relay WebSocket connection.

    llm_cap_seconds / silence_nudge_seconds are injectable for the
    offline eval harness (scripts/eval.py); production uses the
    module defaults (12s cap, 15s nudge).
    """
    await websocket.accept()
    call_sid = None
    history = []
    llm_task = None
    nudge_sent = False
    errors = []
    turns = 0
    started_at = time.monotonic()
    # Failover TTS voices read ElevenLabs audio tags aloud; strip them
    # unless Ember's own ElevenLabs voice is speaking. Learned from the
    # setup message's customParameters (set in the TwiML); ElevenLabs is
    # the attempt-1 default.
    strip_audio_tags = False
    # The assistant turn currently being generated/spoken, for
    # heard-prefix history on interrupt: what was sent to TTS, and where
    # the completed turn landed in history (None until it completes).
    current_turn = {"sent": "", "history_index": None}
    beat = CallBeat()

    async def silence_nudge():
        nonlocal nudge_sent
        await asyncio.sleep(silence_nudge_seconds)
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

    def reset_nudge():
        nonlocal nudge_task, nudge_sent
        nudge_task.cancel()
        nudge_sent = False
        nudge_task = asyncio.create_task(silence_nudge())

    async def speak_fallback(reason):
        """Speak the fallback line, record it, restart the silence timer."""
        await websocket.send_json(
            {"type": "text", "token": FALLBACK_REPLY, "last": True}
        )
        sent = current_turn["sent"].strip()
        heard = f"{sent} {FALLBACK_REPLY}" if sent else FALLBACK_REPLY
        history.append({"role": "assistant", "content": heard})
        current_turn["history_index"] = len(history) - 1
        log_event("fallback_spoken", call_sid=call_sid, reason=reason)
        # The fallback is a reply; silence after it is real silence.
        reset_nudge()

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
        directive = beat.observe(voice_prompt)
        system = SYSTEM_PROMPT + "\n\n" + beat.state_block(directive)
        messages = [{"role": "system", "content": system}] + history[
            -MAX_HISTORY_TURNS * 2:
        ]
        buffer = TokenBuffer(strip_audio_tags=strip_audio_tags)
        full_reply = []
        last_sent = ""
        current_turn["sent"] = ""
        current_turn["history_index"] = None

        async def send_chunk(chunk):
            nonlocal last_sent
            out = _join_chunk(chunk, last_sent)
            await websocket.send_json(
                {"type": "text", "token": out, "last": False}
            )
            last_sent = out
            current_turn["sent"] += out

        try:
            async for token in _tokens_with_deadline(
                groq_client.stream(messages), llm_cap_seconds
            ):
                full_reply.append(token)
                chunk = buffer.add(token)
                if chunk:
                    await send_chunk(chunk)
            tail = buffer.flush()
            if tail:
                await send_chunk(tail)
            await websocket.send_json({"type": "text", "token": "", "last": True})
            reply = limit_sentences("".join(full_reply))
            history.append({"role": "assistant", "content": reply})
            current_turn["history_index"] = len(history) - 1
            beat.note_reply_completed()
            turns += 1
            log_event(
                "reply_sent",
                call_sid=call_sid,
                turns=turns,
                reply_chars=len(reply),
                beat_stage=beat.stage,
                beat_choice=beat.choice,
                rate_limit=groq_client.last_rate_limit,
            )
            # Reply done: silence after it is real silence again, so the
            # one-nudge timer restarts here.
            reset_nudge()
        except asyncio.CancelledError:
            # Barge-in: the interrupt handler records the heard prefix.
            log_event("reply_cancelled", call_sid=call_sid)
            raise
        except TimeoutError:
            errors.append("llm_wait_cap")
            log_event(
                "llm_wait_cap", call_sid=call_sid,
                cap_seconds=llm_cap_seconds,
            )
            await speak_fallback("wait-cap")
        except GroqError as exc:
            errors.append(str(exc))
            log_event("llm_error", call_sid=call_sid, error=str(exc))
            await speak_fallback("llm-error")

    def record_heard_prefix(utterance_until_interrupt):
        """History keeps only what the caller actually heard.

        Relay's utteranceUntilInterrupt is the spoken-so-far text; when it
        is absent, truncate at the interrupt point (what was sent to TTS).
        An interrupted marker lets Ember recover in character instead of
        referencing lines the caller never heard.
        """
        heard = (utterance_until_interrupt or current_turn["sent"]).strip()
        if not heard:
            return
        entry = f"{heard} {INTERRUPTED_MARKER}"
        index = current_turn["history_index"]
        if index is not None and index < len(history):
            history[index] = {"role": "assistant", "content": entry}
        else:
            history.append({"role": "assistant", "content": entry})
            current_turn["history_index"] = len(history) - 1
        log_event(
            "heard_prefix_recorded", call_sid=call_sid,
            heard_chars=len(heard),
        )

    try:
        async for raw in websocket.iter_text():
            try:
                msg = json.loads(raw)
            except json.JSONDecodeError:
                continue
            mtype = msg.get("type")
            if mtype == "setup":
                call_sid = msg.get("callSid")
                params = msg.get("customParameters") or {}
                tts_provider = params.get("ttsProvider", "ElevenLabs")
                strip_audio_tags = tts_provider != "ElevenLabs"
                log_event(
                    "setup",
                    call_sid=call_sid,
                    from_number=msg.get("from"),
                    connection_type=msg.get("connectionType"),
                    tts_provider=tts_provider,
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
                record_heard_prefix(msg.get("utteranceUntilInterrupt"))
                log_event(
                    "interrupt",
                    call_sid=call_sid,
                    utterance_until_interrupt=msg.get(
                        "utteranceUntilInterrupt"
                    ),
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

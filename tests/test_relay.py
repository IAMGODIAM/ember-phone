"""Relay-loop behavior tests: 12s LLM cap, heard-prefix history, audio-tag
strip on failover voice. Fake socket + fake Groq; no network.
Run: python -m pytest tests/ -q
"""

import asyncio
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.relay import FALLBACK_REPLY, handle_relay_socket  # noqa: E402


class FakeWebSocket:
    """Minimal Conversation Relay socket: test feeds messages, reads sends."""

    def __init__(self):
        self.incoming = asyncio.Queue()
        self.sent = []
        self.accepted = False

    async def accept(self):
        self.accepted = True

    async def send_json(self, payload):
        self.sent.append(payload)

    async def iter_text(self):
        while True:
            msg = await self.incoming.get()
            if msg is None:
                return
            yield json.dumps(msg)

    def feed(self, msg):
        self.incoming.put_nowait(msg)

    def close(self):
        self.incoming.put_nowait(None)

    def spoken(self):
        return "".join(
            m.get("token", "") for m in self.sent if m.get("type") == "text"
        )


class FakeGroq:
    """Scripted token streams, one per call; records messages per call."""

    def __init__(self, scripts):
        # scripts: list of list of (delay_seconds, token)
        self.scripts = list(scripts)
        self.calls = []
        self.last_rate_limit = {}

    async def stream(self, messages):
        self.calls.append([dict(m) for m in messages])
        script = self.scripts.pop(0) if self.scripts else [(0, "Okay.")]
        for delay, token in script:
            if delay:
                await asyncio.sleep(delay)
            yield token


async def wait_for(predicate, timeout=2.0):
    deadline = asyncio.get_event_loop().time() + timeout
    while asyncio.get_event_loop().time() < deadline:
        if predicate():
            return True
        await asyncio.sleep(0.01)
    return predicate()


def run(coro):
    return asyncio.run(coro)


def test_llm_wait_cap_speaks_fallback_and_continues():
    async def scenario():
        ws = FakeWebSocket()
        # First reply never arrives inside the cap; second is instant.
        groq = FakeGroq([[(5.0, "Too late.")], [(0, "Back with you.")]])
        task = asyncio.create_task(
            handle_relay_socket(ws, groq, llm_cap_seconds=0.2)
        )
        ws.feed({"type": "setup", "callSid": "CA-test"})
        ws.feed({"type": "prompt", "voicePrompt": "Hi?", "last": True})
        assert await wait_for(lambda: FALLBACK_REPLY in ws.spoken())
        # The call continues: a new prompt gets a normal reply.
        ws.feed({"type": "prompt", "voicePrompt": "Still there?", "last": True})
        assert await wait_for(lambda: "Back with you." in ws.spoken())
        ws.close()
        await asyncio.wait_for(task, 2)
        # Fallback was recorded in history for the second turn.
        contents = [m["content"] for m in groq.calls[1]]
        assert any(FALLBACK_REPLY in c for c in contents)

    run(scenario())


def test_heard_prefix_from_interrupt_metadata():
    async def scenario():
        ws = FakeWebSocket()
        groq = FakeGroq([
            [(0, "Hey there. "), (0, "Let me tell you "), (5.0, "everything.")],
            [(0, "Sure thing.")],
        ])
        task = asyncio.create_task(
            handle_relay_socket(ws, groq, llm_cap_seconds=10)
        )
        ws.feed({"type": "setup", "callSid": "CA-test"})
        ws.feed({"type": "prompt", "voicePrompt": "Tell me.", "last": True})
        assert await wait_for(lambda: "Hey there." in ws.spoken())
        ws.feed({
            "type": "interrupt",
            "utteranceUntilInterrupt": "Hey there. Let me",
        })
        await asyncio.sleep(0.05)
        ws.feed({"type": "prompt", "voicePrompt": "Wait.", "last": True})
        assert await wait_for(lambda: "Sure thing." in ws.spoken())
        ws.close()
        await asyncio.wait_for(task, 2)
        contents = [m["content"] for m in groq.calls[1]]
        assert any(
            c.startswith("Hey there. Let me") and "interrupted" in c
            for c in contents
        )
        # The unheard tail is not in history.
        assert not any("everything" in c for c in contents)

    run(scenario())


def test_heard_prefix_truncates_at_sent_text_without_metadata():
    async def scenario():
        ws = FakeWebSocket()
        groq = FakeGroq([
            [(0, "First part spoken. "), (5.0, "Never heard.")],
            [(0, "Okay.")],
        ])
        task = asyncio.create_task(
            handle_relay_socket(ws, groq, llm_cap_seconds=10)
        )
        ws.feed({"type": "setup", "callSid": "CA-test"})
        ws.feed({"type": "prompt", "voicePrompt": "Go.", "last": True})
        assert await wait_for(lambda: "First part spoken." in ws.spoken())
        ws.feed({"type": "interrupt"})
        await asyncio.sleep(0.05)
        ws.feed({"type": "prompt", "voicePrompt": "Hmm.", "last": True})
        assert await wait_for(lambda: "Okay." in ws.spoken())
        ws.close()
        await asyncio.wait_for(task, 2)
        contents = [m["content"] for m in groq.calls[1]]
        assert any("First part spoken." in c for c in contents)
        assert not any("Never heard" in c for c in contents)

    run(scenario())


def test_interrupt_after_completion_amends_history():
    async def scenario():
        ws = FakeWebSocket()
        groq = FakeGroq([
            [(0, "A full sentence here. And another one follows.")],
            [(0, "Got it.")],
        ])
        task = asyncio.create_task(
            handle_relay_socket(ws, groq, llm_cap_seconds=10)
        )
        ws.feed({"type": "setup", "callSid": "CA-test"})
        ws.feed({"type": "prompt", "voicePrompt": "Go.", "last": True})
        assert await wait_for(lambda: "another one follows" in ws.spoken())
        await asyncio.sleep(0.05)  # generation completes, TTS still playing
        ws.feed({
            "type": "interrupt",
            "utteranceUntilInterrupt": "A full sentence here.",
        })
        ws.feed({"type": "prompt", "voicePrompt": "Wait.", "last": True})
        assert await wait_for(lambda: "Got it." in ws.spoken())
        ws.close()
        await asyncio.wait_for(task, 2)
        contents = [m["content"] for m in groq.calls[1]]
        assert any(c.startswith("A full sentence here.") for c in contents)
        assert not any("another one follows" in c for c in contents)

    run(scenario())


def test_audio_tags_stripped_on_failover_voice_kept_on_elevenlabs():
    async def scenario(tts_provider):
        ws = FakeWebSocket()
        groq = FakeGroq([[(0, "[laughs] Hey, it's Ember.")]])
        task = asyncio.create_task(
            handle_relay_socket(ws, groq, llm_cap_seconds=10)
        )
        ws.feed({
            "type": "setup", "callSid": "CA-test",
            "customParameters": {"ttsProvider": tts_provider},
        })
        ws.feed({"type": "prompt", "voicePrompt": "Hi.", "last": True})
        assert await wait_for(lambda: "Hey, it's Ember." in ws.spoken())
        ws.close()
        await asyncio.wait_for(task, 2)
        return ws.spoken()

    assert "[laughs]" not in run(scenario("Google"))
    assert "[laughs]" not in run(scenario("Amazon"))
    assert "[laughs]" in run(scenario("ElevenLabs"))

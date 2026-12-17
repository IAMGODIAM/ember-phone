"""Unit tests for the Ember text normalizer, the reply policy, audio-tag
handling, and the failover chain. No live calls, no credentials needed.
Run: python -m pytest tests/ -q
"""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.ember import (  # noqa: E402
    limit_sentences,
    normalize_for_speech,
    split_sentences,
)
from app.main import failover_config  # noqa: E402


def test_markdown_stripped():
    assert normalize_for_speech("Hello **world**!") == "Hello world!"
    assert normalize_for_speech("See [Miami](https://example.com) now") == "See Miami now"
    assert normalize_for_speech("Use `code` here") == "Use code here"


def test_urls_dropped():
    assert normalize_for_speech("Visit https://example.com today") == "Visit today"
    assert normalize_for_speech("Go to www.example.com") == "Go to"


def test_bullets_stripped():
    assert normalize_for_speech("- one\n- two") == "one two"


def test_e5_expanded():
    assert normalize_for_speech("Built by E5 Enclave.") == "Built by E five Enclave."


def test_phone_number_digits():
    # SPEC SS2.6: "762" -> "seven six two".
    assert normalize_for_speech("Call 762-362-5283") == "Call seven six two three six two five two eight three"


def test_small_numbers_as_words():
    assert normalize_for_speech("I have 3 stories") == "I have three stories"
    assert normalize_for_speech("in 12 minutes") == "in twelve minutes"


def test_ampersand_and_percent():
    assert normalize_for_speech("salt & pepper, 50% off") == "salt and pepper, fifty percent off"


def test_empty_and_plain():
    assert normalize_for_speech("") == ""
    assert normalize_for_speech("Hey, it's Ember.") == "Hey, it's Ember."


def test_split_and_limit_sentences():
    text = "One. Two! Three? Four."
    assert split_sentences(text) == ["One.", "Two!", "Three?", "Four."]
    assert limit_sentences(text, 3) == "One. Two! Three?"


def test_failover_tts_error_advances_tts():
    nxt = failover_config(1, "Deepgram", "ElevenLabs", 64111, {})
    assert nxt["tts_provider"] == "Google"
    assert nxt["voice"] == "en-US-Journey-O"
    assert nxt["stt_provider"] == "Deepgram"
    assert nxt["attempt"] == 2


def test_failover_stt_error_advances_stt():
    nxt = failover_config(1, "Deepgram", "ElevenLabs", 64114, {})
    assert nxt["stt_provider"] == "Google"
    assert nxt["speech_model"] == "telephony"
    assert nxt["tts_provider"] == "ElevenLabs"


def test_failover_tts_failure_handoff():
    nxt = failover_config(
        1, "Deepgram", "ElevenLabs", None, {"reasonCode": "tts-failure"}
    )
    assert nxt["tts_provider"] == "Google"


def test_failover_exhausted_returns_none():
    assert failover_config(3, "Deepgram", "ElevenLabs", 64111, {}) is None
    assert failover_config(2, "Google", "Amazon", 64111, {}) is None
    assert failover_config(2, "Google", "ElevenLabs", 64114, {}) is None


def test_audio_tags_kept_for_elevenlabs_voice():
    # Allow-listed tags survive for Ember's v4 voice, which performs them.
    assert normalize_for_speech("[laughs] Hey, it's Ember.") == "[laughs] Hey, it's Ember."
    assert normalize_for_speech("Well [whispers] listen close.") == "Well [whispers] listen close."


def test_audio_tags_stripped_for_failover_voice():
    # Google/Amazon failover voices read tags aloud; strip every tag.
    assert normalize_for_speech(
        "[laughs] Hey, it's Ember.", strip_audio_tags=True
    ) == "Hey, it's Ember."
    assert normalize_for_speech(
        "Well [whispers] listen [sighs] close.", strip_audio_tags=True
    ) == "Well listen close."


def test_non_allowlisted_stage_directions_always_stripped():
    assert normalize_for_speech("[applause] Hey.") == "Hey."
    assert normalize_for_speech("[dramatic pause] Hey.", strip_audio_tags=True) == "Hey."

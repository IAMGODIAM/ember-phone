"""Native <Failover> first hop (review E3) + manual chain unchanged.

Attempt 1 carries <Failover> (backup = next in each chain); attempts
2/3 are the existing /relay-ended ErrorCode chain with no <Failover>.
Element/attribute spelling is a DESIGN guess until verified against
the TwiML reference at deploy — see NATIVE_FAILOVER_ENABLED in
app/main.py. These tests pin our intended shape, not Twilio's.
Run: python -m pytest tests/ -q
"""

import sys
import xml.etree.ElementTree as ET
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.main import (  # noqa: E402
    EMBER_VOICE,
    NATIVE_FAILOVER_ENABLED,
    failover_config,
    native_failover_backup,
    relay_twiml,
)

DUMMY_SECRET = "dummy-secret-for-tests"
HOST = "ember.example.com"


def _relay(twiml):
    return ET.fromstring(twiml).find("Connect/ConversationRelay")


def test_attempt1_carries_native_failover_backup():
    twiml = relay_twiml(
        HOST, 1, "Deepgram", "nova-3-general",
        "ElevenLabs", EMBER_VOICE, secret=DUMMY_SECRET,
    )
    relay = _relay(twiml)
    assert relay.get("ttsProvider") == "ElevenLabs"
    assert relay.get("voice") == EMBER_VOICE
    failover = relay.find("Failover")
    assert failover is not None
    # Backup is the next hop in each chain (SPEC SS2.5).
    assert failover.get("ttsProvider") == "Google"
    assert failover.get("voice") == "en-US-Journey-O"
    assert failover.get("transcriptionProvider") == "Google"
    assert failover.get("speechModel") == "telephony"
    assert failover.get("language") == "en-US"
    # Parameters still ride alongside the Failover element.
    params = {p.get("name"): p.get("value") for p in relay.findall("Parameter")}
    assert params["ttsProvider"] == "ElevenLabs"
    assert params["attempt"] == "1"


def test_attempts_2_and_3_have_no_native_failover():
    attempt2 = _relay(relay_twiml(
        HOST, 2, "Deepgram", "nova-3-general",
        "Google", "en-US-Journey-O", welcome=False, secret=DUMMY_SECRET,
    ))
    assert attempt2.find("Failover") is None
    assert attempt2.get("ttsProvider") == "Google"
    attempt3 = _relay(relay_twiml(
        HOST, 3, "Google", "telephony",
        "Amazon", "Joanna-Neural", welcome=False, secret=DUMMY_SECRET,
    ))
    assert attempt3.find("Failover") is None
    assert attempt3.get("ttsProvider") == "Amazon"
    assert attempt3.get("voice") == "Joanna-Neural"


def test_native_failover_flag_defaults_on_and_kill_switch_works():
    # Review verdict ADOPT: default on. Explicit off = pre-E3 TwiML.
    assert NATIVE_FAILOVER_ENABLED is True
    off = _relay(relay_twiml(
        HOST, 1, "Deepgram", "nova-3-general",
        "ElevenLabs", EMBER_VOICE, secret=DUMMY_SECRET,
        native_failover=False,
    ))
    assert off.find("Failover") is None
    on = _relay(relay_twiml(
        HOST, 1, "Deepgram", "nova-3-general",
        "ElevenLabs", EMBER_VOICE, secret=DUMMY_SECRET,
        native_failover=True,
    ))
    assert on.find("Failover") is not None


def test_native_failover_backup_edges():
    # Only attempt 1 gets the in-session hop.
    assert native_failover_backup(2, "Deepgram", "Google") is None
    assert native_failover_backup(3, "Google", "Amazon") is None
    # A dimension at its chain end contributes no backup attributes.
    backup = native_failover_backup(1, "Google", "ElevenLabs")
    assert backup["ttsProvider"] == "Google"
    assert "transcriptionProvider" not in backup
    # Nothing left to fail over to: no element at all.
    assert native_failover_backup(1, "Google", "Amazon") is None
    # Unknown providers: no guessed backup.
    assert native_failover_backup(1, "Nope", "Nope") is None


def test_manual_errorcode_chain_unchanged():
    # TTS error advances TTS only; STT error advances STT only;
    # attempt cap and chain ends close the call (SPEC SS2.5).
    nxt = failover_config(1, "Deepgram", "ElevenLabs", 64111, {})
    assert (nxt["attempt"], nxt["tts_provider"], nxt["stt_provider"]) == (
        2, "Google", "Deepgram",
    )
    nxt = failover_config(1, "Deepgram", "ElevenLabs", 64114, {})
    assert (nxt["attempt"], nxt["tts_provider"], nxt["stt_provider"]) == (
        2, "ElevenLabs", "Google",
    )
    assert nxt["speech_model"] == "telephony"
    nxt = failover_config(
        2, "Google", "Google", None, {"reasonCode": "tts-failure"}
    )
    assert (nxt["attempt"], nxt["tts_provider"]) == (3, "Amazon")
    assert failover_config(3, "Google", "Amazon", 64111, {}) is None
    assert failover_config(2, "Google", "Amazon", 64112, {}) is None
    assert failover_config(2, "Google", "Google", 64114, {}) is None

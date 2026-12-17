"""Relay-secret auth and TwiML shape tests. No network, dummy secret only.
Run: python -m pytest tests/ -q
"""

import sys
import xml.etree.ElementTree as ET
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.auth import validate_relay_secret  # noqa: E402
from app.main import EMBER_VOICE, app, relay_twiml  # noqa: E402

DUMMY_SECRET = "dummy-secret-for-tests"


def test_validate_relay_secret_fail_closed():
    assert validate_relay_secret(DUMMY_SECRET, DUMMY_SECRET) is True
    assert validate_relay_secret("wrong", DUMMY_SECRET) is False
    assert validate_relay_secret("", DUMMY_SECRET) is False
    assert validate_relay_secret(None, DUMMY_SECRET) is False
    # Unset server secret rejects everything, even an empty presentation.
    assert validate_relay_secret(DUMMY_SECRET, "") is False
    assert validate_relay_secret("", "") is False
    assert validate_relay_secret(None, "") is False


def test_twiml_carries_secret_and_turn_taking():
    twiml = relay_twiml(
        "ember.example.com", 1, "Deepgram", "nova-3-general",
        "ElevenLabs", EMBER_VOICE, secret=DUMMY_SECRET,
    )
    root = ET.fromstring(twiml)
    connect = root.find("Connect")
    relay = connect.find("ConversationRelay")
    assert relay.get("voice") == EMBER_VOICE
    assert relay.get("url") == (
        f"wss://ember.example.com/relay?secret={DUMMY_SECRET}"
    )
    assert f"secret={DUMMY_SECRET}" in connect.get("action")
    # Explicit turn-taking (leading-edge review E4).
    assert relay.get("eotThreshold") == "0.8"
    assert relay.get("turnMinSilence") == "300"
    assert relay.get("reportInputDuringAgentSpeech") == "any"
    params = {p.get("name"): p.get("value") for p in relay.findall("Parameter")}
    assert params["ttsProvider"] == "ElevenLabs"
    assert params["persona"] == "ember"


def test_twiml_failover_attempt_names_provider():
    twiml = relay_twiml(
        "ember.example.com", 2, "Deepgram", "nova-3-general",
        "Google", "en-US-Journey-O", welcome=False, secret=DUMMY_SECRET,
    )
    relay = ET.fromstring(twiml).find("Connect/ConversationRelay")
    params = {p.get("name"): p.get("value") for p in relay.findall("Parameter")}
    assert params["ttsProvider"] == "Google"
    assert relay.get("welcomeGreeting") is None


@pytest.fixture()
def client(monkeypatch):
    monkeypatch.setenv("RELAY_SECRET", DUMMY_SECRET)
    monkeypatch.setenv("PUBLIC_HOST", "ember.example.com")
    monkeypatch.delenv("GROQ_API_KEY", raising=False)
    return TestClient(app)


def test_voice_endpoint_requires_secret(client):
    ok = client.post("/voice", params={"secret": DUMMY_SECRET})
    assert ok.status_code == 200
    assert EMBER_VOICE in ok.text
    assert client.post("/voice").status_code == 403
    assert client.post("/voice", params={"secret": "wrong"}).status_code == 403


def test_relay_ended_requires_secret(client):
    form = {"SessionStatus": "completed"}
    ok = client.post(
        "/relay-ended", params={"secret": DUMMY_SECRET}, data=form
    )
    assert ok.status_code == 200
    assert client.post("/relay-ended", data=form).status_code == 403


def test_websocket_requires_secret(client):
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect("/relay") as ws:
            ws.receive_text()
    # With the secret but no Groq key, the socket closes 1011 (server
    # misconfiguration), not 1008 (auth) — auth passed.
    with pytest.raises(WebSocketDisconnect) as excinfo:
        with client.websocket_connect(f"/relay?secret={DUMMY_SECRET}") as ws:
            ws.receive_text()
    assert excinfo.value.code == 1011

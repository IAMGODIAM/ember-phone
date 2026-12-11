"""Ember on the phone — FastAPI server for Twilio Conversation Relay.

Endpoints (SPEC.md SS4.1):
- POST /voice        Twilio webhook -> <ConversationRelay> TwiML (attempt 1).
- POST /relay-ended  <Connect action> -> failover TwiML or closing TwiML.
- GET  /relay        WebSocket upgrade for Conversation Relay (wss://).
- GET  /health       Liveness probe -> {"ok": true}.

Signature validation is fail-closed: a missing TWILIO_AUTH_TOKEN or a bad
X-Twilio-Signature returns 403 / closes the socket. The token itself arrives
only from the environment (runtime surrogate at deploy time); it is never
logged and never written anywhere.
"""

import json
import os
import xml.etree.ElementTree as ET

import uvicorn
from dotenv import load_dotenv
from fastapi import FastAPI, Request, Response, WebSocket
from fastapi.responses import JSONResponse

from .ember import normalize_for_speech  # noqa: F401  (re-exported for tests)
from .jsonlog import log_event
from .llm import GroqClient
from .relay import handle_relay_socket
from .twilio_signing import validate_twilio_request

load_dotenv()

EMBER_VOICE = "OnoQZ92BOK5tmP2lxCW5-v4-0.55_0.75"
WELCOME_GREETING = "Hey, it's Ember. You called the right number — what's on your mind?"
MAX_ATTEMPTS = 3

# Failover chains (SPEC.md SS2.5). TTS: ElevenLabs -> Google -> Amazon.
# STT: Deepgram nova-3-general -> Google telephony.
TTS_CHAIN = [
    ("ElevenLabs", EMBER_VOICE),
    ("Google", "en-US-Journey-O"),
    ("Amazon", "Joanna-Neural"),
]
STT_CHAIN = [
    ("Deepgram", "nova-3-general"),
    ("Google", "telephony"),
]

app = FastAPI(title="ember-phone")


def _public_host(request=None):
    host = os.environ.get("PUBLIC_HOST", "")
    if host:
        return host
    if request is not None:
        return request.headers.get("host", "")
    return ""


def _groq_client():
    api_key = os.environ.get("GROQ_API_KEY", "")
    if not api_key:
        return None
    return GroqClient(api_key)


def _auth_token():
    return os.environ.get("TWILIO_AUTH_TOKEN", "")


def relay_twiml(host, attempt, stt_provider, speech_model, tts_provider,
                voice, welcome=True):
    """Build the <ConversationRelay> TwiML for one attempt.

    ElementTree guarantees well-formed XML (the action URL's & is escaped
    as &amp; automatically).
    """
    response = ET.Element("Response")
    action_url = (
        f"https://{host}/relay-ended"
        f"?attempt={attempt}&stt={stt_provider}&tts={tts_provider}"
    )
    connect = ET.SubElement(response, "Connect", {"action": action_url})
    attrs = {
        "url": f"wss://{host}/relay",
        "language": "en-US",
        "ttsProvider": tts_provider,
        "voice": voice,
        "transcriptionProvider": stt_provider,
        "speechModel": speech_model,
        "turnDetection": "true",
        "speechTimeout": "auto",
        "interruptible": "any",
        "interruptSensitivity": "medium",
        "ignoreBackchannel": "true",
        "echoPromptFiltering": "true",
        "elevenlabsTextNormalization": "off",
        "profanityFilter": "true",
        "applicationReconnect": "true",
        "events": "speaker-events tokens-played config-updated",
        "hints": "Ember,E5 Enclave,Halo,Eden,nursery,garden",
    }
    if welcome:
        attrs["welcomeGreeting"] = WELCOME_GREETING
        attrs["welcomeGreetingInterruptible"] = "any"
    attrs["dtmfDetection"] = "false"
    relay = ET.SubElement(connect, "ConversationRelay", attrs)
    ET.SubElement(relay, "Parameter", {"name": "attempt", "value": str(attempt)})
    ET.SubElement(relay, "Parameter", {"name": "persona", "value": "ember"})
    return ET.tostring(response, encoding="unicode", xml_declaration=True)


def failover_config(attempt, stt_provider, tts_provider, error_code,
                    handoff_data):
    """Next (stt, speech_model, tts, voice) after a failure, or None.

    Branch on ErrorCode (SPEC.md SS2.5), never only on SessionStatus:
    - 64114 (STT error)        -> advance STT, keep TTS.
    - 64111/64112 (TTS error)  -> advance TTS, keep STT. A mid-call
      tts-failure handoff (reasonCode) counts the same.
    - 64103 (WS connect error) -> retry the same providers once.
    - anything else            -> retry the same providers once.
    Past MAX_ATTEMPTS, or past the end of a chain that must advance, -> None
    (the caller gets the closing <Say> instead).
    """
    if attempt >= MAX_ATTEMPTS:
        return None
    tts_index = next(
        (i for i, (name, _) in enumerate(TTS_CHAIN) if name == tts_provider),
        0,
    )
    stt_index = next(
        (i for i, (name, _) in enumerate(STT_CHAIN) if name == stt_provider),
        0,
    )
    tts_failed = error_code in (64111, 64112) or (
        isinstance(handoff_data, dict)
        and handoff_data.get("reasonCode") == "tts-failure"
    )
    if error_code == 64114:
        if stt_index + 1 >= len(STT_CHAIN):
            return None
        stt_index += 1
    elif tts_failed:
        if tts_index + 1 >= len(TTS_CHAIN):
            return None
        tts_index += 1
    # 64103 and unknown errors: same providers, next attempt.
    stt_name, speech_model = STT_CHAIN[stt_index]
    tts_name, voice = TTS_CHAIN[tts_index]
    return {
        "attempt": attempt + 1,
        "stt_provider": stt_name,
        "speech_model": speech_model,
        "tts_provider": tts_name,
        "voice": voice,
    }


def closing_twiml():
    response = ET.Element("Response")
    say = ET.SubElement(response, "Say")
    say.text = "Sorry — I'm having trouble with my voice today. Please call back later."
    ET.SubElement(response, "Hangup")
    return ET.tostring(response, encoding="unicode", xml_declaration=True)


@app.get("/health")
async def health():
    return {"ok": True}


@app.post("/voice")
async def voice(request: Request):
    host = _public_host(request)
    if not await validate_twilio_request(request, _auth_token(), host):
        log_event("voice_rejected_unsigned")
        return Response(content="Forbidden", status_code=403)
    attempt = int(request.query_params.get("attempt", "1"))
    stt = request.query_params.get("stt", "Deepgram")
    tts = request.query_params.get("tts", "ElevenLabs")
    stt_index = next(
        (i for i, (name, _) in enumerate(STT_CHAIN) if name == stt), 0
    )
    tts_index = next(
        (i for i, (name, _) in enumerate(TTS_CHAIN) if name == tts), 0
    )
    stt_name, speech_model = STT_CHAIN[stt_index]
    tts_name, voice = TTS_CHAIN[tts_index]
    twiml = relay_twiml(host, attempt, stt_name, speech_model, tts_name, voice)
    return Response(content=twiml, media_type="text/xml")


@app.post("/relay-ended")
async def relay_ended(request: Request):
    host = _public_host(request)
    if not await validate_twilio_request(request, _auth_token(), host):
        log_event("relay_ended_rejected_unsigned")
        return Response(content="Forbidden", status_code=403)
    form = await request.form()
    fields = {k: v for k, v in form.multi_items()}
    error_code = fields.get("ErrorCode")
    try:
        error_code = int(error_code) if error_code else None
    except ValueError:
        error_code = None
    handoff = {}
    raw_handoff = fields.get("HandoffData", "")
    if raw_handoff:
        try:
            handoff = json.loads(raw_handoff)
        except json.JSONDecodeError:
            handoff = {"raw": raw_handoff}
    log_event(
        "relay_ended",
        call_sid=fields.get("CallSid"),
        session_status=fields.get("SessionStatus"),
        session_duration=fields.get("SessionDuration"),
        error_code=error_code,
        handoff=handoff,
    )
    attempt = int(request.query_params.get("attempt", "1"))
    stt = request.query_params.get("stt", "Deepgram")
    tts = request.query_params.get("tts", "ElevenLabs")
    if fields.get("SessionStatus") == "completed" and error_code is None:
        return Response(
            content='<?xml version="1.0" encoding="UTF-8"?><Response/>',
            media_type="text/xml",
        )
    nxt = failover_config(attempt, stt, tts, error_code, handoff)
    if nxt is None:
        return Response(content=closing_twiml(), media_type="text/xml")
    twiml = relay_twiml(
        host,
        nxt["attempt"],
        nxt["stt_provider"],
        nxt["speech_model"],
        nxt["tts_provider"],
        nxt["voice"],
        welcome=False,  # do not greet twice on a failover resume
    )
    return Response(content=twiml, media_type="text/xml")


@app.websocket("/relay")
async def relay(websocket: WebSocket):
    from .twilio_signing import validate_websocket_signature

    host = _public_host(websocket)
    # Signature first: an unsigned request must not learn anything about
    # the server's configuration (including whether Groq is wired).
    if not validate_websocket_signature(
        websocket.headers, _auth_token(), host
    ):
        log_event("relay_rejected_unsigned", host=host)
        await websocket.close(code=1008)
        return
    groq_client = _groq_client()
    if groq_client is None:
        log_event("relay_rejected_no_groq_key")
        await websocket.close(code=1011)
        return
    await handle_relay_socket(websocket, groq_client, _auth_token(), host)


@app.get("/")
async def index():
    return JSONResponse(
        {
            "service": "ember-phone",
            "track": "Twilio Voice AI Hackathon, Track 2",
            "call": "+1 305-257-8719",
        }
    )


if __name__ == "__main__":
    uvicorn.run(
        "app.main:app",
        host="0.0.0.0",
        port=int(os.environ.get("PORT", "8000")),
    )

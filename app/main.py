"""Ember on the phone — FastAPI server for Twilio Conversation Relay.

Endpoints (SPEC.md SS4.1):
- POST /voice        Twilio webhook -> <ConversationRelay> TwiML (attempt 1).
- POST /relay-ended  <Connect action> -> failover TwiML or closing TwiML.
- GET  /relay        WebSocket upgrade for Conversation Relay (wss://).
- GET  /health       Liveness probe -> {"ok": true}.

Secret validation is fail-closed: a missing RELAY_SECRET or a missing or
mismatched ?secret= parameter returns 403 / closes the socket. The secret
is server-generated, arrives only from the environment, and is never
logged and never written anywhere. (Twilio signature validation needs the
account's literal auth token, which this server never holds — see
app/auth.py.)
"""

import json
import os
import xml.etree.ElementTree as ET

import uvicorn
from dotenv import load_dotenv
from fastapi import FastAPI, Request, Response, WebSocket
from fastapi.responses import JSONResponse

from .auth import relay_secret, secret_query, validate_relay_secret
from .ember import normalize_for_speech  # noqa: F401  (re-exported for tests)
from .jsonlog import log_event
from .llm import GroqClient
from .relay import handle_relay_socket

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

# Native ConversationRelay <Failover> (leading-edge review E3, GA
# 2026-11-18): Twilio switches to the backup STT/TTS in-session, call
# stays up. It is the FIRST failover hop, emitted on attempt 1 only,
# ahead of the /relay-ended ErrorCode chain above (attempts 2-3,
# unchanged). Native allows one backup per language, so it augments
# rather than replaces the chain.
#
# VERIFY AT DEPLOY against the TwiML reference before the number is
# repointed (seat egress was down when this landed; the review gives
# behavior, not syntax). The element/attribute spelling below mirrors
# <ConversationRelay>'s own attribute names and is a DESIGN guess until
# checked:
# - element name/casing and parent (<ConversationRelay> vs <Language>
#   vs <Connect>), and child order relative to <Parameter>;
# - attribute names for backup TTS provider/voice and STT
#   provider/model, and whether `language` is required to scope the
#   one-backup-per-language rule;
# - whether one element carries both STT and TTS backup, or they are
#   separate elements/attributes;
# - which errors trigger the in-session switch, and what the server
#   sees when it fires: does a 64111/64112 WebSocket `error` frame
#   arrive before the switch (our watchdog ends the session on those
#   codes and would defeat the in-session hop), only after the backup
#   also fails, or not at all on a successful switch? Does any frame
#   (setup/config-updated) report the now-active provider? Our audio-
#   tag strip keys off setup customParameters.ttsProvider, so a silent
#   switch to the Google voice could read allow-listed tags aloud;
# - if the backup also fails and the session ends, whether the action
#   callback reports which provider was active at the end — the action
#   URL still says attempt=1/tts=ElevenLabs, so the manual chain would
#   otherwise retry Google (the native backup) as attempt 2;
# - whether a native switch counts against attempts/billing, and
#   account/addendum coverage for the element.
# If the reference contradicts the spelling, fix it here or flip this
# flag off — the manual chain alone is the pre-E3 behavior.
NATIVE_FAILOVER_ENABLED = True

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


def native_failover_backup(attempt, stt_provider, tts_provider):
    """Backup provider attrs for the native <Failover> first hop, or None.

    Attempt 1 only: the in-session hop sits ahead of the manual
    ErrorCode chain, which owns attempts 2-3 unchanged. The backup is
    the next entry in each chain; a dimension already at its chain end
    contributes no attributes. None when neither dimension has a next
    entry (nothing to fail over to).
    """
    if attempt != 1:
        return None
    backup = {"language": "en-US"}
    tts_index = next(
        (i for i, (name, _) in enumerate(TTS_CHAIN) if name == tts_provider),
        None,
    )
    if tts_index is not None and tts_index + 1 < len(TTS_CHAIN):
        backup["ttsProvider"], backup["voice"] = TTS_CHAIN[tts_index + 1]
    stt_index = next(
        (i for i, (name, _) in enumerate(STT_CHAIN) if name == stt_provider),
        None,
    )
    if stt_index is not None and stt_index + 1 < len(STT_CHAIN):
        backup["transcriptionProvider"], backup["speechModel"] = STT_CHAIN[
            stt_index + 1
        ]
    if len(backup) == 1:  # language only — no backup provider at all
        return None
    return backup


def relay_twiml(host, attempt, stt_provider, speech_model, tts_provider,
                voice, welcome=True, secret=None, native_failover=None):
    """Build the <ConversationRelay> TwiML for one attempt.

    ElementTree guarantees well-formed XML (the action URL's & is escaped
    as &amp; automatically). The relay secret rides on both emitted URLs
    (the <Connect action> callback and the Relay WebSocket) so Twilio
    presents it back on every request this server must authenticate.

    native_failover: None follows NATIVE_FAILOVER_ENABLED; True/False
    forces the <Failover> first hop on/off (tests, deploy kill-switch).
    Even when on, the element appears only where
    native_failover_backup() finds a backup (attempt 1).
    """
    if secret is None:
        secret = relay_secret()
    response = ET.Element("Response")
    action_url = (
        f"https://{host}/relay-ended"
        f"?attempt={attempt}&stt={stt_provider}&tts={tts_provider}"
        f"&{secret_query(secret)}"
    )
    connect = ET.SubElement(response, "Connect", {"action": action_url})
    attrs = {
        "url": f"wss://{host}/relay?{secret_query(secret)}",
        "language": "en-US",
        "ttsProvider": tts_provider,
        "voice": voice,
        "transcriptionProvider": stt_provider,
        "speechModel": speech_model,
        "turnDetection": "true",
        # Explicit turn-taking (leading-edge review E4): pin the documented
        # defaults instead of letting them silently govern, and report
        # caller input during agent speech so interrupt bookkeeping
        # (heard-prefix history) is never starved. Tune on real calls.
        "eotThreshold": "0.8",
        "turnMinSilence": "300",
        "reportInputDuringAgentSpeech": "any",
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
    if native_failover is None:
        native_failover = NATIVE_FAILOVER_ENABLED
    if native_failover:
        backup = native_failover_backup(attempt, stt_provider, tts_provider)
        if backup is not None:
            # First hop: in-session switch to the backup providers.
            # Spelling is a DESIGN guess — see NATIVE_FAILOVER_ENABLED.
            ET.SubElement(relay, "Failover", backup)
    ET.SubElement(relay, "Parameter", {"name": "attempt", "value": str(attempt)})
    ET.SubElement(relay, "Parameter", {"name": "persona", "value": "ember"})
    # The socket handler strips ElevenLabs audio tags when a failover TTS
    # voice is speaking; it learns the provider from setup customParameters.
    ET.SubElement(
        relay, "Parameter", {"name": "ttsProvider", "value": tts_provider}
    )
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
    if not validate_relay_secret(request.query_params.get("secret")):
        log_event("voice_rejected_bad_secret")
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
    if not validate_relay_secret(request.query_params.get("secret")):
        log_event("relay_ended_rejected_bad_secret")
        return Response(content="Forbidden", status_code=403)
    # Twilio posts application/x-www-form-urlencoded. Parse it directly:
    # request.form() needs python-multipart, which is not a dependency of
    # this server, and would crash the callback at runtime.
    from urllib.parse import parse_qs

    body = (await request.body()).decode("utf-8", "replace")
    fields = {k: v[0] for k, v in parse_qs(body).items() if v}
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
    # Secret first: an unauthenticated request must not learn anything about
    # the server's configuration (including whether Groq is wired).
    if not validate_relay_secret(websocket.query_params.get("secret")):
        log_event("relay_rejected_bad_secret")
        await websocket.close(code=1008)
        return
    groq_client = _groq_client()
    if groq_client is None:
        log_event("relay_rejected_no_groq_key")
        await websocket.close(code=1011)
        return
    await handle_relay_socket(websocket, groq_client)


@app.get("/")
async def index():
    return JSONResponse(
        {
            "service": "ember-phone",
            "track": "Twilio Voice AI Hackathon, Track 2",
            "call": "+1 762-362-5283",
        }
    )


if __name__ == "__main__":
    uvicorn.run(
        "app.main:app",
        host="0.0.0.0",
        port=int(os.environ.get("PORT", "8000")),
        # The relay secret rides in request URLs; uvicorn's access log
        # records full URLs and would write the secret to the log file.
        # Keep it off here and in any supervisor command (--no-access-log).
        access_log=False,
    )

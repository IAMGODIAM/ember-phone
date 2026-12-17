"""Local smoke test for ember-phone: SPEC.md SS6.1 checks P0-P3.

Usage (from the repo root, with the server running locally):
    RELAY_SECRET=dummy-secret PUBLIC_HOST=127.0.0.1:8000 \
        python scripts/smoke.py [--base http://127.0.0.1:8000] [--mock-call]

- P0: GET /health returns {"ok": true}.
- P1: POST /voice with the relay secret returns TwiML containing the exact
     Ember voice string; without the secret it is rejected (403).
- P2: WebSocket handshake to /relay without the secret is rejected; with
     the secret the socket accepts (setup is echoed in the server log).
- P3: one streamed Groq chat completion from the server process env returns
     tokens; first-token latency and x-ratelimit-remaining-* headers logged.
     SKIPPED (not failed) when GROQ_API_KEY is unset.
- --mock-call: after P2, sends setup + a prompt over the authenticated
  socket and waits for Ember's text tokens (needs GROQ_API_KEY).

The relay secret used here is a DUMMY value, matching the dummy secret the
local server was started with. Never run this script against a deployed
server with its real secret in your shell history.
"""

import argparse
import asyncio
import json
import os
import sys
import time

import httpx
import websockets

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from app.main import EMBER_VOICE  # noqa: E402
from app.relay import FALLBACK_REPLY  # noqa: E402


async def check_p0(base):
    async with httpx.AsyncClient(trust_env=False) as client:
        start = time.monotonic()
        resp = await client.get(f"{base}/health", timeout=5)
        elapsed_ms = (time.monotonic() - start) * 1000
        ok = resp.status_code == 200 and resp.json() == {"ok": True}
        print(f"P0 health: {'PASS' if ok else 'FAIL'} "
              f"status={resp.status_code} body={resp.text.strip()} "
              f"elapsed={elapsed_ms:.0f}ms")
        return ok


async def check_p1(base, secret, host):
    async with httpx.AsyncClient(trust_env=False) as client:
        resp = await client.post(
            f"{base}/voice", params={"secret": secret}, timeout=5
        )
        body = resp.text
        ok = resp.status_code == 200 and EMBER_VOICE in body \
            and "<ConversationRelay" in body
        print(f"P1 TwiML (with secret): {'PASS' if ok else 'FAIL'} "
              f"status={resp.status_code} voice_string_present={EMBER_VOICE in body}")
        resp2 = await client.post(f"{base}/voice", timeout=5)
        ok2 = resp2.status_code == 403
        print(f"P1 TwiML (no secret): {'PASS' if ok2 else 'FAIL'} "
              f"status={resp2.status_code} (expect 403)")
        return ok and ok2


async def check_p2(base, secret, host):
    ws_url = base.replace("http://", "ws://").replace("https://", "wss://") + "/relay"
    # Handshake without the secret must be rejected.
    try:
        async with websockets.connect(ws_url, close_timeout=2) as ws:
            await ws.recv()
        print("P2 WS (no secret): FAIL — socket accepted without the secret")
        unsigned_ok = False
    except Exception as exc:  # noqa: BLE001 - rejection is the expected path
        print(f"P2 WS (no secret): PASS — rejected ({type(exc).__name__})")
        unsigned_ok = True
    # Handshake with the secret must be accepted.
    signed_ok = False
    try:
        async with websockets.connect(
            f"{ws_url}?secret={secret}", close_timeout=5
        ) as ws:
            await ws.send(json.dumps({
                "type": "setup", "callSid": "SMOKE-TEST",
                "from": "+13050000000", "connectionType": "new",
            }))
            await asyncio.sleep(0.5)
        print("P2 WS (with secret): PASS — socket accepted, setup sent")
        signed_ok = True
    except Exception as exc:  # noqa: BLE001
        print(f"P2 WS (with secret): FAIL — {type(exc).__name__}: {exc}")
    return unsigned_ok and signed_ok


async def check_p3():
    api_key = os.environ.get("GROQ_API_KEY", "")
    if not api_key:
        print("P3 Groq probe: SKIP — GROQ_API_KEY unset (no surrogate in env)")
        return None
    from app.llm import GroqClient
    client = GroqClient(api_key)
    messages = [
        {"role": "system", "content": "Reply in one short sentence."},
        {"role": "user", "content": "Hi Ember, who are you?"},
    ]
    start = time.monotonic()
    first_token_at = None
    tokens = []
    try:
        async for token in client.stream(messages):
            if first_token_at is None:
                first_token_at = time.monotonic()
            tokens.append(token)
    except Exception as exc:  # noqa: BLE001
        print(f"P3 Groq probe: FAIL — {type(exc).__name__}: {exc}")
        return False
    total_ms = (time.monotonic() - start) * 1000
    first_ms = ((first_token_at - start) * 1000) if first_token_at else None
    reply = "".join(tokens)
    ok = bool(reply.strip()) and (first_ms is not None and first_ms < 2000)
    print(f"P3 Groq probe: {'PASS' if ok else 'FAIL'} "
          f"first_token={first_ms:.0f}ms total={total_ms:.0f}ms "
          f"rate_limit={client.last_rate_limit} reply={reply.strip()!r}")
    return ok


async def mock_call(base, secret, host):
    ws_url = base.replace("http://", "ws://").replace("https://", "wss://") + "/relay"
    async with websockets.connect(
        f"{ws_url}?secret={secret}", close_timeout=10
    ) as ws:
        await ws.send(json.dumps({
            "type": "setup", "callSid": "SMOKE-MOCK-CALL",
            "from": "+13050000000", "connectionType": "new",
        }))
        await ws.send(json.dumps({
            "type": "prompt", "voicePrompt": "Hi Ember, who are you?",
            "last": True,
        }))
        heard = []
        try:
            async with asyncio.timeout(20):
                async for raw in ws:
                    msg = json.loads(raw)
                    if msg.get("type") == "text" and msg.get("token"):
                        heard.append(msg["token"])
                    if msg.get("type") == "text" and msg.get("last"):
                        break
        except TimeoutError:
            pass
        reply = "".join(heard)
        # A fallback reply is NEVER a pass (fix 2026-12-10: the old check
        # counted any non-empty reply, and the relay's GroqError fallback
        # string passed as if Ember had answered). The 0-turns / llm_error
        # server-log check the brief asked for cannot be done client-side —
        # the smoke runner has no access to the server's log — so the
        # fallback-string comparison is the operative check here.
        if reply.strip() == FALLBACK_REPLY:
            print(f"MOCK-CALL: FAIL — reply is the GroqError fallback, "
                  f"not an Ember reply: {reply.strip()!r}")
            return False
        print(f"MOCK-CALL: reply={reply.strip()!r}")
        return bool(reply.strip())


async def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--base", default="http://127.0.0.1:8000")
    parser.add_argument("--mock-call", action="store_true")
    args = parser.parse_args()
    secret = os.environ.get("RELAY_SECRET", "")
    host = os.environ.get("PUBLIC_HOST", "127.0.0.1:8000")
    if not secret:
        print("RELAY_SECRET is required (a dummy value is fine for local smoke).")
        return 1
    results = {}
    results["P0"] = await check_p0(args.base)
    results["P1"] = await check_p1(args.base, secret, host)
    results["P2"] = await check_p2(args.base, secret, host)
    results["P3"] = await check_p3()
    if args.mock_call:
        if os.environ.get("GROQ_API_KEY"):
            results["MOCK-CALL"] = await mock_call(args.base, secret, host)
        else:
            print("MOCK-CALL: SKIP — GROQ_API_KEY unset")
    print("SUMMARY:", {k: ("PASS" if v else "FAIL" if v is False else "SKIP")
                       for k, v in results.items()})
    failed = [k for k, v in results.items() if v is False]
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))

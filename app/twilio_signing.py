"""Twilio request-signature validation (X-Twilio-Signature).

Algorithm (Twilio docs): signature = base64(HMAC-SHA1(auth_token,
url + sorted POST params concatenated as key+value)). The URL is the full
public URL Twilio requested, query string included; POST params are the form
fields. The WebSocket handshake is signed over the wss:// URL with no params.

Fail closed: a missing auth token or a missing/invalid signature is a
rejection, never a pass.
"""

import base64
import hashlib
import hmac


def compute_signature(auth_token, url, params=None):
    """Return Twilio's expected signature for (url, params)."""
    data = url
    for key in sorted(params or {}):
        data += key + str(params[key])
    digest = hmac.new(
        auth_token.encode("utf-8"), data.encode("utf-8"), hashlib.sha1
    ).digest()
    return base64.b64encode(digest).decode("utf-8")


def validate_signature(auth_token, url, params=None, signature=None):
    """True only when a token and a matching signature are both present."""
    if not auth_token or not signature:
        return False
    expected = compute_signature(auth_token, url, params)
    return hmac.compare_digest(expected, signature)


async def validate_twilio_request(request, auth_token, public_host):
    """Validate a Twilio webhook (POST) request.

    Rebuilds the public URL Twilio called: https://<public-host><path>[?query].
    Returns True only on a valid signature.
    """
    signature = request.headers.get("x-twilio-signature", "")
    path = request.url.path
    query = request.url.query
    url = f"https://{public_host}{path}"
    if query:
        url += f"?{query}"
    try:
        form = await request.form()
        params = {k: v for k, v in form.multi_items()}
    except Exception:
        params = {}
    return validate_signature(auth_token, url, params, signature)


def validate_websocket_signature(headers, auth_token, public_host):
    """Validate the X-Twilio-Signature on a Conversation Relay handshake.

    Twilio signs the wss:// URL it connected to, with no params.
    """
    signature = headers.get("x-twilio-signature", "")
    url = f"wss://{public_host}/relay"
    return validate_signature(auth_token, url, {}, signature)

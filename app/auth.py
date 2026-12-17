"""Relay-secret authentication for Twilio webhooks and the Relay socket.

Twilio's X-Twilio-Signature HMAC needs the account's literal auth token.
This server never holds that token: credentials arrive only as runtime
surrogates, which cannot sign or verify an HMAC. So the server generates
its own secret (env RELAY_SECRET, set at deploy time) and Twilio carries
it back on every request:

- The TwiML App voice URL is https://<PUBLIC_HOST>/voice?secret=...
- The <Connect action> URL and the ConversationRelay wss:// URL this
  server emits carry the same secret as a query parameter.

/voice, /relay-ended, and the /relay WebSocket validate the presented
secret with a constant-time comparison and fail closed: an unset server
secret or a missing/mismatched presented secret is a rejection, never a
pass. The secret is never logged.
"""

import hmac
import os
from urllib.parse import quote


def relay_secret():
    """The server-generated secret from the environment ('' if unset)."""
    return os.environ.get("RELAY_SECRET", "")


def validate_relay_secret(presented, expected=None):
    """True only when both secrets are present and match (constant-time)."""
    if expected is None:
        expected = relay_secret()
    if not expected or not presented:
        return False
    return hmac.compare_digest(
        str(presented).encode("utf-8"), str(expected).encode("utf-8")
    )


def secret_query(secret):
    """URL-encoded `secret=...` query fragment for emitted URLs."""
    return "secret=" + quote(secret, safe="")

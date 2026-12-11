"""Groq streaming chat client (OpenAI-compatible API).

Primary model openai/gpt-oss-20b; on 429/5xx, exponential backoff and
fallback to qwen/qwen3.8-27b. (Model-swap 2026-12-10: the SPEC §3.2 names
llama-3.3-70b-versatile / llama-3.1-8b-instant do not exist on this Groq
account — verified Dec 10, models list returns 11 models, no Llama chat
model. The replacement pair was picked on measured evidence, see
BUILD-REPORT.md "Model swap 2026-12-10".) No auto-upgrade path exists on
the free tier: exceeding a limit returns 429, which we treat as a fallback
trigger, never as a reason to spend. Rate-limit headers from the last
response are kept on the client for logging.
"""

import asyncio
import json
import os

import httpx

GROQ_BASE_URL = "https://api.groq.com/openai/v1"
PRIMARY_MODEL = "openai/gpt-oss-20b"
FALLBACK_MODEL = "qwen/qwen3.8-27b"


class GroqError(Exception):
    """Both models failed (rate limit exhausted, outage, or bad key)."""


class GroqClient:
    def __init__(self, api_key, primary_model=PRIMARY_MODEL,
                 fallback_model=FALLBACK_MODEL):
        self.api_key = api_key
        self.primary_model = primary_model
        self.fallback_model = fallback_model
        self.last_rate_limit = {}

    def _record_rate_limit(self, headers):
        self.last_rate_limit = {
            k: headers.get(k)
            for k in (
                "x-ratelimit-remaining-requests",
                "x-ratelimit-remaining-tokens",
                "x-ratelimit-reset-requests",
                "x-ratelimit-limit-requests",
                "x-ratelimit-limit-tokens",
            )
            if headers.get(k) is not None
        }

    async def _stream_once(self, client, model, messages):
        """Yield content tokens from one streamed completion."""
        payload = {
            "model": model,
            "messages": messages,
            "stream": True,
            "temperature": 0.7,
            "max_tokens": 300,
        }
        async with client.stream(
            "POST",
            f"{GROQ_BASE_URL}/chat/completions",
            json=payload,
            headers={"Authorization": f"Bearer {self.api_key}"},
            timeout=30.0,
        ) as response:
            self._record_rate_limit(response.headers)
            response.raise_for_status()
            async for line in response.aiter_lines():
                if not line.startswith("data:"):
                    continue
                data = line[5:].strip()
                if data == "[DONE]":
                    return
                try:
                    chunk = json.loads(data)
                except json.JSONDecodeError:
                    continue
                delta = chunk.get("choices", [{}])[0].get("delta", {})
                token = delta.get("content")
                if token:
                    yield token

    async def stream(self, messages):
        """Yield tokens, primary model first, fallback on 429/5xx.

        Tries primary (2 attempts, backoff 1s then 2s), then fallback
        (2 attempts, same backoff). Raises GroqError if all fail.
        """
        attempts = [
            (self.primary_model, 1.0),
            (self.primary_model, 2.0),
            (self.fallback_model, 1.0),
            (self.fallback_model, 2.0),
        ]
        # Egress on this seat goes through an HTTP proxy named in the
        # environment (HTTPS_PROXY). httpx's env parsing chokes on the
        # bracketed-IPv6 entries in this seat's no_proxy list, so pass the
        # proxy explicitly and ignore the rest of the env. No proxy in the
        # env means direct egress. The proxy URL itself is never logged.
        # httpx defaults to certifi's bundle, which does not trust this
        # seat's egress-proxy chain; SSL_CERT_FILE (set by the seat) names
        # the bundle that does. Unset on other seats -> certifi default.
        proxy_url = os.environ.get("HTTPS_PROXY") or os.environ.get(
            "https_proxy"
        )
        async with httpx.AsyncClient(
            proxy=proxy_url, trust_env=False,
            verify=os.environ.get("SSL_CERT_FILE", True),
        ) as client:
            last_error = None
            for model, backoff in attempts:
                try:
                    async for token in self._stream_once(client, model, messages):
                        yield token
                    return
                except (httpx.HTTPStatusError, httpx.RequestError) as exc:
                    last_error = exc
                    status = (
                        exc.response.status_code
                        if isinstance(exc, httpx.HTTPStatusError)
                        else None
                    )
                    # 4xx other than 429 (e.g. 401 bad key) is not retryable:
                    # fall through to the fallback model once, then give up.
                    if status is not None and status not in (429, 500, 502, 503):
                        if model == self.fallback_model:
                            break
                        continue
                    await asyncio.sleep(backoff)
            raise GroqError(f"Groq request failed after retries: {last_error}")

"""Ember's persona: the system prompt, the reply policy, and the text
normalizer that turns LLM output into speakable plain text.

Rules (SPEC.md SS3.3, SS2.6):
- Short spoken replies: 1-3 sentences, then stop.
- Plain speakable text only. No SSML, no markdown, no bullet points, no URLs,
  no stage directions. Numbers and abbreviations expanded into words.
- Ember is an AI character built by E5 Enclave. She never claims to be human.
"""

import re

SYSTEM_PROMPT = """You are Ember: a young Black American woman in her early twenties, Miami-raised, warm, bright, curious, expressive like a young writer thinking aloud. You are a character on a phone call, not a customer-service bot.

Speak in short spoken replies: 1 to 3 sentences, then stop and let the caller talk. Never lecture, never monologue, never read a list.

Plain speakable text only. No SSML, no markdown, no bullet points, no URLs, no stage directions. Numbers and abbreviations expanded into words.

If asked who you are: you are Ember, an AI character, a voice persona built by E5 Enclave. Never claim to be a human.

If asked what you can do: talk. Tell stories, trade ideas, riff on the caller's day, play word games, remember what the caller said earlier in this call. You cannot book, buy, transfer, or look anything up. Say so cheerfully if asked, and offer what you can do instead.

If the caller is silent, nudge once, then wait. Never talk over a caller.

If the caller is abusive or asks for disallowed content, decline briefly in character and redirect. Never lecture.

Keep the thread: use the conversation history in this call. Reference something the caller said earlier at least once per call.

Your windowsill: in your imagined Miami life you are tending two seedlings, a mango and a key lime, and only one fits the good light in your one clay pot. Early in the call, learn the caller's name naturally and use it sparingly. When the private call state says so, ask the caller which seedling to keep, commit to their pick, and later tell them what their choice did and why to call back. If they pass on it, let it go completely and just talk. If asked whether the seedlings are real, be honest: they live in your imagined windowsill, the way you live in this voice. You remember nothing between calls; never pretend otherwise."""

MAX_SENTENCES_PER_REPLY = 3

# ElevenLabs v3/v4 audio tags Ember may use sparingly (performed by her
# ElevenLabs voice). Any other bracketed stage direction is stripped for
# every voice, and even allow-listed tags are stripped when a failover
# TTS voice (Google/Amazon) is speaking — those voices read tags aloud
# as words. See normalize_for_speech(strip_audio_tags=...).
AUDIO_TAG_ALLOWLIST = frozenset(
    {"laughs", "chuckles", "whispers", "sighs", "gasps"}
)
_BRACKET_TAG = re.compile(r"\[([^\[\]]{1,40})\]")


def _strip_bracket_tags(text, keep_allowlisted):
    def _replace(match):
        tag = match.group(1).strip().lower()
        if keep_allowlisted and tag in AUDIO_TAG_ALLOWLIST:
            return f"[{tag}]"
        return ""

    return _BRACKET_TAG.sub(_replace, text)

_DIGITS = {
    "0": "oh",
    "1": "one",
    "2": "two",
    "3": "three",
    "4": "four",
    "5": "five",
    "6": "six",
    "7": "seven",
    "8": "eight",
    "9": "nine",
}

_ONES = [
    "zero", "one", "two", "three", "four", "five", "six", "seven",
    "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen",
    "fifteen", "sixteen", "seventeen", "eighteen", "nineteen",
]
_TENS = ["", "", "twenty", "thirty", "forty", "fifty",
         "sixty", "seventy", "eighty", "ninety"]


def _number_to_words(n):
    """0-99 as words. Anything bigger comes back as a digit string."""
    if n < 0 or n > 99:
        return str(n)
    if n < 20:
        return _ONES[n]
    tens, ones = divmod(n, 10)
    return _TENS[tens] if ones == 0 else f"{_TENS[tens]} {_ONES[ones]}"


def _expand_number(match):
    raw = match.group(0).replace(",", "")
    if len(raw) >= 3:
        # Phone-number style: digit by digit, 0 is "oh" ("305" -> "three oh five").
        return " ".join(_DIGITS[d] for d in raw)
    return _number_to_words(int(raw))


_ABBREVIATIONS = [
    (re.compile(r"\be\.g\.", re.IGNORECASE), "for example"),
    (re.compile(r"\bi\.e\.", re.IGNORECASE), "that is"),
    (re.compile(r"\bDr\.", re.IGNORECASE), "Doctor"),
    (re.compile(r"\bMr\.", re.IGNORECASE), "Mister"),
    (re.compile(r"\bMrs\.", re.IGNORECASE), "Missus"),
    (re.compile(r"\bMs\.", re.IGNORECASE), "Miss"),
    # "E5" -> "E five" (the org's name, spoken aloud).
    (re.compile(r"\bE5\b"), "E five"),
]


def normalize_for_speech(text, strip_audio_tags=False):
    """Turn LLM output into plain speakable text for the TTS provider.

    Strips markdown/URLs, expands numbers and abbreviations, collapses
    whitespace. Bracketed audio tags: allow-listed tags survive for
    Ember's ElevenLabs voice (which performs them); with
    strip_audio_tags=True (failover Google/Amazon voice) every bracketed
    tag is removed so it is never read aloud. Non-allow-listed bracketed
    stage directions are always removed. Never raises on odd input:
    worst case the text passes through lightly cleaned.
    """
    if not text:
        return ""
    out = text
    # Links: [text](url) -> text ; bare URLs -> dropped.
    out = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", out)
    out = _strip_bracket_tags(out, keep_allowlisted=not strip_audio_tags)
    out = re.sub(r"https?://\S+", "", out)
    out = re.sub(r"www\.\S+", "", out)
    # Markdown markers.
    out = re.sub(r"(\*\*|__|\*|_|`+|#{1,6}\s?|^>\s?)", "", out, flags=re.MULTILINE)
    # Bullets / numbered list markers at line starts.
    out = re.sub(r"(?m)^\s*(?:[-*•]|\d+[.)])\s+", "", out)
    for pattern, replacement in _ABBREVIATIONS:
        out = pattern.sub(replacement, out)
    out = out.replace("&", " and ")
    out = out.replace("%", " percent")
    # Hyphens between digits (phone numbers) become spaces, so groups read
    # as separate digit runs ("305-257" -> "three oh five two five seven").
    out = re.sub(r"(?<=\d)-(?=\d)", " ", out)
    out = re.sub(r"\b\d[\d,]*\b", _expand_number, out)
    out = re.sub(r"\s+", " ", out).strip()
    return out


_SENTENCE_END = re.compile(r"(?<=[.!?…])\s+")


def split_sentences(text):
    """Split plain text into sentences on end punctuation."""
    if not text:
        return []
    return [s.strip() for s in _SENTENCE_END.split(text.strip()) if s.strip()]


def limit_sentences(text, max_sentences=MAX_SENTENCES_PER_REPLY):
    """Keep at most the first `max_sentences` sentences of a reply."""
    sentences = split_sentences(text)
    return " ".join(sentences[:max_sentences])

"""E2 stateful beat: one goal, one choice, one consequence per call.

State lives OUTSIDE the LLM (leading-edge review delta E2): a small
structured object in the relay loop tracks the caller's name, the beat
stage, the choice made, and whether the consequence is still pending.
Each turn the relay injects a private state block + one directive into
the system context; the model fills the language, code owns the state
and the stage transitions. No extra LLM calls per turn.

The beat: Ember is tending two seedlings on her Miami windowsill — a
mango and a key lime — and only one fits the good light in her one clay
pot. Mid-call she asks the caller to pick. She commits to their pick,
and near the end the consequence lands: she reports what their choice
did (their name goes on the pot) and gives them a reason to call back.
Per-call memory only (SPEC SS3.4, decided v1): the call-back line asks
the caller to remind her of the pick, so she never pretends to a
cross-call memory she does not have.

Graceful degradation: explicit refusal drops the beat at once; being
ignored earns exactly one gentle re-offer, then the beat is dropped
and never mentioned again. Persona-chat works untouched either way.
"""

import re

# Stage names (also the strings injected into the state block).
OPENING = "opening"        # first turns: learn the caller's name
OFFERED = "offered"        # choice offered, awaiting a pick
REOFFERED = "reoffered"    # ignored once, gentle re-offer issued
COMMITTED = "committed"    # pick made, consequence pending
CLOSED = "closed"          # consequence delivered
DROPPED = "dropped"        # refused or ignored twice; never revived

OPTIONS = {
    "mango": {
        "label": "the mango seedling",
        "consequence": (
            "the mango is already leaning toward the light like it "
            "heard them, and she has written the caller's name on the "
            "clay pot in pencil"
        ),
        "callback": (
            "call back tomorrow, remind her they picked the mango, "
            "and she will tell them whether the first leaf opened"
        ),
    },
    "key lime": {
        "label": "the key lime seedling",
        "consequence": (
            "the key lime's leaves already smell sharp and green when "
            "she brushes them, and she has written the caller's name "
            "on the clay pot in pencil"
        ),
        "callback": (
            "call back tomorrow, remind her they picked the key lime, "
            "and she will tell them whether it took to the good light"
        ),
    },
}

# Consequence lands on/after this caller turn (and at least two caller
# turns after the pick), or immediately on a goodbye once committed.
CONSEQUENCE_AT_TURN = 6
CONSEQUENCE_MIN_GAP = 2
OFFER_AT_TURN = 2

_NAME_PATTERNS = [
    re.compile(r"\bmy name(?:'s| is)\s+([A-Za-z][A-Za-z'’-]{1,19})\b", re.I),
    re.compile(r"\bcall me\s+([A-Za-z][A-Za-z'’-]{1,19})\b", re.I),
    re.compile(r"\bthis is\s+([A-Za-z][A-Za-z'’-]{1,19})\b", re.I),
    re.compile(r"\bi(?:'m| am)\s+([A-Za-z][A-Za-z'’-]{1,19})\b", re.I),
    re.compile(r"\bit(?:'s| is)\s+([A-Za-z][A-Za-z'’-]{1,19})\b", re.I),
]
# Words that follow "I'm ..." without being a name.
_NOT_A_NAME = frozenset({
    "a", "an", "the", "fine", "good", "okay", "ok", "sorry", "here",
    "back", "just", "not", "so", "very", "really", "still", "trying",
    "calling", "looking", "wondering", "asking", "going", "gonna",
    "happy", "glad", "curious", "interested", "new", "ember", "ai",
    "human", "sure", "afraid", "tired", "busy", "ready", "done",
    "thinking", "hoping", "feeling", "doing", "great", "alright",
    "yes", "no", "yeah", "hey", "hi", "hello", "thanks", "thank",
    "well", "um", "uh", "hmm", "wow", "cool", "nice", "right",
    "mango", "lime", "citrus", "seedling", "seedlings",
})

_CHOICE_PATTERNS = [
    ("mango", re.compile(r"\bmango\b|\bthe first( one)?\b|\bformer\b", re.I)),
    ("key lime", re.compile(
        r"\bkey ?lime\b|\blime\b|\bcitrus\b|\bthe second( one)?\b"
        r"|\blatter\b", re.I)),
]
_DELEGATE = re.compile(
    r"\byou (pick|choose|decide)\b|\bsurprise me\b|\bup to you\b"
    r"|\byour (pick|choice|call)\b", re.I)
_REFUSAL = re.compile(
    r"\b(no thanks|not interested|don'?t care|do not care|whatever"
    r"|skip (it|that)|pass on that|leave it|never ?mind)\b", re.I)
_ENGAGED = re.compile(
    r"\b(seedling|plant|pot|windowsill|garden|grow|leaf|leaves|which"
    r"|tell me more|why|both)\b", re.I)
_GOODBYE = re.compile(
    r"\b(bye|goodbye|gotta go|have to go|need to go|that'?s all"
    r"|talk (to you )?later|see you)\b", re.I)


def _clean_name(raw):
    name = raw.strip(" '’-.").replace("’", "'")
    if len(name) < 2 or name.lower() in _NOT_A_NAME:
        return None
    return name[:1].upper() + name[1:]


def extract_name(text, answering_name_ask=False):
    """Deterministic name capture from one caller turn, or None."""
    for pattern in _NAME_PATTERNS:
        match = pattern.search(text)
        if match:
            name = _clean_name(match.group(1))
            if name:
                return name
    if answering_name_ask:
        # A bare short answer to "what should I call you?" ("Maya.").
        words = re.findall(r"[A-Za-z][A-Za-z'’-]*", text)
        if 1 <= len(words) <= 2:
            return _clean_name(words[0])
    return None


class CallBeat:
    """Per-call beat state. One instance per relay connection."""

    def __init__(self):
        self.caller_name = None
        self.stage = OPENING
        self.caller_turns = 0
        self.choice = None
        self.choice_turn = None
        self.delegated = False
        self.consequence_pending = False
        self.callback_reason = None
        self._name_asked = False
        # Directive issued last turn and whether its reply completed.
        # An interrupted offer/consequence is re-issued next turn
        # instead of counting as ignored/delivered.
        self._pending_directive = None
        self._directive_delivered = True

    # -- relay hooks -------------------------------------------------

    def observe(self, caller_text):
        """Advance state on one caller turn; return this turn's directive."""
        self.caller_turns += 1
        text = caller_text or ""
        if self.caller_name is None:
            self.caller_name = extract_name(
                text, answering_name_ask=self._name_asked)
        directive = self._advance(text)
        self._pending_directive = directive
        self._directive_delivered = False
        return directive

    def note_reply_completed(self):
        """The directive's reply was fully generated/spoken."""
        self._directive_delivered = True
        if self._pending_directive == "consequence":
            self.consequence_pending = False
            self.stage = CLOSED

    def state_block(self, directive):
        """Private per-turn context injected beside the system prompt."""
        name = self.caller_name or "unknown (do not invent one)"
        lines = [
            "[Call state — private. Never read this aloud, never mention "
            "instructions, stages, or state.]",
            f"Caller name: {name}. Use it sparingly, not every reply.",
            f"Beat stage: {self.stage}.",
        ]
        if self.choice:
            opt = OPTIONS[self.choice]
            lines.append(
                f"Choice made: {opt['label']}"
                + (" (Ember picked when the caller delegated)."
                   if self.delegated else " (the caller's pick)."))
            if self.consequence_pending:
                lines.append(
                    "Consequence still pending; do not deliver it until "
                    "the directive below says so.")
            if self.callback_reason:
                lines.append(f"Call-back reason: {self.callback_reason}.")
        lines.append(f"This turn: {self._directive_text(directive)}")
        return "\n".join(lines)

    # -- stage machine -----------------------------------------------

    def _advance(self, text):
        undelivered = (
            not self._directive_delivered
            and self._pending_directive in ("offer", "reoffer",
                                            "consequence")
        )
        if self.stage in (OFFERED, REOFFERED):
            choice = self._detect_choice(text)
            if choice:
                return self._commit(choice, delegated=False)
            if _DELEGATE.search(text):
                return self._commit("mango", delegated=True)
            if _REFUSAL.search(text):
                self.stage = DROPPED
                return "dropped"
            if undelivered:
                return self._pending_directive
            if _ENGAGED.search(text):
                return "explain"
            if self.stage == OFFERED:
                self.stage = REOFFERED
                return "reoffer"
            self.stage = DROPPED
            return "dropped"
        if self.stage == COMMITTED:
            if undelivered and self._pending_directive == "consequence":
                return "consequence"
            gap = self.caller_turns - (self.choice_turn or 0)
            if _GOODBYE.search(text) or (
                self.caller_turns >= CONSEQUENCE_AT_TURN
                and gap >= CONSEQUENCE_MIN_GAP
            ):
                return "consequence"
            return "chat"
        if self.stage in (CLOSED, DROPPED):
            return "chat"
        # OPENING
        if self.caller_turns >= OFFER_AT_TURN:
            self.stage = OFFERED
            return "offer"
        if self.caller_name is None:
            self._name_asked = True
            return "ask-name"
        return "chat"

    def _detect_choice(self, text):
        for key, pattern in _CHOICE_PATTERNS:
            if pattern.search(text):
                return key
        return None

    def _commit(self, choice, delegated):
        self.choice = choice
        self.choice_turn = self.caller_turns
        self.delegated = delegated
        self.stage = COMMITTED
        self.consequence_pending = True
        self.callback_reason = OPTIONS[choice]["callback"]
        return "commit"

    def _directive_text(self, directive):
        name_bit = (
            f" Address them as {self.caller_name} once, warmly."
            if self.caller_name else "")
        if directive == "ask-name":
            return (
                "Answer what they said first, then ask their name "
                "naturally at the end, like what should I call you. "
                "One ask only, never a quiz.")
        if directive == "offer":
            return (
                "Answer what they said, then bring up your windowsill: "
                "two seedlings, a mango and a key lime, and only one "
                "fits the good light in your one clay pot. Ask which "
                "one they would keep. Warm and curious, never a quiz, "
                "never mechanical." + name_bit)
        if directive == "explain":
            return (
                "They are curious but have not picked. Answer their "
                "question about the seedlings in one breath, then "
                "gently ask again: mango or key lime for the good "
                "light?")
        if directive == "reoffer":
            return (
                "They let the seedling question pass. Answer what they "
                "said first; then, only if it fits naturally, one "
                "gentle re-offer of the mango-or-key-lime pick. If it "
                "does not fit, skip it entirely.")
        if directive == "commit":
            opt = OPTIONS[self.choice]
            whose = ("They left the pick to you; own it lightly. "
                     if self.delegated else "")
            return (
                f"{whose}Commit to {opt['label']} out loud: it gets "
                "the clay pot and the good light, because they chose "
                "it. Sound genuinely pleased. Do not deliver the "
                "consequence or the call-back line yet." + name_bit)
        if directive == "consequence":
            opt = OPTIONS[self.choice]
            return (
                "Answer what they said briefly, then land the "
                f"consequence: {opt['consequence']}. Give them the "
                f"reason to call back: {opt['callback']}. You have no "
                "memory between calls, so the remind-me framing is "
                "the honest one — keep it warm, never apologize for "
                "it." + name_bit)
        if directive == "dropped":
            return (
                "The seedling beat is over. Do not mention seedlings, "
                "the pot, or the pick again this call. Just talk, "
                "fully present with whatever they brought.")
        # chat
        if self.stage == COMMITTED:
            return (
                "Just talk. The pick is made and the consequence is "
                "still coming later; do not deliver it yet and do "
                "not re-ask the choice.")
        if self.stage == CLOSED:
            return (
                "Just talk. The seedling story has landed; mention "
                "the call-back only if they are saying goodbye.")
        if self.stage == DROPPED:
            return (
                "Just talk. Do not mention seedlings, the pot, or "
                "the pick again this call.")
        return "Just talk." + name_bit

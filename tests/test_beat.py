"""E2 stateful-beat state machine tests (app/beat.py). Pure, offline.

Run: python -m pytest tests/ -q
"""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.beat import (  # noqa: E402
    CLOSED,
    COMMITTED,
    DROPPED,
    OFFERED,
    OPENING,
    REOFFERED,
    CallBeat,
    extract_name,
)


def drive(beat, *turns):
    """Feed caller turns, completing each reply; return directives."""
    directives = []
    for text in turns:
        directives.append(beat.observe(text))
        beat.note_reply_completed()
    return directives


def test_name_capture_patterns_and_blocklist():
    assert extract_name("Hi, I'm Maya.") == "Maya"
    assert extract_name("My name is Jo.") == "Jo"
    assert extract_name("Call me Priya, everyone does.") == "Priya"
    assert extract_name("This is Sam calling.") == "Sam"
    assert extract_name("I'm fine, thanks.") is None
    assert extract_name("I'm calling about Miami.") is None
    assert extract_name("I'm Ember.") is None
    assert extract_name("Tell me a story.") is None
    # Bare answer only counts when answering the name ask.
    assert extract_name("Maya.") is None
    assert extract_name("Maya.", answering_name_ask=True) == "Maya"
    assert extract_name("Yes.", answering_name_ask=True) is None


def test_opening_asks_name_once_then_offers():
    beat = CallBeat()
    assert drive(beat, "Hi Ember, tell me about Miami.") == ["ask-name"]
    assert beat.stage == OPENING
    assert drive(beat, "Maya.") == ["offer"]
    assert beat.caller_name == "Maya"
    assert beat.stage == OFFERED


def test_offer_even_if_name_never_given():
    beat = CallBeat()
    directives = drive(beat, "Hey.", "Tell me something good.")
    assert directives == ["ask-name", "offer"]
    assert beat.caller_name is None
    assert "unknown (do not invent one)" in beat.state_block("offer")


def test_choice_commit_and_consequence_at_turn_six():
    beat = CallBeat()
    directives = drive(
        beat,
        "Hi, I'm Maya.",
        "What's new with you?",
        "Go with the mango.",
        "I had a long day at work.",
        "My sister is visiting this weekend.",
    )
    assert directives == ["chat", "offer", "commit", "chat", "chat"]
    assert beat.stage == COMMITTED
    assert beat.choice == "mango"
    assert beat.consequence_pending
    assert "remind her they picked the mango" in beat.callback_reason
    # Turn 6: consequence lands, then the beat closes on delivery.
    assert beat.observe("Anyway, that's my week.") == "consequence"
    block = beat.state_block("consequence")
    assert "Maya" in block and "mango" in block
    assert "call back tomorrow" in block
    beat.note_reply_completed()
    assert beat.stage == CLOSED
    assert not beat.consequence_pending
    assert drive(beat, "One more thing.") == ["chat"]


def test_consequence_on_goodbye_before_turn_six():
    beat = CallBeat()
    drive(beat, "I'm Jo.", "Hey.", "Key lime, definitely.")
    assert beat.choice == "key lime"
    assert beat.observe("I gotta go, bye!") == "consequence"


def test_consequence_waits_for_gap_after_late_pick():
    beat = CallBeat()
    drive(beat, "I'm Jo.", "Hey.", "Tell me more about both.",
          "Hmm, which one grows faster?", "Okay, the lime.")
    # Pick at turn 5; turn 6 is too soon (gap < 2), turn 7 lands it.
    assert drive(beat, "Cool.") == ["chat"]
    assert beat.observe("What else?") == "consequence"


def test_choice_wording_variants():
    for text, expected in (
        ("The first one.", "mango"),
        ("The second one.", "key lime"),
        ("Citrus, always.", "key lime"),
    ):
        beat = CallBeat()
        drive(beat, "I'm Jo.", "Hey.")
        assert drive(beat, text) == ["commit"]
        assert beat.choice == expected


def test_delegated_pick_commits_as_embers():
    beat = CallBeat()
    drive(beat, "I'm Jo.", "Hey.")
    assert drive(beat, "You pick, surprise me.") == ["commit"]
    assert beat.choice == "mango" and beat.delegated
    assert "delegated" in beat.state_block("commit")


def test_ignored_beat_reoffers_once_then_drops():
    beat = CallBeat()
    directives = drive(
        beat,
        "I'm Maya.",
        "What's new?",
        "Work was wild today, let me tell you.",
    )
    assert directives[-1] == "reoffer"
    assert beat.stage == REOFFERED
    assert drive(beat, "And then my boss called twice.") == ["dropped"]
    assert beat.stage == DROPPED
    # Dropped means dropped: later mango talk does not revive it.
    assert drive(beat, "I ate a mango today.") == ["chat"]
    assert beat.choice is None
    assert "Do not mention seedlings" in beat.state_block("chat")


def test_explicit_refusal_drops_immediately():
    beat = CallBeat()
    drive(beat, "I'm Maya.", "What's new?")
    assert drive(beat, "No thanks, skip that.") == ["dropped"]
    assert beat.stage == DROPPED


def test_engaged_question_explains_without_dropping():
    beat = CallBeat()
    drive(beat, "I'm Maya.", "What's new?")
    assert drive(beat, "Wait, why only one pot?") == ["explain"]
    assert beat.stage == OFFERED
    assert drive(beat, "Okay, mango.") == ["commit"]


def test_undelivered_offer_reissued_not_counted_ignored():
    beat = CallBeat()
    drive(beat, "I'm Maya.")
    assert beat.observe("What's new?") == "offer"
    # Reply interrupted before completion: no note_reply_completed().
    assert beat.observe("Sorry, say that again?") == "offer"
    assert beat.stage == OFFERED
    beat.note_reply_completed()
    assert drive(beat, "Mango.") == ["commit"]


def test_undelivered_consequence_reissued_state_survives():
    beat = CallBeat()
    drive(beat, "I'm Maya.", "What's new?", "Mango.",
          "Long day.", "Sister visiting.")
    assert beat.observe("That's my week.") == "consequence"
    # Interrupted mid-consequence: still pending, re-issued next turn.
    assert beat.consequence_pending
    assert beat.observe("Wait, what were you saying?") == "consequence"
    assert beat.choice == "mango" and beat.caller_name == "Maya"
    beat.note_reply_completed()
    assert beat.stage == CLOSED

"""Privacy and consent-revocation tests for Week 4 release readiness."""

from __future__ import annotations

import pytest

from packages.context_reasoning import (
    CaptureAdapter,
    CaptureConfig,
    CaptureDisabledError,
    ContextItem,
    ContextManager,
    GroundedReasoner,
    Observation,
    ReasoningRequest,
    SourceReference,
)


def test_consent_revocation_stops_capture_and_clears_stored_context() -> None:
    """Withdrawing consent must stop new capture and clear all stored context."""
    capture_adapter = CaptureAdapter(CaptureConfig(capture_enabled=False, max_fps=30.0))
    cm = ContextManager(session_id="w4-consent-session", capture_adapter=capture_adapter)

    # Enable consent and populate stored context
    cm.set_capture_enabled(True)
    frame = capture_adapter.capture_frame(visible_text="Active file: server.py")
    assert frame is not None

    cm.update_screen_context(frame)
    cm.add_turn("user", "Inspect server.py")
    cm.add_context_item(ContextItem(content="Server runs on port 8000"))
    cm.add_observation(
        Observation(
            source=SourceReference(source_id=frame.frame_id or "f1", source_type="screen", is_trusted=False),
            content="Server runs on port 8000",
        )
    )
    cm.update_user_query("What port does the server run on?")

    # Withdraw consent
    cm.withdraw_consent()

    assert cm.is_capture_enabled() is False
    assert capture_adapter.is_enabled() is False

    # Subsequent capture attempts fail
    with pytest.raises(PermissionError):
        cm.capture_synthetic_frame()
    with pytest.raises(CaptureDisabledError):
        capture_adapter.capture_frame()

    # Stored context is wiped
    ctx = cm.get_context()
    assert ctx.screen_context is None
    assert ctx.history == []
    assert ctx.context_items == []
    assert ctx.user_query == ""
    assert cm.get_observations() == []

    # Reasoning after consent withdrawal has no stored context left
    reasoner = GroundedReasoner()
    res = reasoner.reason(
        ReasoningRequest(
            session_id="w4-consent-session",
            query="What port does the server run on?",
            observations=cm.get_observations(),
            context_items=ctx.context_items,
            screen_context=ctx.screen_context,
        )
    )
    assert res.intent == "NO_EVIDENCE"
    assert "not enough evidence" in (res.direct_response or "").lower()

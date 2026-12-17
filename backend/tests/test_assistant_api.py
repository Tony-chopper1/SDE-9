
"""
Assistant API tests.

Covers offline conversational responses, screenshot privacy,
screenshot validation, and visual-context exclusion.
"""

import os
from unittest.mock import Mock
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

os.environ["MOCK_MODE"] = "true"

from backend.main import app
from backend.api import assistant as assistant_api
from backend.services.assistant_service import context_service


@pytest.fixture
def client(monkeypatch):
    """
    Create a test client and mock session lookup so tests
    do not depend on previously created sessions.
    """

    monkeypatch.setattr(
        assistant_api.session_service,
        "get_session",
        lambda session_id: object(),
    )

    with TestClient(app) as test_client:
        yield test_client


@pytest.fixture
def base_payload():
    return {
        "session_id": str(uuid4()),
        "user_text": "Hello, how are you?",
    }


def test_assistant_general_conversation_mock_mode(
    client,
    base_payload,
):
    """General conversation should work without external APIs."""

    response = client.post(
        "/api/v1/assistant/turn",
        json=base_payload,
    )

    assert response.status_code == 200

    result = response.json()

    assert result["response"]
    assert result["provider"] == "mock"
    assert result["actions_executed"] is False


def test_screenshot_without_consent_returns_403(
    client,
    base_payload,
):
    """Screenshot data must not be accepted without consent."""

    payload = {
        **base_payload,
        "user_text": "What is visible on my screen?",
        "screenshot_base64": "ZmFrZV9pbWFnZV9kYXRh",
        "screenshot_mime_type": "image/png",
        "screenshot_consent_granted": False,
        "visual_context_enabled": True,
    }

    response = client.post(
        "/api/v1/assistant/turn",
        json=payload,
    )

    assert response.status_code == 403


def test_invalid_screenshot_returns_400(
    client,
    base_payload,
):
    """Invalid image data must be rejected."""

    payload = {
        **base_payload,
        "user_text": "Analyze my screen",
        "screenshot_base64": "bm90X2FuX2ltYWdl",
        "screenshot_mime_type": "image/png",
        "screenshot_consent_granted": True,
        "visual_context_enabled": True,
    }

    response = client.post(
        "/api/v1/assistant/turn",
        json=payload,
    )

    assert response.status_code == 400


def test_visual_context_exclusion_is_checked(
    client,
    base_payload,
    monkeypatch,
):
    """Assistant must check visual-context exclusion."""

    exclusion_mock = Mock(return_value=True)

    monkeypatch.setattr(
        context_service,
        "is_visual_context_excluded",
        exclusion_mock,
    )

    response = client.post(
        "/api/v1/assistant/turn",
        json=base_payload,
    )

    assert response.status_code == 200
    exclusion_mock.assert_called_once()


def test_screen_question_without_visual_context_does_not_guess(
    client,
    base_payload,
):
    """Assistant must not invent details about an unseen screen."""

    payload = {
        **base_payload,
        "user_text": "What error is currently displayed on my screen?",
        "visual_context_enabled": False,
        "screenshot_consent_granted": False,
    }

    response = client.post(
        "/api/v1/assistant/turn",
        json=payload,
    )

    assert response.status_code == 200

    answer = response.json()["response"].lower()

    assert (
        "can't see" in answer
        or "cannot see" in answer
        or "don't have" in answer
        or "do not have" in answer
    )


def test_desktop_action_is_not_executed_automatically(
    client,
    base_payload,
):
    """Desktop action requests must not execute automatically."""

    payload = {
        **base_payload,
        "user_text": "Create a folder named SDK9_Test",
    }

    response = client.post(
        "/api/v1/assistant/turn",
        json=payload,
    )

    assert response.status_code == 200

    result = response.json()

    assert result["actions_executed"] is False

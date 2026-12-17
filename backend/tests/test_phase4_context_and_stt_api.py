"""Phase 4 Backend Context & Speech-to-Text API Tests."""

from __future__ import annotations

import base64
from unittest.mock import MagicMock, patch
from uuid import uuid4

from fastapi.testclient import TestClient

from backend.main import app
from backend.services.context_service import MAX_SCREENSHOT_BYTES, context_service


client = TestClient(app)


def _create_session() -> str:
    res = client.post("/api/v1/sessions", json={"user_id": "phase4-tester"})
    assert res.status_code == 201
    return res.json()["session_id"]


def test_context_rejects_unknown_or_invalid_session():
    res_invalid = client.post(
        "/api/v1/context",
        json={"session_id": "not-a-uuid", "user_question": "What error is this?"},
    )
    assert res_invalid.status_code == 422

    res_missing = client.post(
        "/api/v1/context",
        json={"session_id": str(uuid4()), "user_question": "What error is this?"},
    )
    assert res_missing.status_code == 404


def test_context_requires_explicit_consent_before_screenshot_processing():
    sid = _create_session()
    jpeg_b64 = base64.b64encode(b"\xff\xd8\xff\xe0" + b"\x00" * 32).decode("ascii")

    res = client.post(
        "/api/v1/context",
        json={
            "session_id": sid,
            "user_question": "Explain this error",
            "screenshot_base64": jpeg_b64,
            "screenshot_mime_type": "image/jpeg",
            "screenshot_consent_granted": False,
        },
    )
    assert res.status_code == 403


def test_context_validates_screenshot_format_and_size():
    sid = _create_session()

    res_bad_sig = client.post(
        "/api/v1/context",
        json={
            "session_id": sid,
            "user_question": "Inspect screen",
            "screenshot_base64": base64.b64encode(b"NOT_A_JPEG").decode("ascii"),
            "screenshot_mime_type": "image/jpeg",
            "screenshot_consent_granted": True,
        },
    )
    assert res_bad_sig.status_code == 400

    oversized_jpeg = base64.b64encode(b"\xff\xd8\xff\xe0" + b"\x01" * MAX_SCREENSHOT_BYTES).decode("ascii")
    res_oversized = client.post(
        "/api/v1/context",
        json={
            "session_id": sid,
            "user_question": "Inspect screen",
            "screenshot_base64": oversized_jpeg,
            "screenshot_mime_type": "image/jpeg",
            "screenshot_consent_granted": True,
        },
    )
    assert res_oversized.status_code == 400


def test_context_analyzes_active_window_and_revokes_cleanly(monkeypatch):
    monkeypatch.setenv("MOCK_MODE", "true")
    monkeypatch.setenv("VISION_PROVIDER", "mock")
    sid = _create_session()
    jpeg_b64 = base64.b64encode(b"\xff\xd8\xff\xe0" + b"\x00" * 64).decode("ascii")

    res = client.post(
        "/api/v1/context",
        json={
            "session_id": sid,
            "user_question": "Hey AI, why am I getting this error?",
            "screenshot_base64": jpeg_b64,
            "screenshot_mime_type": "image/jpeg",
            "screenshot_consent_granted": True,
            "active_application": {
                "app_name": "Visual Studio Code",
                "window_title": "main.py - SDK-9-new",
                "app_type": "ide",
                "visible_snippet": "TypeError: unsupported operand type(s) for +: 'int' and 'str'",
            },
        },
    )
    assert res.status_code == 200
    body = res.json()
    assert body["success"] is True
    data = body["data"]
    assert data["application_identification"]["app_name"] == "Visual Studio Code"
    assert data["detected_issue"] == "Python TypeError"
    assert "TypeError" in data["explanation"]
    assert data["requires_approval"] is False
    assert data["actions_executed"] is False

    # Revoke consent immediately purges memory state
    revoke_res = client.post(f"/api/v1/context/{sid}/revoke")
    assert revoke_res.status_code == 200
    assert revoke_res.json()["data"]["status"] == "consent_revoked"
    assert revoke_res.json()["data"]["retained_screenshots"] == 0
    assert sid not in context_service._sessions


def test_stt_transcribe_validates_and_supports_live_whisper_or_mock_fallback(monkeypatch):
    sid = _create_session()
    audio_b64 = base64.b64encode(b"RIFF\x00\x00\x00\x00WAVEfmt " + b"\x01" * 64).decode("ascii")

    # Reject unknown MIME type
    bad_mime = client.post(
        "/api/v1/stt/transcribe",
        json={"session_id": sid, "audio_base64": audio_b64, "mime_type": "application/exe"},
    )
    assert bad_mime.status_code == 422

    # Reject unknown session ID
    missing_sess = client.post(
        "/api/v1/stt/transcribe",
        json={"session_id": str(uuid4()), "audio_base64": audio_b64, "mime_type": "audio/webm"},
    )
    assert missing_sess.status_code == 404

    # Offline mock fallback succeeds cleanly
    monkeypatch.setenv("MOCK_MODE", "true")
    monkeypatch.setenv("STT_PROVIDER", "mock")
    mock_res = client.post(
        "/api/v1/stt/transcribe",
        json={"session_id": sid, "audio_base64": audio_b64, "mime_type": "audio/webm", "phrase_index": 0},
    )
    assert mock_res.status_code == 200
    assert mock_res.json()["data"]["mock_mode"] is True
    assert len(mock_res.json()["data"]["text"]) > 0

    # Local in-process OpenWhisper path with mocked LocalOpenWhisperTranscriber.transcribe
    monkeypatch.setenv("MOCK_MODE", "false")
    monkeypatch.setenv("STT_PROVIDER", "local_whisper")
    monkeypatch.setenv("WHISPER_LOCAL_MODEL", "base")

    from packages.speech_to_text.models import TranscriptSegment

    fake_seg = TranscriptSegment(
        id="lw-base-0-0",
        text="Check my local faster whisper transcript.",
        confidence=0.92,
        start_time=0.0,
        end_time=1.4,
        is_final=True,
        language="en",
    )
    with patch(
        "packages.speech_to_text.local_whisper.LocalOpenWhisperTranscriber.transcribe",
        return_value=[fake_seg],
    ):
        local_res = client.post(
            "/api/v1/stt/transcribe",
            json={"session_id": sid, "audio_base64": audio_b64, "mime_type": "audio/webm"},
        )
    assert local_res.status_code == 200
    assert local_res.json()["data"]["provider"] == "local_whisper"
    assert local_res.json()["data"]["model_name"] == "faster-whisper-base"
    assert local_res.json()["data"]["mock_mode"] is False
    assert "faster whisper" in local_res.json()["data"]["text"]

    # Live Whisper path with mocked httpx response
    monkeypatch.setenv("MOCK_MODE", "false")
    monkeypatch.setenv("STT_PROVIDER", "openai")
    monkeypatch.setenv("OPENAI_API_KEY", "sk-test-whisper")

    fake_whisper_resp = MagicMock()
    fake_whisper_resp.raise_for_status = MagicMock()
    fake_whisper_resp.json.return_value = {"text": "Explain why this TypeError happened on line twelve."}

    fake_http = MagicMock()
    fake_http.__enter__ = MagicMock(return_value=fake_http)
    fake_http.__exit__ = MagicMock(return_value=False)
    fake_http.post.return_value = fake_whisper_resp

    with patch("backend.services.stt_service.httpx.Client", return_value=fake_http):
        live_res = client.post(
            "/api/v1/stt/transcribe",
            json={"session_id": sid, "audio_base64": audio_b64, "mime_type": "audio/webm"},
        )
    assert live_res.status_code == 200
    assert live_res.json()["data"]["provider"] == "openai_whisper"
    assert "TypeError" in live_res.json()["data"]["text"]

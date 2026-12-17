"""Shared backend pytest isolation so local live `.env` settings never pollute mock-mode tests."""

from __future__ import annotations

import pytest


@pytest.fixture(autouse=True)
def _isolate_backend_env(monkeypatch):
    monkeypatch.setenv("MOCK_MODE", "true")
    monkeypatch.setenv("STT_PROVIDER", "mock")
    monkeypatch.setenv("VISION_PROVIDER", "mock")
    monkeypatch.setenv("TTS_VOICE", "af_sky")
    monkeypatch.setenv("CLOUD_PROVIDER", "auto")
    monkeypatch.delenv("CLOUD_MODEL", raising=False)
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.delenv("GEMINI_VISION_MODEL", raising=False)
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)

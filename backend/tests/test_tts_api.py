"""Tests for Neural TTS API and Kokoro-82M synthesis service."""

from __future__ import annotations

from unittest.mock import MagicMock

import numpy as np
from fastapi.testclient import TestClient

from backend.main import app
from backend.services.tts_service import NeuralTTSService, TTSConfig

client = TestClient(app)


def test_tts_synthesize_returns_valid_mock_wav():
    res = client.post(
        "/api/v1/tts/synthesize",
        json={"text": "Hello, opening YouTube in Brave now."},
    )
    assert res.status_code == 200
    assert res.headers["content-type"].startswith("audio/wav")
    assert res.headers["x-tts-provider"] == "mock"
    assert res.headers["x-tts-voice"] == "af_sky"
    assert res.content[:4] == b"RIFF"


def test_tts_synthesize_rejects_empty_text():
    res = client.post("/api/v1/tts/synthesize", json={"text": ""})
    assert res.status_code == 422


def test_neural_tts_service_uses_kokoro_engine_when_loaded(tmp_path):
    svc = NeuralTTSService()
    fake_kokoro = MagicMock()
    fake_kokoro.create.return_value = (
        np.linspace(-0.2, 0.2, 1200, dtype=np.float32),
        24000,
    )
    svc._get_kokoro = MagicMock(return_value=fake_kokoro)  # type: ignore[method-assign]

    cfg = TTSConfig(
        provider="kokoro",
        voice="af_heart",
        speed=0.96,
        cache_dir=tmp_path,
        mock_mode=False,
    )
    wav_bytes, provider_used, voice_used = svc.synthesize_wav(
        "Here is where the Subscribe button is.",
        config=cfg,
    )
    assert provider_used == "kokoro_onnx"
    assert voice_used == "af_heart"
    assert wav_bytes[:4] == b"RIFF"
    fake_kokoro.create.assert_called_once()


def test_neural_tts_infers_uk_lang_for_british_voice(tmp_path):
    svc = NeuralTTSService()
    fake_kokoro = MagicMock()
    fake_kokoro.create.return_value = (np.zeros(800, dtype=np.float32), 24000)
    svc._get_kokoro = MagicMock(return_value=fake_kokoro)  # type: ignore[method-assign]

    cfg = TTSConfig(provider="kokoro", voice="bf_emma", speed=1.0, cache_dir=tmp_path, mock_mode=False)
    svc.synthesize_wav("Hello there.", config=cfg)
    assert fake_kokoro.create.call_args.kwargs["lang"] == "en-gb"

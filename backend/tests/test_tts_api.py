"""Tests for SDK-9 neural and offline TTS."""

import io
import sys
import wave

import pytest
from fastapi.testclient import TestClient

from backend.main import app
from backend.services.tts_service import (
    NeuralTTSService,
    TTSConfig,
    _clean_text_for_speech,
    _resolve_voice_arg,
)


@pytest.fixture
def client():
    with TestClient(app) as test_client:
        yield test_client


def test_mock_tts_returns_valid_wav():
    service = NeuralTTSService(TTSConfig(provider="mock", mock_mode=True))
    audio = service.synthesize_wav("Hello from SDK-9")

    assert audio[:4] == b"RIFF"
    assert audio[8:12] == b"WAVE"

    with wave.open(io.BytesIO(audio), "rb") as wav:
        assert wav.getnchannels() == 1
        assert wav.getsampwidth() == 2
        assert wav.getframerate() == 24000
        assert wav.getnframes() > 0


def test_mock_provider_does_not_require_kokoro_or_numpy():
    service = NeuralTTSService(TTSConfig(provider="mock", mock_mode=True))

    assert service.provider == "mock"
    assert service.warmup() is True
    assert service.synthesize_wav("Offline test").startswith(b"RIFF")


def test_tts_api_returns_audio_wav(client):
    response = client.post(
        "/api/v1/tts/synthesize",
        json={"text": "Hello, this is SDK-9."},
    )

    assert response.status_code == 200
    assert response.headers["content-type"].startswith("audio/wav")
    assert response.headers["X-TTS-Provider"] == "mock"
    assert "X-TTS-Voice" in response.headers
    assert response.content[:4] == b"RIFF"
    assert response.content[8:12] == b"WAVE"


def test_tts_api_accepts_voice_and_speed(client):
    response = client.post(
        "/api/v1/tts/synthesize",
        json={
            "text": "Testing voice settings.",
            "voice": "af_sky",
            "speed": 1.2,
        },
    )

    assert response.status_code == 200
    assert response.headers["X-TTS-Provider"] == "mock"
    assert response.headers["X-TTS-Voice"] == "af_sky"


def test_tts_api_rejects_empty_text(client):
    response = client.post(
        "/api/v1/tts/synthesize",
        json={"text": ""},
    )

    assert response.status_code == 422


@pytest.mark.parametrize("speed", [0.1, 2.5, -1])
def test_tts_api_rejects_invalid_speed(client, speed):
    response = client.post(
        "/api/v1/tts/synthesize",
        json={"text": "Testing invalid speed.", "speed": speed},
    )

    assert response.status_code == 422


def test_speech_sanitization_removes_secrets_and_markdown():
    text = (
        "# SDK-9 Assistant\n"
        "**Hello there!**\n"
        "api_key=MY_PRIVATE_KEY "
        "Bearer abc.def.ghi "
        "https://example.com/private"
    )

    cleaned = _clean_text_for_speech(text)

    assert "Hello there!" in cleaned
    assert "MY_PRIVATE_KEY" not in cleaned
    assert "abc.def.ghi" not in cleaned
    assert "https://example.com/private" not in cleaned
    assert "**" not in cleaned
    assert "api_key=MY_PRIVATE_KEY" not in cleaned


def test_speech_sanitization_removes_code_blocks():
    text = "Here is the explanation. ```python\nprint('secret')\n``` Done."
    cleaned = _clean_text_for_speech(text)

    assert "Here is the explanation." in cleaned
    assert "Done." in cleaned
    assert "print(" not in cleaned


def test_speech_sanitization_rejects_empty_content():
    service = NeuralTTSService(TTSConfig(provider="mock", mock_mode=True))

    with pytest.raises(ValueError, match="readable content"):
        service.synthesize_wav("   ")


def test_voice_blending_calculates_weighted_embedding(monkeypatch):
    class Vector:
        def __init__(self, values):
            self.values = values

        def __mul__(self, scalar):
            return Vector([value * scalar for value in self.values])

        def __add__(self, other):
            return Vector([
                left + right
                for left, right in zip(self.values, other.values)
            ])

    class FakeKokoro:
        def get_voice_style(self, name):
            styles = {
                "af_sky": Vector([1.0, 0.0]),
                "af_bella": Vector([0.0, 1.0]),
            }
            return styles[name]

    class FakeNumpy:
        float32 = "float32"

        @staticmethod
        def asarray(value, dtype=None):
            return value

    monkeypatch.setitem(sys.modules, "numpy", FakeNumpy())

    result = _resolve_voice_arg(
        FakeKokoro(),
        "af_sky:0.6+af_bella:0.4",
    )

    assert isinstance(result, Vector)
    assert len(result.values) == 2
    assert abs(result.values[0] - 0.6) < 1e-9
    assert abs(result.values[1] - 0.4) < 1e-9


def test_single_voice_does_not_require_numpy():
    class FakeKokoro:
        pass

    assert _resolve_voice_arg(FakeKokoro(), "af_sky") == "af_sky"


def test_voice_blending_rejects_invalid_weights(monkeypatch):
    class FakeNumpy:
        float32 = "float32"

        @staticmethod
        def asarray(value, dtype=None):
            return value

    monkeypatch.setitem(sys.modules, "numpy", FakeNumpy())

    class FakeKokoro:
        def get_voice_style(self, name):
            return [1.0, 0.0]

    with pytest.raises(ValueError, match="positive sum"):
        _resolve_voice_arg(FakeKokoro(), "af_sky:0+af_bella:0")

    with pytest.raises(ValueError, match="valid"):
        _resolve_voice_arg(FakeKokoro(), "af_sky:-0.5+af_bella:1.5")

    with pytest.raises(ValueError, match="Invalid voice blend weight"):
        _resolve_voice_arg(FakeKokoro(), "af_sky:invalid+af_bella:1")

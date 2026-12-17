"""Tests for SDK-9 local Whisper warmup and caching."""

from unittest.mock import MagicMock

import pytest

from packages.speech_to_text import LocalWhisperConfig
from backend.services import stt_service as stt_module
from backend.services.stt_service import (
    SpeechTranscriptionService,
    STTProviderConfig,
    warmup_local_whisper,
)


@pytest.fixture
def service():
    return SpeechTranscriptionService()


def test_mock_mode_skips_local_whisper_warmup(monkeypatch, service):
    monkeypatch.setenv("MOCK_MODE", "true")
    monkeypatch.setenv("STT_PROVIDER", "local_whisper")

    assert service.warmup_local_whisper() is False
    assert service._local_transcriber_cache == {}


def test_mock_provider_skips_local_whisper_warmup(monkeypatch, service):
    monkeypatch.setenv("MOCK_MODE", "false")
    monkeypatch.setenv("STT_PROVIDER", "mock")

    assert service.warmup_local_whisper() is False
    assert service._local_transcriber_cache == {}


def test_openai_provider_skips_local_whisper_warmup(monkeypatch, service):
    monkeypatch.setenv("MOCK_MODE", "false")
    monkeypatch.setenv("STT_PROVIDER", "openai")
    monkeypatch.setenv("OPENAI_API_KEY", "test-key")

    assert service.warmup_local_whisper() is False
    assert service._local_transcriber_cache == {}


def test_auto_provider_without_api_key_warms_local_whisper(
    monkeypatch, service
):
    monkeypatch.setenv("MOCK_MODE", "false")
    monkeypatch.setenv("STT_PROVIDER", "auto")
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.delenv("WHISPER_API_KEY", raising=False)

    fake_transcriber = MagicMock()
    fake_transcriber.warmup.return_value = True

    monkeypatch.setattr(
        service,
        "_get_local_transcriber",
        lambda config=None: fake_transcriber,
    )

    assert service.warmup_local_whisper() is True
    fake_transcriber.warmup.assert_called_once()


def test_local_whisper_provider_warms_model(monkeypatch, service):
    monkeypatch.setenv("MOCK_MODE", "false")
    monkeypatch.setenv("STT_PROVIDER", "local_whisper")

    fake_transcriber = MagicMock()
    fake_transcriber.warmup.return_value = True

    monkeypatch.setattr(
        service,
        "_get_local_transcriber",
        lambda config=None: fake_transcriber,
    )

    assert service.warmup_local_whisper() is True
    fake_transcriber.warmup.assert_called_once()


def test_local_whisper_warmup_returns_false_when_model_fails(
    monkeypatch, service
):
    monkeypatch.setenv("MOCK_MODE", "false")
    monkeypatch.setenv("STT_PROVIDER", "local_whisper")

    fake_transcriber = MagicMock()
    fake_transcriber.warmup.return_value = False

    monkeypatch.setattr(
        service,
        "_get_local_transcriber",
        lambda config=None: fake_transcriber,
    )

    assert service.warmup_local_whisper() is False


def test_local_transcriber_is_reused_for_same_configuration(service):
    config = LocalWhisperConfig()

    first = service._get_local_transcriber(config)
    second = service._get_local_transcriber(config)

    assert first is second
    assert len(service._local_transcriber_cache) == 1


def test_different_configurations_use_separate_cache_entries(service):
    first_config = LocalWhisperConfig()
    second_config = LocalWhisperConfig(
        model_size="small"
    )

    first = service._get_local_transcriber(first_config)
    second = service._get_local_transcriber(second_config)

    assert first is not second
    assert len(service._local_transcriber_cache) == 2


def test_injected_transcriber_is_used_and_cached():
    fake_transcriber = MagicMock()

    service = SpeechTranscriptionService(
        local_transcriber=fake_transcriber
    )

    first = service._get_local_transcriber(LocalWhisperConfig())
    second = service._get_local_transcriber(LocalWhisperConfig())

    assert first is fake_transcriber
    assert second is fake_transcriber
    assert len(service._local_transcriber_cache) == 1


def test_cache_creation_is_thread_safe(service):
    from concurrent.futures import ThreadPoolExecutor

    config = LocalWhisperConfig()

    with ThreadPoolExecutor(max_workers=8) as executor:
        results = list(
            executor.map(
                lambda _: service._get_local_transcriber(config),
                range(16),
            )
        )

    first = results[0]

    assert all(item is first for item in results)
    assert len(service._local_transcriber_cache) == 1


def test_module_level_warmup_function_exists():
    assert callable(warmup_local_whisper)


def test_module_level_warmup_skips_in_mock_mode(monkeypatch):
    monkeypatch.setenv("MOCK_MODE", "true")
    monkeypatch.setenv("STT_PROVIDER", "local_whisper")

    assert warmup_local_whisper() is False


def test_stt_provider_config_reads_local_whisper(monkeypatch):
    monkeypatch.setenv("MOCK_MODE", "false")
    monkeypatch.setenv("STT_PROVIDER", "local_whisper")

    config = STTProviderConfig.from_env()

    assert config.mock_mode is False
    assert config.provider == "local_whisper"


def test_stt_provider_config_rejects_invalid_provider(monkeypatch):
    monkeypatch.setenv("STT_PROVIDER", "invalid_provider")

    with pytest.raises(ValueError, match="STT_PROVIDER"):
        STTProviderConfig.from_env()


"""
Backend Speech-to-Text Service.

Supports mock, local Whisper, and OpenAI-compatible transcription.
Includes thread-safe, configuration-keyed local Whisper caching and warmup.
"""

from __future__ import annotations

import base64
import binascii
import os
import threading
from dataclasses import dataclass
from typing import Any, Dict, Optional

import httpx

from packages.context_reasoning import get_redacting_logger
from packages.speech_to_text import (
    FakeTranscriberService,
    LocalOpenWhisperTranscriber,
    LocalWhisperConfig,
)
from packages.speech_to_text.models import TranscriptSegment

_stt_logger = get_redacting_logger(__name__)

MAX_AUDIO_UPLOAD_BYTES = 3_000_000

ALLOWED_AUDIO_MIME_EXTENSIONS: Dict[str, str] = {
    "audio/webm": "audio.webm",
    "audio/webm;codecs=opus": "audio.webm",
    "audio/ogg": "audio.ogg",
    "audio/ogg;codecs=opus": "audio.ogg",
    "audio/wav": "audio.wav",
    "audio/x-wav": "audio.wav",
    "audio/mp4": "audio.mp4",
    "audio/mpeg": "audio.mp3",
    "audio/pcm": "audio.pcm",
}


def decode_and_validate_audio(audio_base64: str) -> bytes:
    """Decode and validate a Base64-encoded audio recording."""
    raw = (audio_base64 or "").strip()

    if raw.startswith("data:") and "," in raw:
        raw = raw.split(",", 1)[1]

    try:
        decoded = base64.b64decode(raw, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise ValueError("Invalid Base64 audio payload") from exc

    if not decoded:
        raise ValueError("Audio payload cannot be empty")

    if len(decoded) > MAX_AUDIO_UPLOAD_BYTES:
        raise ValueError(
            f"Audio upload exceeds maximum size limit of "
            f"{MAX_AUDIO_UPLOAD_BYTES} bytes"
        )

    return decoded


@dataclass
class STTProviderConfig:
    """Environment configuration for Speech-to-Text."""

    provider: str = "auto"
    mock_mode: bool = True
    api_key: str = ""
    base_url: str = "https://api.openai.com/v1"
    model: str = "whisper-1"
    timeout_seconds: float = 20.0

    @classmethod
    def from_env(cls) -> "STTProviderConfig":
        raw_mock = os.getenv("MOCK_MODE", "true").strip().lower()
        mock_mode = raw_mock in {"true", "1", "yes", "on"}

        provider = os.getenv("STT_PROVIDER", "auto").strip().lower()

        if provider not in {
            "auto",
            "local_whisper",
            "openai",
            "mock",
        }:
            raise ValueError(
                "STT_PROVIDER must be auto, local_whisper, openai, or mock"
            )

        api_key = (
            os.getenv("WHISPER_API_KEY")
            or os.getenv("OPENAI_API_KEY")
            or ""
        ).strip()

        base_url = (
            os.getenv("STT_BASE_URL")
            or os.getenv("OPENAI_BASE_URL")
            or "https://api.openai.com/v1"
        ).strip().rstrip("/")

        model = (os.getenv("STT_MODEL") or "whisper-1").strip()

        try:
            timeout_s = max(
                2.0,
                min(
                    60.0,
                    float(os.getenv("STT_TIMEOUT_SECONDS", "20.0")),
                ),
            )
        except ValueError:
            timeout_s = 20.0

        return cls(
            provider=provider,
            mock_mode=mock_mode,
            api_key=api_key,
            base_url=base_url,
            model=model,
            timeout_seconds=timeout_s,
        )


class SpeechTranscriptionService:
    """Routes audio to mock, local Whisper, or OpenAI Whisper."""

    def __init__(
        self,
        fallback_transcriber: Optional[FakeTranscriberService] = None,
        local_transcriber: Optional[LocalOpenWhisperTranscriber] = None,
    ) -> None:
        self.fallback_transcriber = (
            fallback_transcriber or FakeTranscriberService()
        )

        # Optional explicitly injected transcriber.
        self.local_transcriber = local_transcriber

        # Cache local Whisper instances by configuration.
        self._local_transcriber_cache: Dict[
            str, LocalOpenWhisperTranscriber
        ] = {}

        # Protect cache access and creation across threads.
        self._local_transcriber_lock = threading.RLock()

    def _get_local_transcriber(
        self,
        config: Optional[LocalWhisperConfig] = None,
    ) -> LocalOpenWhisperTranscriber:
        """Return the cached transcriber for the given configuration."""
        local_config = config or LocalWhisperConfig.from_env()
        cache_key = repr(local_config)

        with self._local_transcriber_lock:
            cached = self._local_transcriber_cache.get(cache_key)

            if cached is not None:
                return cached

            if self.local_transcriber is not None:
                transcriber = self.local_transcriber
                self.local_transcriber = None
            else:
                transcriber = LocalOpenWhisperTranscriber(
                    config=local_config
                )

            self._local_transcriber_cache[cache_key] = transcriber
            return transcriber

    def warmup_local_whisper(self) -> bool:
        """
        Warm up local Whisper before the first transcription request.

        Mock mode and OpenAI-only mode do not load local model weights.
        """
        provider_config = STTProviderConfig.from_env()

        if provider_config.mock_mode:
            return False

        selected_provider = provider_config.provider

        if selected_provider == "mock":
            return False

        if selected_provider == "auto":
            selected_provider = (
                "openai" if provider_config.api_key else "local_whisper"
            )

        if selected_provider != "local_whisper":
            return False

        transcriber = self._get_local_transcriber()
        return bool(transcriber.warmup())

    def _mock_result(
        self,
        audio_bytes: bytes,
        phrase_index: int,
        is_fallback: bool = False,
    ) -> Dict[str, Any]:
        segments = self.fallback_transcriber.transcribe(
            audio_bytes,
            phrase_index=phrase_index,
        )

        text = (
            " ".join(s.text for s in segments).strip()
            or "No speech detected"
        )

        return {
            "text": text,
            "segments": [
                s.model_dump(mode="json") for s in segments
            ],
            "confidence": segments[0].confidence if segments else 0.0,
            "provider": "mock_fallback" if is_fallback else "mock",
            "model_name": "fake-transcriber-v1",
            "is_fallback": is_fallback,
            "mock_mode": True,
            "received_bytes": len(audio_bytes),
        }

    def _local_result(
        self,
        audio_bytes: bytes,
        mime_type: str,
        phrase_index: int,
        language: str,
    ) -> Dict[str, Any]:
        local_config = LocalWhisperConfig.from_env()
        transcriber = self._get_local_transcriber(local_config)

        segments = transcriber.transcribe(
            audio_bytes,
            phrase_index=phrase_index,
            mime_type=mime_type,
            language=language,
        )

        text = (
            " ".join(s.text for s in segments).strip()
            or "No speech detected"
        )

        return {
            "text": text,
            "segments": [
                s.model_dump(mode="json") for s in segments
            ],
            "confidence": segments[0].confidence if segments else 0.0,
            "provider": "local_whisper",
            "model_name": local_config.model_size,
            "is_fallback": False,
            "mock_mode": False,
            "received_bytes": len(audio_bytes),
        }

    def transcribe_audio(
        self,
        *,
        audio_bytes: bytes,
        mime_type: str = "audio/webm",
        phrase_index: int = 0,
        language: str = "en",
        config: Optional[STTProviderConfig] = None,
    ) -> Dict[str, Any]:
        cfg = config or STTProviderConfig.from_env()

        clean_mime = (mime_type or "audio/webm").strip().lower()
        base_mime = clean_mime.split(";", 1)[0]

        filename = ALLOWED_AUDIO_MIME_EXTENSIONS.get(
            clean_mime,
            ALLOWED_AUDIO_MIME_EXTENSIONS.get(
                base_mime,
                "audio.webm",
            ),
        )

        if cfg.mock_mode or cfg.provider == "mock":
            return self._mock_result(audio_bytes, phrase_index)

        selected_provider = cfg.provider

        if selected_provider == "auto":
            selected_provider = (
                "openai" if cfg.api_key else "local_whisper"
            )

        if selected_provider == "local_whisper":
            try:
                return self._local_result(
                    audio_bytes,
                    clean_mime,
                    phrase_index,
                    language,
                )
            except Exception as exc:
                _stt_logger.warning(
                    "Local STT failed: %s",
                    type(exc).__name__,
                )

                return self._mock_result(
                    audio_bytes,
                    phrase_index,
                    is_fallback=True,
                )

        if selected_provider == "openai":
            if not cfg.api_key:
                _stt_logger.warning(
                    "OpenAI STT selected without an API key"
                )

                return self._mock_result(
                    audio_bytes,
                    phrase_index,
                    is_fallback=True,
                )

            url = f"{cfg.base_url}/audio/transcriptions"
            headers = {
                "Authorization": f"Bearer {cfg.api_key}"
            }

            files = {
                "file": (filename, audio_bytes, base_mime)
            }

            data = {
                "model": cfg.model,
                "language": language,
            }

            try:
                with httpx.Client(
                    timeout=cfg.timeout_seconds
                ) as client:
                    response = client.post(
                        url,
                        headers=headers,
                        files=files,
                        data=data,
                    )

                    response.raise_for_status()
                    payload = response.json()

                text = str(payload.get("text", "")).strip()

                segment = TranscriptSegment(
                    id="stt-whisper-1",
                    text=text or "No speech detected",
                    confidence=0.95,
                    start_time=0.0,
                    end_time=max(0.5, len(text) * 0.05),
                    is_final=True,
                    language=language,
                )

                return {
                    "text": segment.text,
                    "segments": [
                        segment.model_dump(mode="json")
                    ],
                    "confidence": segment.confidence,
                    "provider": "openai_whisper",
                    "model_name": cfg.model,
                    "is_fallback": False,
                    "mock_mode": False,
                    "received_bytes": len(audio_bytes),
                }

            except Exception as exc:
                _stt_logger.warning(
                    "OpenAI STT failed: %s",
                    type(exc).__name__,
                )

                return self._mock_result(
                    audio_bytes,
                    phrase_index,
                    is_fallback=True,
                )

        raise ValueError(
            f"Unsupported STT provider: {selected_provider}"
        )


# Shared application-level transcription service.
stt_service = SpeechTranscriptionService()


def warmup_local_whisper() -> bool:
    """Warm up the shared application's local Whisper model."""
    return stt_service.warmup_local_whisper()

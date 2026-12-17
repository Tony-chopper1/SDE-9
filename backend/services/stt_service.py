"""
Backend Speech-to-Text Service (Phase 4).

Accepts validated recorded audio bytes (e.g. MediaRecorder WebM/WAV/OGG from
Electron), dispatches to either the offline in-process LocalOpenWhisperTranscriber
or a configurable OpenAI-compatible / Whisper STT endpoint, and falls back
gracefully to FakeTranscriberService in offline/mock mode.
"""

from __future__ import annotations

import base64
import binascii
import os
import threading
from dataclasses import dataclass
from typing import Any, Dict, Optional, Tuple

import httpx

from packages.context_reasoning import get_redacting_logger
from packages.speech_to_text import (
    FakeTranscriberService,
    LocalOpenWhisperTranscriber,
    LocalWhisperConfig,
)
from packages.speech_to_text.models import TranscriptSegment

_stt_logger = get_redacting_logger(__name__)

MAX_AUDIO_UPLOAD_BYTES = 3_000_000  # 3 MB strict decoded audio cap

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
    """Decode and validate a Base64-encoded audio recording without touching disk."""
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
            f"Audio upload exceeds maximum size limit of {MAX_AUDIO_UPLOAD_BYTES} bytes"
        )

    return decoded


@dataclass
class STTProviderConfig:
    """Environment configuration for Speech-to-Text transcription."""

    provider: str = "auto"  # 'auto' | 'local_whisper' | 'openai' | 'mock'
    mock_mode: bool = True
    api_key: str = ""
    base_url: str = "https://api.openai.com/v1"
    model: str = "whisper-1"
    timeout_seconds: float = 20.0
    local_whisper: Optional[LocalWhisperConfig] = None

    @classmethod
    def from_env(cls) -> "STTProviderConfig":
        raw_mock = os.getenv("MOCK_MODE", "true").strip().lower()
        mock_mode = raw_mock in {"true", "1", "yes"}
        provider = os.getenv("STT_PROVIDER", "auto").strip().lower()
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
            timeout_s = max(2.0, min(60.0, float(os.getenv("STT_TIMEOUT_SECONDS", "20.0"))))
        except ValueError:
            timeout_s = 20.0

        return cls(
            provider=provider,
            mock_mode=mock_mode,
            api_key=api_key,
            base_url=base_url,
            model=model,
            timeout_seconds=timeout_s,
            local_whisper=LocalWhisperConfig.from_env(),
        )


class SpeechTranscriptionService:
    """Routes uploaded audio to local OpenWhisper, HTTP STT API, or deterministic mock fallback."""

    def __init__(self, fallback_transcriber: Optional[FakeTranscriberService] = None) -> None:
        self.fallback_transcriber = fallback_transcriber or FakeTranscriberService()
        self._local_transcribers: Dict[Tuple[Any, ...], LocalOpenWhisperTranscriber] = {}
        self._local_lock = threading.Lock()

    def _get_local_transcriber(
        self,
        whisper_cfg: LocalWhisperConfig,
    ) -> LocalOpenWhisperTranscriber:
        cache_key = (
            whisper_cfg.model_size,
            whisper_cfg.device,
            whisper_cfg.compute_type,
            whisper_cfg.language,
            whisper_cfg.beam_size,
            whisper_cfg.vad_filter,
        )
        with self._local_lock:
            transcriber = self._local_transcribers.get(cache_key)
            if transcriber is None:
                transcriber = LocalOpenWhisperTranscriber(config=whisper_cfg)
                self._local_transcribers[cache_key] = transcriber
            return transcriber

    def _mock_result(
        self,
        *,
        audio_bytes: bytes,
        phrase_index: int,
        provider: str,
        is_fallback: bool,
    ) -> Dict[str, Any]:
        segments = self.fallback_transcriber.transcribe(
            audio_bytes,
            phrase_index=phrase_index,
        )
        text = " ".join(s.text for s in segments).strip() or "No speech detected"
        confidence = segments[0].confidence if segments else 0.0
        return {
            "text": text,
            "segments": [s.model_dump(mode="json") for s in segments],
            "confidence": confidence,
            "provider": provider,
            "model_name": "fake-transcriber-v1",
            "is_fallback": is_fallback,
            "mock_mode": True,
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
            ALLOWED_AUDIO_MIME_EXTENSIONS.get(base_mime, "audio.webm"),
        )

        if cfg.provider == "mock":
            return self._mock_result(
                audio_bytes=audio_bytes,
                phrase_index=phrase_index,
                provider="mock",
                is_fallback=False,
            )

        use_local_whisper = (
            cfg.provider == "local_whisper"
            or (cfg.provider == "auto" and not cfg.mock_mode and not cfg.api_key)
        )

        if use_local_whisper:
            whisper_cfg = cfg.local_whisper or LocalWhisperConfig.from_env()
            try:
                transcriber = self._get_local_transcriber(whisper_cfg)
                segments = transcriber.transcribe(
                    audio_bytes,
                    phrase_index=phrase_index,
                    mime_type=base_mime,
                    language=language,
                )
                text = " ".join(s.text for s in segments).strip() or "No speech detected"
                confidence = segments[0].confidence if segments else 0.0
                return {
                    "text": text,
                    "segments": [s.model_dump(mode="json") for s in segments],
                    "confidence": confidence,
                    "provider": "local_whisper",
                    "model_name": f"faster-whisper-{whisper_cfg.model_size}",
                    "is_fallback": False,
                    "mock_mode": False,
                    "received_bytes": len(audio_bytes),
                }
            except Exception as exc:
                _stt_logger.warning(
                    "Local Whisper transcription failed, engaging mock fallback: %s",
                    type(exc).__name__,
                )
                return self._mock_result(
                    audio_bytes=audio_bytes,
                    phrase_index=phrase_index,
                    provider="mock_fallback",
                    is_fallback=True,
                )

        use_live_whisper = (
            cfg.provider == "openai"
            or (cfg.provider == "auto" and not cfg.mock_mode and bool(cfg.api_key))
        )

        if use_live_whisper and cfg.api_key:
            url = f"{cfg.base_url}/audio/transcriptions"
            headers = {"Authorization": f"Bearer {cfg.api_key}"}
            files = {"file": (filename, audio_bytes, base_mime)}
            data = {"model": cfg.model, "language": language}
            try:
                with httpx.Client(timeout=cfg.timeout_seconds) as client:
                    resp = client.post(url, headers=headers, files=files, data=data)
                    resp.raise_for_status()
                    payload = resp.json()
                text = str(payload.get("text", "")).strip()
                seg = TranscriptSegment(
                    id="stt-whisper-1",
                    text=text or "No speech detected",
                    confidence=0.95,
                    start_time=0.0,
                    end_time=max(0.5, len(text) * 0.05),
                    is_final=True,
                    language=language,
                )
                return {
                    "text": seg.text,
                    "segments": [seg.model_dump(mode="json")],
                    "confidence": seg.confidence,
                    "provider": "openai_whisper",
                    "model_name": cfg.model,
                    "is_fallback": False,
                    "mock_mode": False,
                    "received_bytes": len(audio_bytes),
                }
            except Exception as exc:
                _stt_logger.warning("STT provider failed, engaging mock fallback: %s", type(exc).__name__)
                return self._mock_result(
                    audio_bytes=audio_bytes,
                    phrase_index=phrase_index,
                    provider="mock_fallback",
                    is_fallback=True,
                )

        return self._mock_result(
            audio_bytes=audio_bytes,
            phrase_index=phrase_index,
            provider="mock",
            is_fallback=cfg.provider == "openai" and not cfg.api_key,
        )


    def warmup_local_whisper(self) -> bool:
        """Pre-load local faster-whisper weights in memory to eliminate first-utterance cold start."""
        cfg = STTProviderConfig.from_env()
        if cfg.mock_mode or cfg.provider not in {"local_whisper", "auto"}:
            return False
        whisper_cfg = cfg.local_whisper or LocalWhisperConfig.from_env()
        transcriber = self._get_local_transcriber(whisper_cfg)
        loader = getattr(transcriber, "_ensure_model_loaded", None)
        if callable(loader):
            loader()
            return True
        return False


stt_service = SpeechTranscriptionService()

"""Neural and offline Text-to-Speech service for SDK-9."""

from __future__ import annotations

import io
import os
import re
import struct
import threading
import wave
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Optional


def _clean_text_for_speech(text: str) -> str:
    """Remove Markdown, URLs, and common secrets before speech synthesis."""
    value = str(text or "")

    # Remove fenced code blocks and inline code.
    value = re.sub(r"```.*?```", " Code omitted. ", value, flags=re.S)
    value = re.sub(r"`([^`]*)`", r"\1", value)

    # Remove common secret formats.
    value = re.sub(
        r"(?i)\b(api[_-]?key|access[_-]?token|secret|password)"
        r"\s*[:=]\s*[^\s,;]+",
        r"\1 hidden",
        value,
    )
    value = re.sub(r"(?i)\bBearer\s+[A-Za-z0-9._~+/=-]+", "Bearer hidden", value)
    value = re.sub(r"\bsk-[A-Za-z0-9_-]{12,}\b", "hidden key", value)

    # Remove links while retaining readable link labels.
    value = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", value)
    value = re.sub(r"https?://\S+", " link omitted ", value)

    # Remove common Markdown decorations.
    value = re.sub(r"^\s{0,3}#{1,6}\s*", "", value, flags=re.M)
    value = re.sub(r"^\s*>\s?", "", value, flags=re.M)
    value = re.sub(r"^\s*[-*+]\s+", "", value, flags=re.M)
    value = re.sub(r"(\*\*|__)(.*?)\1", r"\2", value)
    value = re.sub(r"[*_~]", "", value)

    # Normalize whitespace.
    value = re.sub(r"\s+", " ", value).strip()
    return value


def _resolve_voice_arg(kokoro: Any, voice: str) -> Any:
    """Resolve a voice name or blend such as af_sky:0.6+af_bella:0.4."""
    requested = (voice or "af_sky+af_bella").strip()
    parts = [part.strip() for part in requested.split("+") if part.strip()]

    if not parts:
        raise ValueError("At least one TTS voice must be specified")

    if len(parts) == 1 and ":" not in parts[0]:
        return parts[0]

    import numpy as np

    embeddings = []
    weights = []

    for part in parts:
        if ":" in part:
            name, raw_weight = part.rsplit(":", 1)
            try:
                weight = float(raw_weight)
            except ValueError as exc:
                raise ValueError("Invalid voice blend weight") from exc
        else:
            name, weight = part, 1.0

        name = name.strip()
        if not name or weight < 0:
            raise ValueError("Voice names and weights must be valid")

        embeddings.append(kokoro.get_voice_style(name))
        weights.append(weight)

    total = sum(weights)
    if total <= 0:
        raise ValueError("Voice blend weights must have a positive sum")

    blended = None
    for embedding, weight in zip(embeddings, weights):
        contribution = embedding * (weight / total)
        blended = contribution if blended is None else blended + contribution

    return np.asarray(blended, dtype=np.float32)


@dataclass
class TTSConfig:
    provider: str = "auto"
    voice: str = "af_sky+af_bella"
    speed: float = 1.0
    cache_dir: str = ""
    mock_mode: bool = True
    model_path: str = ""
    voices_path: str = ""

    @classmethod
    def from_env(cls) -> "TTSConfig":
        mock_raw = os.getenv("MOCK_MODE", "true").strip().lower()
        mock_mode = mock_raw in {"true", "1", "yes", "on"}

        provider = os.getenv("TTS_PROVIDER", "auto").strip().lower()
        if provider not in {"auto", "kokoro", "mock"}:
            raise ValueError("TTS_PROVIDER must be auto, kokoro, or mock")

        try:
            speed = float(os.getenv("TTS_SPEED", "1.0"))
        except ValueError:
            speed = 1.0

        speed = max(0.5, min(2.0, speed))

        cache_dir = os.getenv(
            "TTS_CACHE_DIR",
            str(Path.home() / ".cache" / "sdk9" / "tts"),
        )

        return cls(
            provider=provider,
            voice=os.getenv("TTS_VOICE", "af_sky+af_bella").strip(),
            speed=speed,
            cache_dir=cache_dir,
            mock_mode=mock_mode,
            model_path=os.getenv(
                "KOKORO_MODEL_PATH",
                str(Path(cache_dir) / "kokoro-v1.0.onnx"),
            ),
            voices_path=os.getenv(
                "KOKORO_VOICES_PATH",
                str(Path(cache_dir) / "voices-v1.0.bin"),
            ),
        )


class NeuralTTSService:
    """Kokoro-backed TTS with a dependency-free offline mock provider."""

    def __init__(self, config: Optional[TTSConfig] = None) -> None:
        self.config = config or TTSConfig.from_env()
        self._engine: Any = None
        self._engine_lock = threading.RLock()

    @property
    def provider(self) -> str:
        if self.config.mock_mode or self.config.provider == "mock":
            return "mock"
        return "kokoro"

    def _get_engine(self) -> Any:
        with self._engine_lock:
            if self._engine is not None:
                return self._engine

            model_path = Path(self.config.model_path)
            voices_path = Path(self.config.voices_path)

            if not model_path.is_file() or not voices_path.is_file():
                raise FileNotFoundError(
                    "Kokoro model files are missing. Configure "
                    "KOKORO_MODEL_PATH and KOKORO_VOICES_PATH."
                )

            try:
                from kokoro_onnx import Kokoro
            except ImportError as exc:
                raise RuntimeError(
                    "Neural TTS requires the optional kokoro-onnx package"
                ) from exc

            self._engine = Kokoro(str(model_path), str(voices_path))
            return self._engine

    def warmup(self) -> bool:
        """Load Kokoro and perform a short synthesis to initialize the model."""
        if self.provider == "mock":
            return True

        engine = self._get_engine()
        voice = _resolve_voice_arg(engine, self.config.voice)
        engine.create(
            "SDK nine voice assistant is ready.",
            voice=voice,
            speed=self.config.speed,
            lang="en-us",
        )
        return True

    @staticmethod
    def _silent_wav() -> bytes:
        """Create a valid 16-bit mono PCM WAV without third-party libraries."""
        sample_rate = 24000
        frame_count = int(sample_rate * 0.25)
        audio = b"\x00\x00" * frame_count

        buffer = io.BytesIO()
        with wave.open(buffer, "wb") as wav_file:
            wav_file.setnchannels(1)
            wav_file.setsampwidth(2)
            wav_file.setframerate(sample_rate)
            wav_file.writeframes(audio)

        return buffer.getvalue()

    @staticmethod
    def _samples_to_wav(samples: Any, sample_rate: int) -> bytes:
        """Convert Kokoro floating-point samples to 16-bit PCM WAV."""
        import numpy as np

        array = np.asarray(samples, dtype=np.float32).reshape(-1)
        if array.size == 0:
            raise ValueError("Kokoro returned empty audio")

        pcm = (np.clip(array, -1.0, 1.0) * 32767.0).astype("<i2")

        buffer = io.BytesIO()
        with wave.open(buffer, "wb") as wav_file:
            wav_file.setnchannels(1)
            wav_file.setsampwidth(2)
            wav_file.setframerate(int(sample_rate))
            wav_file.writeframes(pcm.tobytes())

        return buffer.getvalue()

    def synthesize_wav(
        self,
        text: str,
        *,
        voice: Optional[str] = None,
        speed: Optional[float] = None,
    ) -> bytes:
        """Synthesize speech into in-memory 16-bit PCM WAV bytes."""
        clean_text = _clean_text_for_speech(text)

        if not clean_text:
            raise ValueError("Text must contain readable content")

        if self.provider == "mock":
            return self._silent_wav()

        selected_speed = self.config.speed if speed is None else float(speed)
        selected_speed = max(0.5, min(2.0, selected_speed))
        selected_voice = voice or self.config.voice

        engine = self._get_engine()
        voice_arg = _resolve_voice_arg(engine, selected_voice)

        samples, sample_rate = engine.create(
            clean_text,
            voice=voice_arg,
            speed=selected_speed,
            lang="en-us",
        )

        return self._samples_to_wav(samples, sample_rate)


tts_service = NeuralTTSService()

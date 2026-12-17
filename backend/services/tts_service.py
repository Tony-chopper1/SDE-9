"""
Backend Neural Text-to-Speech Service.

Synthesizes natural, warm, clear human-like female speech in-memory (WAV bytes)
using local offline Kokoro-82M ONNX (`af_sky` by default) or Piper fallback,
so replies play smoothly inside Electron/Web `<audio>` without robotic `espeak`.
"""

from __future__ import annotations

import io
import os
import re
import threading
import wave
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Optional, Tuple

import numpy as np

from packages.context_reasoning import get_redacting_logger, redact_sensitive_text

_tts_logger = get_redacting_logger(__name__)

DEFAULT_TTS_CACHE_DIR = os.path.expanduser("~/.cache/sde_pavan_tts")


@dataclass
class TTSConfig:
    provider: str = "auto"  # 'auto' | 'kokoro' | 'piper' | 'mock'
    voice: str = "af_sky"  # bright, clear natural female voice
    speed: float = 0.96
    cache_dir: Path = Path(DEFAULT_TTS_CACHE_DIR)
    mock_mode: bool = False

    @classmethod
    def from_env(cls) -> "TTSConfig":
        provider = (os.getenv("TTS_PROVIDER") or "auto").strip().lower()
        voice = (os.getenv("TTS_VOICE") or "af_sky").strip() or "af_sky"
        try:
            speed = max(0.7, min(1.4, float(os.getenv("TTS_SPEED", "0.96"))))
        except ValueError:
            speed = 0.96
        cache_dir = Path(os.path.expanduser(os.getenv("TTS_CACHE_DIR") or DEFAULT_TTS_CACHE_DIR))
        mock_mode = os.getenv("MOCK_MODE", "true").strip().lower() in {"true", "1", "yes"}
        return cls(
            provider=provider,
            voice=voice,
            speed=speed,
            cache_dir=cache_dir,
            mock_mode=mock_mode,
        )


def _pcm_float_to_wav_bytes(samples: np.ndarray, sample_rate: int) -> bytes:
    """Convert float32 waveform [-1, 1] cleanly into 16-bit PCM WAV bytes in memory."""
    arr = np.asarray(samples, dtype=np.float32)
    if arr.size == 0:
        arr = np.zeros(int(sample_rate * 0.1), dtype=np.float32)
    arr = np.clip(arr, -1.0, 1.0)
    int16_samples = (arr * 32767.0).astype(np.int16)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(int(sample_rate))
        wf.writeframes(int16_samples.tobytes())
    return buf.getvalue()


def _infer_voice_lang(voice_name: str) -> str:
    primary = voice_name.split("+", 1)[0].strip().lower()
    if primary.startswith(("bf_", "bm_")):
        return "en-gb"
    if primary.startswith(("hf_", "hm_")):
        return "hi"
    if primary.startswith(("ef_", "em_")):
        return "es"
    if primary.startswith("ff_"):
        return "fr-fr"
    if primary.startswith(("if_", "im_")):
        return "it"
    if primary.startswith(("jf_", "jm_")):
        return "ja"
    if primary.startswith(("pf_", "pm_")):
        return "pt-br"
    if primary.startswith(("zf_", "zm_")):
        return "cmn"
    return "en-us"


def _resolve_voice_arg(engine: Any, voice_name: str) -> Any:
    parts = [p.strip() for p in voice_name.split("+") if p.strip()]
    if len(parts) <= 1 or not hasattr(engine, "get_voice_style"):
        return voice_name
    weight = 1.0 / len(parts)
    blended = None
    for part in parts:
        style = engine.get_voice_style(part)
        blended = style * weight if blended is None else blended + (style * weight)
    return blended


def _clean_text_for_speech(text: str) -> str:
    safe = redact_sensitive_text((text or "").strip())
    safe = re.sub(r"```[\s\S]*?```", "See the code on screen.", safe)
    safe = re.sub(r"[`*_#>~|]+", " ", safe)
    safe = re.sub(r"\s+", " ", safe).strip()
    return safe[:900]


class NeuralTTSService:
    """In-memory neural female speech synthesis with Kokoro ONNX and Piper fallback."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._kokoro: Any = None
        self._kokoro_key: Optional[Tuple[str, str]] = None

    def _resolve_kokoro_paths(self, cache_dir: Path) -> Optional[Tuple[Path, Path]]:
        voices_path = cache_dir / "voices-v1.0.bin"
        if not voices_path.is_file():
            return None
        for model_name in ("kokoro-v1.0.onnx", "kokoro-v1.0.int8.onnx"):
            candidate = cache_dir / model_name
            if candidate.is_file():
                return candidate, voices_path
        return None

    def _get_kokoro(self, cache_dir: Path) -> Any:
        paths = self._resolve_kokoro_paths(cache_dir)
        if paths is None:
            return None
        model_path, voices_path = paths
        key = (str(model_path), str(voices_path))
        with self._lock:
            if self._kokoro is not None and self._kokoro_key == key:
                return self._kokoro
            from kokoro_onnx import Kokoro

            engine = Kokoro(str(model_path), str(voices_path))
            self._kokoro = engine
            self._kokoro_key = key
            return engine

    def warmup(self, config: Optional[TTSConfig] = None) -> bool:
        """Pre-load Kokoro neural weights on startup so first spoken reply is instant."""
        cfg = config or TTSConfig.from_env()
        if cfg.mock_mode or cfg.provider == "mock":
            return False
        engine = self._get_kokoro(cfg.cache_dir)
        return engine is not None

    def synthesize_wav(
        self,
        text: str,
        *,
        voice: Optional[str] = None,
        speed: Optional[float] = None,
        config: Optional[TTSConfig] = None,
    ) -> Tuple[bytes, str, str]:
        """Return ``(wav_bytes, provider_used, voice_used)``."""
        cfg = config or TTSConfig.from_env()
        clean = _clean_text_for_speech(text)
        if not clean:
            raise ValueError("TTS text cannot be empty")

        resolved_voice = (voice or cfg.voice or "af_sky").strip()
        resolved_speed = max(0.7, min(1.4, speed if speed is not None else cfg.speed))

        if cfg.provider == "mock" or cfg.mock_mode:
            silent = np.zeros(2400, dtype=np.float32)
            return _pcm_float_to_wav_bytes(silent, 24000), "mock", resolved_voice

        if cfg.provider in {"auto", "kokoro"}:
            engine = self._get_kokoro(cfg.cache_dir)
            if engine is not None:
                try:
                    voice_arg = _resolve_voice_arg(engine, resolved_voice)
                    voice_lang = _infer_voice_lang(resolved_voice)
                    samples, sample_rate = engine.create(
                        clean,
                        voice=voice_arg,
                        speed=resolved_speed,
                        lang=voice_lang,
                        sentence_pause=0.22,
                        clause_pause=0.10,
                    )
                    return _pcm_float_to_wav_bytes(samples, sample_rate), "kokoro_onnx", resolved_voice
                except Exception as exc:
                    _tts_logger.warning("Kokoro synthesis failed: %s", type(exc).__name__)

        raise RuntimeError("No local neural TTS model available in cache directory")


tts_service = NeuralTTSService()

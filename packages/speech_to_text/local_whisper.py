"""
Free Offline Local OpenWhisper Transcriber for Speech-to-Text (`packages/speech_to_text/`).

Provides:
- `LocalWhisperConfig`: Environment-driven configuration (`STT_PROVIDER`, `MOCK_MODE`,
  `WHISPER_LOCAL_MODEL`, `WHISPER_DEVICE`, `WHISPER_COMPUTE_TYPE`).
- In-memory audio decoding for WAV, PCM, WebM, OGG, MP3, and MP4 via stdlib `wave`,
  PyAV (`av`), `ffmpeg` stdio pipes, or `pydub` with ZERO temporary files on disk.
- Strict preprocessing through `AudioPreprocessor` (16 kHz, mono, 16-bit `s16le` PCM).
- Calibrated confidence scoring mapped onto `TranscriptSegment` and `TranscriptEvent`.
- Lazy model loading supporting `faster-whisper` or `openai-whisper`, keeping CI 100%
  offline without downloading weights unless explicitly invoked.
"""

from __future__ import annotations

import array
import importlib
import io
import math
import os
import shutil
import struct
import subprocess
import threading
import wave
from dataclasses import dataclass
from typing import Any, Callable, Dict, Iterable, List, Optional, Tuple

from packages.speech_to_text.exceptions import STTError, STTProviderError, normalize_stt_exception
from packages.speech_to_text.fake_transcriber import FakeTranscriberService
from packages.speech_to_text.logger import get_stt_logger
from packages.speech_to_text.models import TranscriptEvent, TranscriptSegment
from packages.speech_to_text.preprocessor import AudioPreprocessError, AudioPreprocessor

_logger = get_stt_logger(__name__)

_CONTAINER_FORMAT_HINTS: Dict[str, str] = {
    "audio/webm": "webm",
    "audio/ogg": "ogg",
    "audio/wav": "wav",
    "audio/x-wav": "wav",
    "audio/mpeg": "mp3",
    "audio/mp3": "mp3",
    "audio/mp4": "mp4",
    "audio/m4a": "mp4",
}


def _parse_env_bool(raw: Optional[str], default: bool = False) -> bool:
    if raw is None:
        return default
    return raw.strip().lower() in {"1", "true", "yes", "on"}


@dataclass
class LocalWhisperConfig:
    """Environment-driven configuration for offline local OpenWhisper transcription."""

    stt_provider: str = "auto"  # 'auto' | 'local_whisper' | 'openai' | 'mock'
    mock_mode: bool = True
    model_size: str = "base"
    device: str = "cpu"
    compute_type: str = "int8"
    language: str = "en"
    beam_size: int = 5
    vad_filter: bool = True

    @classmethod
    def from_env(cls) -> "LocalWhisperConfig":
        """Load configuration from environment variables with safe offline defaults."""
        provider = (os.getenv("STT_PROVIDER") or "auto").strip().lower()
        mock_mode = _parse_env_bool(os.getenv("MOCK_MODE"), default=True)
        model_size = (os.getenv("WHISPER_LOCAL_MODEL") or "base").strip()
        device = (os.getenv("WHISPER_DEVICE") or "cpu").strip()
        compute_type = (os.getenv("WHISPER_COMPUTE_TYPE") or "int8").strip()
        language = (os.getenv("WHISPER_LOCAL_LANGUAGE") or "en").strip() or "en"
        vad_filter = _parse_env_bool(os.getenv("WHISPER_VAD_FILTER"), default=True)
        try:
            beam_size = max(1, min(10, int(os.getenv("WHISPER_BEAM_SIZE", "5"))))
        except ValueError:
            beam_size = 5

        return cls(
            stt_provider=provider,
            mock_mode=mock_mode,
            model_size=model_size,
            device=device,
            compute_type=compute_type,
            language=language,
            beam_size=beam_size,
            vad_filter=vad_filter,
        )


def _convert_wav_samples_to_s16le(raw_frames: bytes, sample_width: int) -> bytes:
    """Convert WAV sample widths (1, 2, or 4 bytes) to signed 16-bit little-endian PCM."""
    if sample_width == 2:
        return raw_frames
    if sample_width == 1:
        # 8-bit WAV is unsigned [0, 255]; center at 128 and scale to signed int16
        samples = [max(-32768, min(32767, (b - 128) << 8)) for b in raw_frames]
        return struct.pack(f"<{len(samples)}h", *samples)
    if sample_width == 4:
        count = len(raw_frames) // 4
        int32_vals = struct.unpack(f"<{count}i", raw_frames[: count * 4])
        samples = [max(-32768, min(32767, v >> 16)) for v in int32_vals]
        return struct.pack(f"<{len(samples)}h", *samples)
    raise AudioPreprocessError(
        f"Unsupported WAV sample width: {sample_width * 8}-bit",
        details={"sample_width_bytes": sample_width},
    )


def _decode_wav_in_memory(audio_bytes: bytes) -> Tuple[bytes, int, int]:
    """Decode a WAV buffer completely in memory using Python stdlib `wave`."""
    try:
        with wave.open(io.BytesIO(audio_bytes), "rb") as wav_reader:
            channels = wav_reader.getnchannels()
            sample_width = wav_reader.getsampwidth()
            sample_rate = wav_reader.getframerate()
            num_frames = wav_reader.getnframes()
            raw_frames = wav_reader.readframes(num_frames)
    except (wave.Error, EOFError, struct.error) as exc:
        raise AudioPreprocessError(
            "Invalid or corrupt WAV audio payload.",
            details={"reason": str(exc)},
        ) from exc

    if channels <= 0 or sample_rate <= 0:
        raise AudioPreprocessError(
            "WAV header reports invalid channel count or sample rate.",
            details={"channels": channels, "sample_rate": sample_rate},
        )

    s16le_bytes = _convert_wav_samples_to_s16le(raw_frames, sample_width)
    return s16le_bytes, sample_rate, channels


def _decode_with_pyav(audio_bytes: bytes, container_format: Optional[str]) -> Optional[Tuple[bytes, int, int]]:
    """Decode encoded audio bytes in-memory via PyAV (`av`) if installed."""
    try:
        av = importlib.import_module("av")
    except ImportError:
        return None

    try:
        buf = io.BytesIO(audio_bytes)
        open_kwargs: Dict[str, Any] = {"format": container_format} if container_format else {}
        resampler = av.AudioResampler(format="s16", layout="mono", rate=16000)
        pcm_out = bytearray()
        with av.open(buf, mode="r", **open_kwargs) as container:
            streams = getattr(container, "streams", None)
            audio_streams = getattr(streams, "audio", None) if streams is not None else None
            if audio_streams is not None and len(audio_streams) == 0:
                return b"", 16000, 1
            for frame in container.decode(audio=0):
                resampled_frames = resampler.resample(frame)
                if not isinstance(resampled_frames, list):
                    resampled_frames = [resampled_frames]
                for out_frame in resampled_frames:
                    pcm_out.extend(bytes(out_frame.planes[0]))
        return bytes(pcm_out), 16000, 1
    except Exception as exc:
        raise AudioPreprocessError(
            f"PyAV failed to decode audio stream: {exc}",
            details={"container_format": container_format},
        ) from exc


def _decode_with_ffmpeg_pipe(audio_bytes: bytes, container_format: Optional[str]) -> Optional[Tuple[bytes, int, int]]:
    """Decode encoded audio bytes purely via `ffmpeg` stdio pipes (ZERO disk I/O)."""
    ffmpeg_bin = shutil.which("ffmpeg")
    if not ffmpeg_bin:
        return None

    attempts: List[List[str]] = []
    if container_format:
        attempts.append(
            [
                ffmpeg_bin,
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                container_format,
                "-i",
                "pipe:0",
                "-vn",
                "-acodec",
                "pcm_s16le",
                "-ar",
                "16000",
                "-ac",
                "1",
                "-f",
                "s16le",
                "pipe:1",
            ]
        )
    attempts.append(
        [
            ffmpeg_bin,
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            "pipe:0",
            "-vn",
            "-acodec",
            "pcm_s16le",
            "-ar",
            "16000",
            "-ac",
            "1",
            "-f",
            "s16le",
            "pipe:1",
        ]
    )

    last_err = ""
    for cmd in attempts:
        proc = subprocess.run(cmd, input=audio_bytes, capture_output=True, check=False)
        if proc.returncode == 0:
            return proc.stdout, 16000, 1
        last_err = proc.stderr.decode("utf-8", errors="replace").strip()

    raise AudioPreprocessError(
        f"ffmpeg pipe failed to decode audio payload: {last_err or 'unknown decode error'}",
        details={"container_format": container_format},
    )


def _decode_with_pydub(audio_bytes: bytes, container_format: Optional[str]) -> Optional[Tuple[bytes, int, int]]:
    """Decode encoded audio bytes in-memory via `pydub` if installed."""
    try:
        pydub_mod = importlib.import_module("pydub")
        AudioSegment = pydub_mod.AudioSegment
    except ImportError:
        return None

    try:
        kwargs: Dict[str, Any] = {"format": container_format} if container_format else {}
        segment = AudioSegment.from_file(io.BytesIO(audio_bytes), **kwargs)
        mono_16k = segment.set_channels(1).set_frame_rate(16000).set_sample_width(2)
        return bytes(mono_16k.raw_data), 16000, 1
    except Exception as exc:
        raise AudioPreprocessError(
            f"pydub failed to decode audio stream: {exc}",
            details={"container_format": container_format},
        ) from exc


def decode_audio_to_pcm_in_memory(
    audio_bytes: bytes,
    mime_type: Optional[str] = None,
    source_sample_rate: int = 16000,
    channels: int = 1,
) -> Tuple[bytes, int, int]:
    """Decode WebM/OGG/WAV/MP3/MP4 or raw PCM audio bytes purely in-memory.

    Writes ZERO bytes to disk.

    Returns:
        Tuple of `(s16le_pcm_bytes, sample_rate_hz, channel_count)`.
    """
    if not audio_bytes:
        return b"", source_sample_rate, channels

    clean_mime = (mime_type or "").split(";", 1)[0].strip().lower()

    # 1. Explicit raw PCM passthrough
    if clean_mime == "audio/pcm":
        return audio_bytes, source_sample_rate, channels

    # 2. Auto-detect RIFF/WAVE header or explicit audio/wav
    is_wav_header = len(audio_bytes) >= 12 and audio_bytes[:4] == b"RIFF" and audio_bytes[8:12] == b"WAVE"
    if is_wav_header or clean_mime in {"audio/wav", "audio/x-wav"}:
        return _decode_wav_in_memory(audio_bytes)

    # 3. If no container mime hint and magic header looks like compressed container or mime was given
    is_webm = audio_bytes.startswith(b"\x1a\x45\xdf\xa3")
    is_ogg = audio_bytes.startswith(b"OggS")
    is_mp3 = audio_bytes.startswith(b"ID3") or (len(audio_bytes) >= 2 and audio_bytes[0] == 0xFF and (audio_bytes[1] & 0xE0) == 0xE0)
    is_mp4 = len(audio_bytes) >= 8 and audio_bytes[4:8] == b"ftyp"

    format_hint = _CONTAINER_FORMAT_HINTS.get(clean_mime)
    if not format_hint:
        if is_webm:
            format_hint = "webm"
        elif is_ogg:
            format_hint = "ogg"
        elif is_mp3:
            format_hint = "mp3"
        elif is_mp4:
            format_hint = "mp4"

    # Raw un-headered PCM fallback when caller passed raw PCM bytes without mime_type
    if not clean_mime and not format_hint:
        return audio_bytes, source_sample_rate, channels

    for decoder in (_decode_with_pyav, _decode_with_ffmpeg_pipe, _decode_with_pydub):
        decoded = decoder(audio_bytes, format_hint)
        if decoded is not None:
            return decoded

    raise STTProviderError(
        "No in-memory audio container decoder is available for format "
        f"'{format_hint or clean_mime or 'unknown'}'. Install `av` (PyAV) or `ffmpeg`.",
        provider_name="local_whisper",
        details={"mime_type": clean_mime, "format_hint": format_hint},
    )


def pcm_s16le_to_float32_samples(pcm_bytes: bytes) -> Any:
    """Convert 16-bit signed little-endian PCM bytes to float32 [-1.0, 1.0] in memory."""
    if not pcm_bytes:
        try:
            np = importlib.import_module("numpy")
            return np.zeros(0, dtype=np.float32)
        except ImportError:
            return []

    sample_count = len(pcm_bytes) // 2
    int16_arr = array.array("h")
    int16_arr.frombytes(pcm_bytes[: sample_count * 2])

    try:
        np = importlib.import_module("numpy")
        return np.frombuffer(pcm_bytes[: sample_count * 2], dtype=np.int16).astype(np.float32) / 32768.0
    except ImportError:
        return [sample / 32768.0 for sample in int16_arr]


def calibrate_whisper_confidence(
    raw_confidence: Optional[float] = None,
    avg_logprob: Optional[float] = None,
    no_speech_prob: Optional[float] = None,
) -> float:
    """Calibrate Whisper segment probabilities into deterministic [0.05, 0.99] range."""
    if raw_confidence is not None:
        return round(min(0.99, max(0.0, float(raw_confidence))), 2)

    if avg_logprob is not None:
        clamped_logprob = max(-4.0, min(0.0, float(avg_logprob)))
        base_prob = math.exp(clamped_logprob)
    else:
        base_prob = 0.88

    speech_penalty = 1.0
    if no_speech_prob is not None:
        clamped_no_speech = max(0.0, min(1.0, float(no_speech_prob)))
        speech_penalty = 1.0 - (0.5 * clamped_no_speech)

    score = base_prob * speech_penalty
    return round(min(0.99, max(0.05, score)), 2)


def _is_silence_pcm(pcm_bytes: bytes) -> bool:
    """Return True when 16-bit s16le PCM bytes contain zero-amplitude digital silence."""
    sample_count = len(pcm_bytes) // 2
    if sample_count <= 0:
        return True
    samples = array.array("h")
    samples.frombytes(pcm_bytes[: sample_count * 2])
    return not any(samples)


class LocalOpenWhisperTranscriber:
    """Free offline speech-to-text transcriber backed by local OpenWhisper (`faster-whisper` / `whisper`).

    Guarantees:
    - All audio containers (WebM, OGG, WAV, MP3, MP4, PCM) decode purely in-memory.
    - All PCM audio is normalized via `AudioPreprocessor` to 16 kHz mono s16le.
    - Lazy model initialization never downloads weights during import or CI mock tests.
    """

    provider_name: str = "local_whisper"

    def __init__(
        self,
        config: Optional[LocalWhisperConfig] = None,
        preprocessor: Optional[AudioPreprocessor] = None,
        model: Optional[Any] = None,
        model_loader: Optional[Callable[[LocalWhisperConfig], Tuple[Any, str]]] = None,
    ) -> None:
        self.config = config or LocalWhisperConfig.from_env()
        self.preprocessor = preprocessor or AudioPreprocessor()
        self._model: Optional[Any] = model
        self._backend_kind: Optional[str] = "custom" if model is not None else None
        self._model_loader = model_loader
        self._model_lock = threading.RLock()

    def _ensure_model(self) -> Tuple[Any, str]:
        """Thread-safely lazy-load local `faster-whisper` or `openai-whisper` model once."""
        with self._model_lock:
            if self._model is not None:
                return self._model, (self._backend_kind or "custom")

            if self._model_loader is not None:
                loaded_model, kind = self._model_loader(self.config)
                self._model = loaded_model
                self._backend_kind = kind
                return loaded_model, kind

            try:
                fw_mod = importlib.import_module("faster_whisper")
                WhisperModel = fw_mod.WhisperModel
                self._model = WhisperModel(
                    self.config.model_size,
                    device=self.config.device,
                    compute_type=self.config.compute_type,
                )
                self._backend_kind = "faster_whisper"
                return self._model, self._backend_kind
            except ImportError:
                pass

            try:
                oai_whisper = importlib.import_module("whisper")
                self._model = oai_whisper.load_model(
                    self.config.model_size,
                    device=self.config.device,
                )
                self._backend_kind = "openai_whisper"
                return self._model, self._backend_kind
            except ImportError as exc:
                raise STTProviderError(
                    "Local OpenWhisper runtime is not installed. Install `faster-whisper` "
                    "or `openai-whisper` (and set MOCK_MODE=true for offline tests).",
                    provider_name=self.provider_name,
                    details={
                        "model_size": self.config.model_size,
                        "device": self.config.device,
                        "compute_type": self.config.compute_type,
                    },
                    original_exception=exc,
                ) from exc

    def warmup(self) -> bool:
        """Public thread-safe warmup to pre-load Whisper model weights once in memory."""
        model, _kind = self._ensure_model()
        return model is not None

    def _run_model_inference(
        self,
        audio_samples: Any,
        language: str,
    ) -> Iterable[Dict[str, Any]]:
        """Dispatch audio array to either `faster-whisper` or `openai-whisper` model API."""
        model, kind = self._ensure_model()

        if kind == "openai_whisper" or (kind == "custom" and hasattr(model, "transcribe") and not hasattr(model, "model")):
            # Peek whether model returns OpenAI-whisper style dict vs faster-whisper tuple
            result = model.transcribe(
                audio_samples,
                language=language,
                fp16=False if self.config.device == "cpu" else True,
            )
            if isinstance(result, tuple):
                raw_segments, _info = result
                return self._normalize_raw_segments(raw_segments)
            if isinstance(result, dict):
                raw_segments = result.get("segments")
                if raw_segments:
                    return self._normalize_raw_segments(raw_segments)
                full_text = str(result.get("text") or "").strip()
                if full_text:
                    return [{"text": full_text, "start": 0.0, "end": 0.5}]
                return []

        raw_segments, _info = model.transcribe(
            audio_samples,
            language=language,
            beam_size=self.config.beam_size,
            vad_filter=self.config.vad_filter,
        )
        return self._normalize_raw_segments(raw_segments)

    @staticmethod
    def _normalize_raw_segments(raw_segments: Iterable[Any]) -> List[Dict[str, Any]]:
        """Convert object or dict Whisper segments into uniform dicts."""
        normalized: List[Dict[str, Any]] = []
        for seg in raw_segments:
            if isinstance(seg, dict):
                normalized.append(seg)
            else:
                normalized.append(
                    {
                        "text": getattr(seg, "text", ""),
                        "start": getattr(seg, "start", 0.0),
                        "end": getattr(seg, "end", 0.0),
                        "avg_logprob": getattr(seg, "avg_logprob", None),
                        "no_speech_prob": getattr(seg, "no_speech_prob", None),
                        "confidence": getattr(seg, "confidence", None),
                    }
                )
        return normalized

    def transcribe(
        self,
        audio_data: bytes,
        phrase_index: int = 0,
        start_time_offset: float = 0.0,
        mime_type: Optional[str] = None,
        source_sample_rate: int = 16000,
        channels: int = 1,
        language: Optional[str] = None,
    ) -> List[TranscriptSegment]:
        """Decode, normalize via `AudioPreprocessor`, and transcribe bytes in memory."""
        _ = phrase_index  # Kept for signature parity with FakeTranscriberService
        if not audio_data:
            return []

        resolved_lang = (language or self.config.language or "en").strip() or "en"
        base_time = max(0.0, float(start_time_offset or 0.0))

        try:
            pcm_bytes, decoded_sr, decoded_ch = decode_audio_to_pcm_in_memory(
                audio_data,
                mime_type=mime_type,
                source_sample_rate=source_sample_rate,
                channels=channels,
            )
            if not pcm_bytes:
                return []

            frame_bytes = 2 * max(1, decoded_ch)
            aligned_len = (len(pcm_bytes) // frame_bytes) * frame_bytes
            if aligned_len == 0:
                return []
            pcm_bytes = pcm_bytes[:aligned_len]

            normalized_pcm = self.preprocessor.process(
                pcm_bytes,
                source_sample_rate=decoded_sr,
                channels=decoded_ch,
            )
            if not normalized_pcm or _is_silence_pcm(normalized_pcm):
                return []

            samples = pcm_s16le_to_float32_samples(normalized_pcm)
            raw_segments = self._run_model_inference(samples, language=resolved_lang)
        except STTError:
            raise
        except AudioPreprocessError as exc:
            raise normalize_stt_exception(exc, provider_name=self.provider_name) from exc
        except Exception as exc:
            _logger.warning("Local Whisper inference failed (%s)", type(exc).__name__)
            raise normalize_stt_exception(exc, provider_name=self.provider_name) from exc

        results: List[TranscriptSegment] = []
        for idx, seg_data in enumerate(raw_segments):
            text = str(seg_data.get("text") or "").strip()
            if not text:
                continue

            raw_start = max(0.0, float(seg_data.get("start") or 0.0))
            raw_end = max(raw_start, float(seg_data.get("end") or (raw_start + 0.5)))
            t_start = round(base_time + raw_start, 3)
            t_end = round(base_time + raw_end, 3)

            confidence = calibrate_whisper_confidence(
                raw_confidence=seg_data.get("confidence"),
                avg_logprob=seg_data.get("avg_logprob"),
                no_speech_prob=seg_data.get("no_speech_prob"),
            )

            results.append(
                TranscriptSegment(
                    id=f"lw-{self.config.model_size}-{idx}-{int(t_start * 1000)}",
                    text=text,
                    confidence=confidence,
                    start_time=t_start,
                    end_time=t_end,
                    is_final=True,
                    language=resolved_lang,
                )
            )

        return results

    def transcribe_to_events(
        self,
        audio_data: bytes,
        session_id: str,
        correlation_id: Optional[str] = None,
        start_time_offset: float = 0.0,
        mime_type: Optional[str] = None,
        source_sample_rate: int = 16000,
        channels: int = 1,
        language: Optional[str] = None,
    ) -> List[TranscriptEvent]:
        """Transcribe audio bytes directly into standard `TranscriptEvent` envelopes."""
        segments = self.transcribe(
            audio_data,
            start_time_offset=start_time_offset,
            mime_type=mime_type,
            source_sample_rate=source_sample_rate,
            channels=channels,
            language=language,
        )
        return [
            TranscriptEvent(
                event_type="transcript.final",
                session_id=session_id,
                correlation_id=correlation_id,
                segment=segment,
                is_fallback=False,
                details={
                    "provider": self.provider_name,
                    "model_size": self.config.model_size,
                    "device": self.config.device,
                    "compute_type": self.config.compute_type,
                },
            )
            for segment in segments
        ]


def create_transcriber_service(
    config: Optional[LocalWhisperConfig] = None,
    default_language: str = "en",
) -> Any:
    """Resolve active STT transcriber from env configuration.

    Keeps `MOCK_MODE=true` and CI deterministic using `FakeTranscriberService` unless
    explicitly overridden with `STT_PROVIDER=local_whisper` or `MOCK_MODE=false`.
    """
    cfg = config or LocalWhisperConfig.from_env()
    if cfg.stt_provider == "mock":
        return FakeTranscriberService(default_language=default_language)
    if cfg.stt_provider == "local_whisper":
        return LocalOpenWhisperTranscriber(config=cfg)
    if cfg.mock_mode:
        return FakeTranscriberService(default_language=default_language)
    if cfg.stt_provider == "auto":
        return LocalOpenWhisperTranscriber(config=cfg)
    return FakeTranscriberService(default_language=default_language)

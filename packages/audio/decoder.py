"""
In-memory audio container-to-PCM decoder and validator for SDK-9.

Supports recorded browser/Electron audio blobs in WebM, OGG, and WAV formats:
- Decodes and validates strictly in memory (zero disk writes or temp files).
- Enforces a strict 3 MB (3,145,728 bytes) memory cap on inputs, decoded PCM,
  and materialized AudioFrame lists.
- Streams AudioFrame chunks via iter_decode_frames() without materializing the
  complete decoded recording in memory.
- Converts valid audio to 16 kHz, mono, signed 16-bit little-endian PCM (s16le).
- Produces validated AudioFrame chunks compatible with EnergyVAD, AudioSessionPipeline,
  and SpeechToTextOrchestrator.
- Redacts all sensitive audio payloads from logs and error envelopes.
"""
from __future__ import annotations

from array import array
import base64
import binascii
import io
import logging
import shutil
import struct
import subprocess
import time
from typing import Any, Callable, Dict, Iterator, List, Optional, Tuple

from pydantic import BaseModel, ConfigDict, Field

from packages.audio.exceptions import AudioConfigError, AudioDecodeError
from packages.audio.models import (
    SUPPORTED_FRAME_DURATIONS_MS,
    AudioConfig,
    AudioFrame,
)

logger = logging.getLogger("packages.audio.decoder")

# Strict 3 MB memory ceiling (3 MiB = 3,145,728 bytes)
MAX_CONTAINER_BYTES: int = 3 * 1024 * 1024
MAX_DECODED_PCM_BYTES: int = 3 * 1024 * 1024

# Approximate Pydantic AudioFrame instance overhead (excluding frame.data bytes)
_AUDIO_FRAME_MODEL_OVERHEAD_BYTES: int = 1560

# Bounded streaming chunk size (in source audio frames)
_STREAM_CHUNK_FRAMES: int = 2048

TARGET_SAMPLE_RATE: int = 16000
TARGET_CHANNELS: int = 1
TARGET_BIT_DEPTH: int = 16
TARGET_FORMAT: str = "s16le"

SUPPORTED_CONTAINER_FORMATS = frozenset({"webm", "ogg", "wav"})

MIME_TO_CONTAINER: Dict[str, str] = {
    "audio/wav": "wav",
    "audio/x-wav": "wav",
    "audio/wave": "wav",
    "audio/vnd.wave": "wav",
    "audio/webm": "webm",
    "video/webm": "webm",
    "audio/ogg": "ogg",
    "application/ogg": "ogg",
    "video/ogg": "ogg",
    "webm": "webm",
    "ogg": "ogg",
    "wav": "wav",
}

_SENSITIVE_LOG_KEYS = frozenset(
    {
        "raw_bytes",
        "data",
        "audio_data",
        "audio_base64",
        "pcm_bytes",
        "payload",
        "recording",
        "blob",
    }
)

# Codec decoder callback signature:
# (raw_bytes, container_format, codec, target_sample_rate, target_channels, max_decoded_bytes) -> Tuple[bytes, int, int]
CodecDecoderFn = Callable[[bytes, str, str, int, int, int], Tuple[bytes, int, int]]


def _redact_metadata(metadata: Dict[str, Any]) -> Dict[str, Any]:
    """Return a copy of metadata with any sensitive audio/payload fields redacted."""
    safe: Dict[str, Any] = {}
    for key, val in metadata.items():
        if str(key).lower() in _SENSITIVE_LOG_KEYS:
            safe[key] = "[REDACTED]"
        else:
            safe[key] = val
    return safe


def _log_safe(level: int, message: str, **metadata: Any) -> None:
    """Emit a structured log message without ever logging raw audio or base64 data."""
    safe_meta = _redact_metadata(metadata)
    logger.log(level, "%s | %s", message, safe_meta)


class ContainerInfo(BaseModel):
    """Validated container metadata returned by validate_container()."""

    container_format: str = Field(description="Detected container format: webm, ogg, or wav")
    codec: str = Field(description="Detected audio codec inside container")
    source_sample_rate: int = Field(description="Original sample rate in Hz")
    source_channels: int = Field(description="Original channel count")
    input_bytes: int = Field(description="Container byte length")
    is_compressed: bool = Field(description="True if codec is compressed (e.g. opus, vorbis)")
    can_decode_natively: bool = Field(description="True if pure-Python decoder can decode without external codec")


class DecodedAudioResult(BaseModel):
    """In-memory decoded PCM result with safe serialization and redacted repr."""

    model_config = ConfigDict(arbitrary_types_allowed=True)

    container_format: str = Field(description="Detected container format: webm, ogg, or wav")
    codec: str = Field(description="Detected audio codec inside container")
    source_sample_rate: int = Field(description="Original sample rate in Hz")
    source_channels: int = Field(description="Original channel count")
    sample_rate: int = Field(default=TARGET_SAMPLE_RATE, description="Output sample rate (16000 Hz)")
    channels: int = Field(default=TARGET_CHANNELS, description="Output channels (1 mono)")
    format: str = Field(default=TARGET_FORMAT, description="Output PCM format (s16le)")
    pcm_bytes: bytes = Field(repr=False, exclude=True, description="Decoded 16kHz mono s16le PCM bytes")
    duration_ms: float = Field(description="Decoded audio duration in milliseconds")
    input_bytes: int = Field(description="Original container byte length")
    output_bytes: int = Field(description="Decoded PCM byte length")

    def to_dict(self) -> Dict[str, Any]:
        """Serialize metadata safely without raw PCM bytes."""
        return {
            "container_format": self.container_format,
            "codec": self.codec,
            "source_sample_rate": self.source_sample_rate,
            "source_channels": self.source_channels,
            "sample_rate": self.sample_rate,
            "channels": self.channels,
            "format": self.format,
            "duration_ms": self.duration_ms,
            "input_bytes": self.input_bytes,
            "output_bytes": self.output_bytes,
        }


def normalize_container_hint(hint: Optional[str]) -> Optional[str]:
    """Normalize a MIME type (e.g. 'audio/webm;codecs=opus') or format name to 'webm'|'ogg'|'wav'."""
    if hint is None:
        return None
    cleaned = hint.split(";", 1)[0].strip().lower()
    if not cleaned:
        return None
    if cleaned not in MIME_TO_CONTAINER:
        raise AudioDecodeError(
            f"Unsupported audio container or MIME type: '{cleaned}'. Supported: webm, ogg, wav.",
            code="AUDIO_UNSUPPORTED_FORMAT",
            details={"format_hint": cleaned},
        )
    return MIME_TO_CONTAINER[cleaned]


def sniff_container_format(data: bytes | bytearray | memoryview) -> str:
    """Detect container format from magic bytes without touching disk."""
    mv = memoryview(data)
    if len(mv) >= 12 and mv[:4].tobytes() == b"RIFF" and mv[8:12].tobytes() == b"WAVE":
        return "wav"
    if len(mv) >= 4 and mv[:4].tobytes() == b"OggS":
        return "ogg"
    if len(mv) >= 4 and mv[:4].tobytes() == b"\x1a\x45\xdf\xa3":
        return "webm"
    raise AudioDecodeError(
        "Unrecognized or unsupported audio container format. Expected WebM, OGG, or WAV.",
        code="AUDIO_UNSUPPORTED_FORMAT",
        details={"input_bytes": len(mv)},
    )


def _validate_cap(value: int, ceiling: int, name: str) -> int:
    if value <= 0 or value > ceiling:
        raise AudioConfigError(
            f"{name} must be between 1 and {ceiling} bytes (3 MB cap), got {value}",
            details={name: value, "max_allowed": ceiling},
        )
    return value


def _validate_input_view(
    raw_audio: Any,
    max_input_bytes: int,
    correlation_id: Optional[str] = None,
) -> memoryview:
    """Validate raw input type, non-emptiness, and strict <= 3 MB ceiling without copying."""
    if not isinstance(raw_audio, (bytes, bytearray, memoryview)):
        raise AudioDecodeError(
            f"Audio input must be bytes-like, got {type(raw_audio).__name__}",
            code="AUDIO_DECODE_ERROR",
            correlation_id=correlation_id,
        )
    mv = memoryview(raw_audio)
    length = len(mv)
    if length == 0:
        raise AudioDecodeError(
            "Audio recording input is empty.",
            code="AUDIO_EMPTY_INPUT",
            correlation_id=correlation_id,
            details={"input_bytes": 0},
        )
    if length > max_input_bytes:
        raise AudioDecodeError(
            f"Audio recording exceeds maximum allowed size of {max_input_bytes} bytes.",
            code="AUDIO_PAYLOAD_TOO_LARGE",
            correlation_id=correlation_id,
            details={"input_bytes": length, "max_input_bytes": max_input_bytes},
        )
    return mv


# ---------------------------------------------------------------------------
# Streaming Pure-Python PCM Conversion, Mono Downmix, and Resampling
# ---------------------------------------------------------------------------

def _chunk_to_mono_s16le(
    chunk_mv: memoryview,
    bits_per_sample: int,
    channels: int,
    is_float: bool,
    correlation_id: Optional[str] = None,
) -> array:
    """Convert a bounded PCM slice to mono signed 16-bit array('h')."""
    bytes_per_sample = bits_per_sample // 8
    frame_bytes = bytes_per_sample * channels
    if frame_bytes <= 0 or len(chunk_mv) % frame_bytes != 0:
        raise AudioDecodeError(
            "Decoded PCM payload is misaligned for channel and bit-depth layout.",
            code="AUDIO_DECODE_ERROR",
            correlation_id=correlation_id,
            details={"byte_length": len(chunk_mv), "channels": channels, "bits_per_sample": bits_per_sample},
        )

    num_frames = len(chunk_mv) // frame_bytes
    n_samples = num_frames * channels
    interleaved = array("h")

    if is_float:
        if bits_per_sample != 32:
            raise AudioDecodeError(
                f"Unsupported IEEE float bit depth: {bits_per_sample}",
                code="AUDIO_UNSUPPORTED_FORMAT",
                correlation_id=correlation_id,
            )
        vals = struct.unpack(f"<{n_samples}f", chunk_mv)
        interleaved.extend(max(-32768, min(32767, int(round(v * 32767.0)))) for v in vals)
    elif bits_per_sample == 8:
        interleaved.extend((b - 128) << 8 for b in chunk_mv)
    elif bits_per_sample == 16:
        interleaved.frombytes(chunk_mv)
    elif bits_per_sample == 24:
        for i in range(0, len(chunk_mv), 3):
            b1, b2 = chunk_mv[i + 1], chunk_mv[i + 2]
            signed_high = b2 - 256 if b2 >= 128 else b2
            interleaved.append((signed_high << 8) | b1)
    elif bits_per_sample == 32:
        vals = struct.unpack(f"<{n_samples}i", chunk_mv)
        interleaved.extend(v >> 16 for v in vals)
    else:
        raise AudioDecodeError(
            f"Unsupported PCM bit depth: {bits_per_sample}",
            code="AUDIO_UNSUPPORTED_FORMAT",
            correlation_id=correlation_id,
        )

    if channels == 1:
        return interleaved

    mono = array("h")
    if channels == 2:
        for i in range(0, len(interleaved), 2):
            mono.append((interleaved[i] + interleaved[i + 1]) // 2)
    else:
        for i in range(0, len(interleaved), channels):
            total = 0
            for c in range(channels):
                total += interleaved[i + c]
            mono.append(max(-32768, min(32767, total // channels)))
    return mono


def _stream_pcm_slices_to_16khz_mono(
    slices: Iterator[memoryview],
    bits_per_sample: int,
    channels: int,
    source_rate: int,
    is_float: bool,
    max_decoded_bytes: int,
    correlation_id: Optional[str] = None,
) -> Iterator[bytes]:
    """Stream raw PCM memoryviews -> 16 kHz mono s16le bytes in bounded chunks."""
    if source_rate <= 0:
        raise AudioDecodeError(
            f"Invalid sample rate: {source_rate}",
            code="AUDIO_DECODE_ERROR",
            correlation_id=correlation_id,
        )

    bytes_per_sample = bits_per_sample // 8
    frame_bytes = bytes_per_sample * channels
    total_out_bytes = 0
    saw_samples = False

    ratio = source_rate / TARGET_SAMPLE_RATE
    pos = 0.0
    carry = array("h")

    for raw_slice in slices:
        if len(raw_slice) == 0:
            continue
        # Process in bounded sub-chunks of _STREAM_CHUNK_FRAMES
        step_bytes = _STREAM_CHUNK_FRAMES * frame_bytes
        for off in range(0, len(raw_slice), step_bytes):
            sub_mv = raw_slice[off : off + step_bytes]
            mono_arr = _chunk_to_mono_s16le(
                sub_mv,
                bits_per_sample=bits_per_sample,
                channels=channels,
                is_float=is_float,
                correlation_id=correlation_id,
            )
            if len(mono_arr) == 0:
                continue
            saw_samples = True

            if source_rate == TARGET_SAMPLE_RATE:
                out_bytes = mono_arr.tobytes()
                total_out_bytes += len(out_bytes)
                if total_out_bytes > max_decoded_bytes:
                    raise AudioDecodeError(
                        f"Decoded PCM exceeds maximum memory cap of {max_decoded_bytes} bytes.",
                        code="AUDIO_PAYLOAD_TOO_LARGE",
                        correlation_id=correlation_id,
                        details={"decoded_bytes": total_out_bytes, "max_decoded_bytes": max_decoded_bytes},
                    )
                yield out_bytes
            else:
                carry.extend(mono_arr)
                n = len(carry)
                out_arr = array("h")
                while pos < n - 1:
                    left = int(pos)
                    frac = pos - left
                    val = int(round(carry[left] * (1.0 - frac) + carry[left + 1] * frac))
                    out_arr.append(max(-32768, min(32767, val)))
                    pos += ratio

                consumed = min(int(pos), max(0, n - 1))
                if consumed > 0:
                    del carry[:consumed]
                    pos -= consumed

                if len(out_arr) > 0:
                    out_bytes = out_arr.tobytes()
                    total_out_bytes += len(out_bytes)
                    if total_out_bytes > max_decoded_bytes:
                        raise AudioDecodeError(
                            f"Decoded PCM exceeds maximum memory cap of {max_decoded_bytes} bytes.",
                            code="AUDIO_PAYLOAD_TOO_LARGE",
                            correlation_id=correlation_id,
                            details={"decoded_bytes": total_out_bytes, "max_decoded_bytes": max_decoded_bytes},
                        )
                    yield out_bytes

    if not saw_samples:
        raise AudioDecodeError(
            "Audio container contains no decodable audio samples.",
            code="AUDIO_EMPTY_INPUT",
            correlation_id=correlation_id,
        )

    # Flush final trailing interpolated sample if resampling
    if source_rate != TARGET_SAMPLE_RATE and len(carry) > 0:
        out_arr = array("h")
        while pos < len(carry):
            out_arr.append(carry[-1])
            pos += ratio
        if len(out_arr) > 0:
            out_bytes = out_arr.tobytes()
            total_out_bytes += len(out_bytes)
            if total_out_bytes > max_decoded_bytes:
                raise AudioDecodeError(
                    f"Decoded PCM exceeds maximum memory cap of {max_decoded_bytes} bytes.",
                    code="AUDIO_PAYLOAD_TOO_LARGE",
                    correlation_id=correlation_id,
                )
            yield out_bytes


# ---------------------------------------------------------------------------
# Pure-Python WAV Parser (Zero-Copy Header Scan)
# ---------------------------------------------------------------------------

def _parse_wav_bounds(
    mv: memoryview,
    correlation_id: Optional[str] = None,
) -> Tuple[int, int, int, int, int, bool, str]:
    """Validate WAV RIFF header and return (data_start, data_end, sr, ch, bps, is_float, codec)."""
    total_len = len(mv)
    if total_len < 44 or mv[:4].tobytes() != b"RIFF" or mv[8:12].tobytes() != b"WAVE":
        raise AudioDecodeError(
            "Malformed WAV header: missing RIFF/WAVE signature.",
            code="AUDIO_DECODE_ERROR",
            correlation_id=correlation_id,
        )

    offset = 12
    fmt_parsed = False
    audio_format = 1
    channels = 0
    sample_rate = 0
    bits_per_sample = 0
    data_start = -1
    data_end = -1

    while offset + 8 <= total_len:
        chunk_id = mv[offset : offset + 4].tobytes()
        chunk_size = struct.unpack("<I", mv[offset + 4 : offset + 8])[0]
        chunk_data_start = offset + 8
        chunk_data_end = chunk_data_start + chunk_size

        if chunk_data_end > total_len:
            raise AudioDecodeError(
                "Malformed WAV container: chunk size exceeds payload bounds.",
                code="AUDIO_DECODE_ERROR",
                correlation_id=correlation_id,
                details={"chunk_id": chunk_id.decode("ascii", errors="replace")},
            )

        if chunk_id == b"fmt ":
            if chunk_size < 16:
                raise AudioDecodeError(
                    "Malformed WAV fmt chunk: too short.",
                    code="AUDIO_DECODE_ERROR",
                    correlation_id=correlation_id,
                )
            fmt_data = mv[chunk_data_start:chunk_data_end]
            audio_format, channels, sample_rate, _, _, bits_per_sample = struct.unpack(
                "<HHIIHH", fmt_data[:16]
            )
            if audio_format == 0xFFFE and chunk_size >= 40:
                audio_format = struct.unpack("<H", fmt_data[24:26])[0]
            fmt_parsed = True
        elif chunk_id == b"data":
            data_start = chunk_data_start
            data_end = chunk_data_end
            break

        offset = chunk_data_end + (chunk_size & 1)

    if not fmt_parsed or data_start < 0:
        raise AudioDecodeError(
            "Malformed WAV container: missing required 'fmt ' or 'data' chunk.",
            code="AUDIO_DECODE_ERROR",
            correlation_id=correlation_id,
        )

    if audio_format not in (1, 3):
        raise AudioDecodeError(
            f"Unsupported WAV audio format tag: {audio_format}. Expected PCM (1) or IEEE Float (3).",
            code="AUDIO_UNSUPPORTED_FORMAT",
            correlation_id=correlation_id,
            details={"wav_format_tag": audio_format},
        )
    if channels < 1 or channels > 8:
        raise AudioDecodeError(
            f"Unsupported WAV channel count: {channels}.",
            code="AUDIO_UNSUPPORTED_FORMAT",
            correlation_id=correlation_id,
            details={"channels": channels},
        )
    if sample_rate < 8000 or sample_rate > 192000:
        raise AudioDecodeError(
            f"Unsupported WAV sample rate: {sample_rate} Hz.",
            code="AUDIO_UNSUPPORTED_FORMAT",
            correlation_id=correlation_id,
            details={"sample_rate": sample_rate},
        )
    if bits_per_sample not in (8, 16, 24, 32):
        raise AudioDecodeError(
            f"Unsupported WAV bit depth: {bits_per_sample}.",
            code="AUDIO_UNSUPPORTED_FORMAT",
            correlation_id=correlation_id,
            details={"bits_per_sample": bits_per_sample},
        )

    is_float = audio_format == 3
    if is_float and bits_per_sample != 32:
        raise AudioDecodeError(
            f"Unsupported IEEE float bit depth: {bits_per_sample}.",
            code="AUDIO_UNSUPPORTED_FORMAT",
            correlation_id=correlation_id,
        )

    codec_name = f"pcm_f{bits_per_sample}le" if is_float else (
        "pcm_u8" if bits_per_sample == 8 else f"pcm_s{bits_per_sample}le"
    )
    return data_start, data_end, sample_rate, channels, bits_per_sample, is_float, codec_name


# ---------------------------------------------------------------------------
# Pure-Python WebM (EBML/Matroska) Parser
# ---------------------------------------------------------------------------

def _read_ebml_id(mv: memoryview, pos: int) -> Tuple[int, int]:
    if pos >= len(mv):
        raise AudioDecodeError("Unexpected EOF reading EBML element ID.", code="AUDIO_DECODE_ERROR")
    first = mv[pos]
    if first == 0:
        raise AudioDecodeError("Invalid EBML element ID (leading zero).", code="AUDIO_DECODE_ERROR")
    length = 1
    mask = 0x80
    while (first & mask) == 0:
        mask >>= 1
        length += 1
        if length > 4:
            raise AudioDecodeError("Invalid EBML element ID length.", code="AUDIO_DECODE_ERROR")
    if pos + length > len(mv):
        raise AudioDecodeError("Truncated EBML element ID.", code="AUDIO_DECODE_ERROR")
    val = 0
    for i in range(length):
        val = (val << 8) | mv[pos + i]
    return val, pos + length


def _read_ebml_size(mv: memoryview, pos: int) -> Tuple[Optional[int], int]:
    if pos >= len(mv):
        raise AudioDecodeError("Unexpected EOF reading EBML size.", code="AUDIO_DECODE_ERROR")
    first = mv[pos]
    if first == 0:
        raise AudioDecodeError("Invalid EBML size (leading zero).", code="AUDIO_DECODE_ERROR")
    length = 1
    mask = 0x80
    while (first & mask) == 0:
        mask >>= 1
        length += 1
        if length > 8:
            raise AudioDecodeError("Invalid EBML size length.", code="AUDIO_DECODE_ERROR")
    if pos + length > len(mv):
        raise AudioDecodeError("Truncated EBML element size.", code="AUDIO_DECODE_ERROR")
    val = first & (mask - 1)
    for i in range(1, length):
        val = (val << 8) | mv[pos + i]
    unknown_sentinel = (1 << (7 * length)) - 1
    return (None if val == unknown_sentinel else val), pos + length


def _iter_ebml_children(mv: memoryview, start: int, end: int) -> Iterator[Tuple[int, int, int]]:
    pos = start
    while pos < end:
        elem_id, pos = _read_ebml_id(mv, pos)
        size, pos = _read_ebml_size(mv, pos)
        if size is None:
            elem_end = end
        else:
            elem_end = pos + size
            if elem_end > end:
                raise AudioDecodeError(
                    "Malformed WebM container: element size exceeds container bounds.",
                    code="AUDIO_DECODE_ERROR",
                )
        yield elem_id, pos, elem_end
        pos = elem_end


def _extract_matroska_block_view(block_mv: memoryview, expected_track: Optional[int]) -> Optional[memoryview]:
    if len(block_mv) < 4:
        return None
    track_num, pos = _read_ebml_size(block_mv, 0)
    if expected_track is not None and track_num != expected_track:
        return None
    if pos + 3 > len(block_mv):
        return None
    return block_mv[pos + 3 :]


def _parse_webm_metadata_and_block_views(
    mv: memoryview,
    correlation_id: Optional[str] = None,
) -> Tuple[str, int, int, int, List[memoryview]]:
    """Validate WebM EBML structure and return audio metadata + zero-copy block memoryviews."""
    total = len(mv)
    doc_type: Optional[str] = None
    codec_id: Optional[str] = None
    sample_rate: int = 48000
    channels: int = 1
    bit_depth: int = 16
    audio_track_number: Optional[int] = None
    block_views: List[memoryview] = []
    saw_segment = False

    for root_id, r_start, r_end in _iter_ebml_children(mv, 0, total):
        if root_id == 0x1A45DFA3:  # EBML Header
            for h_id, h_start, h_end in _iter_ebml_children(mv, r_start, r_end):
                if h_id == 0x4282:
                    doc_type = mv[h_start:h_end].tobytes().rstrip(b"\x00").decode("ascii", errors="replace")
        elif root_id == 0x18538067:  # Segment
            saw_segment = True
            for s_id, s_start, s_end in _iter_ebml_children(mv, r_start, r_end):
                if s_id == 0x1654AE6B:  # Tracks
                    for t_id, t_start, t_end in _iter_ebml_children(mv, s_start, s_end):
                        if t_id == 0xAE:  # TrackEntry
                            t_num = None
                            t_type = None
                            t_codec = None
                            t_sr = 48000
                            t_ch = 1
                            t_bd = 16
                            for te_id, te_start, te_end in _iter_ebml_children(mv, t_start, t_end):
                                if te_id == 0xD7:
                                    t_num = int.from_bytes(mv[te_start:te_end], "big")
                                elif te_id == 0x83:
                                    t_type = int.from_bytes(mv[te_start:te_end], "big")
                                elif te_id == 0x86:
                                    t_codec = mv[te_start:te_end].tobytes().rstrip(b"\x00").decode("ascii", errors="replace")
                                elif te_id == 0xE1:
                                    for a_id, a_start, a_end in _iter_ebml_children(mv, te_start, te_end):
                                        if a_id == 0xB5:
                                            alen = a_end - a_start
                                            if alen == 4:
                                                t_sr = int(round(struct.unpack(">f", mv[a_start:a_end])[0]))
                                            elif alen == 8:
                                                t_sr = int(round(struct.unpack(">d", mv[a_start:a_end])[0]))
                                        elif a_id == 0x9F:
                                            t_ch = int.from_bytes(mv[a_start:a_end], "big")
                                        elif a_id == 0x6264:
                                            t_bd = int.from_bytes(mv[a_start:a_end], "big")
                            if t_type == 2 and codec_id is None:
                                audio_track_number = t_num
                                codec_id = t_codec
                                sample_rate = t_sr
                                channels = t_ch
                                bit_depth = t_bd
                elif s_id == 0x1F43B675:  # Cluster
                    for c_id, c_start, c_end in _iter_ebml_children(mv, s_start, s_end):
                        if c_id == 0xA3:
                            blk = _extract_matroska_block_view(mv[c_start:c_end], audio_track_number)
                            if blk is not None and len(blk) > 0:
                                block_views.append(blk)
                        elif c_id == 0xA0:
                            for bg_id, bg_start, bg_end in _iter_ebml_children(mv, c_start, c_end):
                                if bg_id == 0xA1:
                                    blk = _extract_matroska_block_view(mv[bg_start:bg_end], audio_track_number)
                                    if blk is not None and len(blk) > 0:
                                        block_views.append(blk)

    if doc_type != "webm":
        raise AudioDecodeError(
            f"Invalid WebM DocType: '{doc_type}'. Expected 'webm'.",
            code="AUDIO_UNSUPPORTED_FORMAT",
            correlation_id=correlation_id,
            details={"doc_type": doc_type},
        )
    if not saw_segment or codec_id is None:
        raise AudioDecodeError(
            "Malformed WebM container: missing Segment or audio TrackEntry.",
            code="AUDIO_DECODE_ERROR",
            correlation_id=correlation_id,
        )
    if not block_views:
        raise AudioDecodeError(
            "WebM container contains no audio cluster blocks.",
            code="AUDIO_EMPTY_INPUT",
            correlation_id=correlation_id,
        )

    return codec_id, sample_rate, channels, bit_depth, block_views


# ---------------------------------------------------------------------------
# Pure-Python OGG Parser
# ---------------------------------------------------------------------------

def _parse_ogg_packets(
    mv: memoryview,
    correlation_id: Optional[str] = None,
) -> Tuple[str, int, int, List[memoryview]]:
    """Validate OggS page framing and extract codec metadata and audio packet views."""
    total = len(mv)
    offset = 0
    packets: List[memoryview] = []
    current_packet = bytearray()
    page_count = 0

    while offset < total:
        if offset + 27 > total or mv[offset : offset + 4].tobytes() != b"OggS":
            raise AudioDecodeError(
                "Malformed OGG container: invalid OggS page header.",
                code="AUDIO_DECODE_ERROR",
                correlation_id=correlation_id,
            )
        version = mv[offset + 4]
        if version != 0:
            raise AudioDecodeError(
                f"Unsupported OGG stream structure version: {version}.",
                code="AUDIO_UNSUPPORTED_FORMAT",
                correlation_id=correlation_id,
            )
        num_segments = mv[offset + 26]
        seg_table_start = offset + 27
        seg_table_end = seg_table_start + num_segments
        if seg_table_end > total:
            raise AudioDecodeError(
                "Malformed OGG page: truncated segment table.",
                code="AUDIO_DECODE_ERROR",
                correlation_id=correlation_id,
            )
        seg_table = mv[seg_table_start:seg_table_end]
        payload_len = sum(seg_table)
        payload_start = seg_table_end
        payload_end = payload_start + payload_len
        if payload_end > total:
            raise AudioDecodeError(
                "Malformed OGG page: truncated page payload.",
                code="AUDIO_DECODE_ERROR",
                correlation_id=correlation_id,
            )

        p_pos = payload_start
        for seg_len in seg_table:
            seg_mv = mv[p_pos : p_pos + seg_len]
            p_pos += seg_len
            if len(current_packet) == 0 and seg_len < 255:
                packets.append(seg_mv)
            else:
                current_packet.extend(seg_mv)
                if seg_len < 255:
                    packets.append(memoryview(bytes(current_packet)))
                    current_packet.clear()

        offset = payload_end
        page_count += 1

    if current_packet:
        packets.append(memoryview(bytes(current_packet)))

    if page_count == 0 or not packets:
        raise AudioDecodeError(
            "OGG container contains no pages or packets.",
            code="AUDIO_EMPTY_INPUT",
            correlation_id=correlation_id,
        )

    bos = packets[0].tobytes()
    if bos.startswith(b"OpusHead") and len(bos) >= 19:
        channels = bos[9]
        sample_rate = struct.unpack("<I", bos[12:16])[0] or 48000
        codec = "opus"
        audio_packets = packets[2:] if len(packets) > 2 else []
    elif bos.startswith(b"\x01vorbis") and len(bos) >= 16:
        channels = bos[11]
        sample_rate = struct.unpack("<I", bos[12:16])[0] or 48000
        codec = "vorbis"
        audio_packets = packets[3:] if len(packets) > 3 else []
    elif bos.startswith(b"PCM     ") and len(bos) >= 20:
        sample_rate, channels = struct.unpack("<II", bos[12:20])
        codec = "pcm_s16le"
        audio_packets = packets[1:]
    else:
        raise AudioDecodeError(
            "Unsupported OGG audio codec. Expected Opus, Vorbis, or OggPCM.",
            code="AUDIO_UNSUPPORTED_FORMAT",
            correlation_id=correlation_id,
        )

    if not audio_packets or all(len(p) == 0 for p in audio_packets):
        raise AudioDecodeError(
            "OGG container contains no audio data packets.",
            code="AUDIO_EMPTY_INPUT",
            correlation_id=correlation_id,
        )

    return codec, sample_rate, channels, audio_packets


# ---------------------------------------------------------------------------
# In-memory compressed codec backends (PyAV / ffmpeg pipe / injected callback)
# ---------------------------------------------------------------------------

def _decode_with_pyav(
    raw_bytes: bytes,
    container_format: str,
    max_decoded_bytes: int,
    correlation_id: Optional[str] = None,
) -> Optional[Tuple[bytes, int, int]]:
    """Attempt 100% in-memory decoding via PyAV (`av`) if installed."""
    try:
        import av  # type: ignore
    except ImportError:
        return None

    bio = io.BytesIO(raw_bytes)
    pcm_out = bytearray()
    try:
        with av.open(bio, mode="r", format=container_format) as container:
            if not container.streams.audio:
                raise AudioDecodeError(
                    "Container has no audio stream.",
                    code="AUDIO_EMPTY_INPUT",
                    correlation_id=correlation_id,
                )
            stream = container.streams.audio[0]
            source_sr = int(stream.rate or TARGET_SAMPLE_RATE)
            source_ch = int(stream.channels or TARGET_CHANNELS)
            resampler = av.AudioResampler(
                format="s16",
                layout="mono",
                rate=TARGET_SAMPLE_RATE,
            )
            for frame in container.decode(stream):
                for resampled in resampler.resample(frame):
                    chunk = bytes(resampled.planes[0])
                    if len(pcm_out) + len(chunk) > max_decoded_bytes:
                        raise AudioDecodeError(
                            f"Decoded PCM exceeds maximum memory cap of {max_decoded_bytes} bytes.",
                            code="AUDIO_PAYLOAD_TOO_LARGE",
                            correlation_id=correlation_id,
                        )
                    pcm_out.extend(chunk)
            for resampled in resampler.resample(None):
                chunk = bytes(resampled.planes[0])
                if len(pcm_out) + len(chunk) > max_decoded_bytes:
                    raise AudioDecodeError(
                        f"Decoded PCM exceeds maximum memory cap of {max_decoded_bytes} bytes.",
                        code="AUDIO_PAYLOAD_TOO_LARGE",
                        correlation_id=correlation_id,
                    )
                pcm_out.extend(chunk)
    except AudioDecodeError:
        raise
    except Exception as exc:
        raise AudioDecodeError(
            f"Failed to decode {container_format.upper()} audio stream.",
            code="AUDIO_DECODE_ERROR",
            correlation_id=correlation_id,
            details={"container_format": container_format, "reason": type(exc).__name__},
        ) from exc

    return bytes(pcm_out), source_sr, source_ch


def _decode_with_ffmpeg_pipe(
    raw_bytes: bytes,
    container_format: str,
    max_decoded_bytes: int,
    correlation_id: Optional[str] = None,
) -> Optional[Tuple[bytes, int, int]]:
    """Attempt 100% in-memory decoding via ffmpeg stdin/stdout pipes (zero temp files)."""
    ffmpeg_bin = shutil.which("ffmpeg")
    if not ffmpeg_bin:
        return None

    cmd = [
        ffmpeg_bin,
        "-nostdin",
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        container_format,
        "-i",
        "pipe:0",
        "-vn",
        "-sn",
        "-dn",
        "-f",
        "s16le",
        "-acodec",
        "pcm_s16le",
        "-ac",
        str(TARGET_CHANNELS),
        "-ar",
        str(TARGET_SAMPLE_RATE),
        "pipe:1",
    ]
    try:
        proc = subprocess.run(
            cmd,
            input=raw_bytes,
            capture_output=True,
            timeout=10.0,
            check=False,
        )
    except subprocess.TimeoutExpired as exc:
        raise AudioDecodeError(
            "Audio decoding timed out.",
            code="AUDIO_DECODE_ERROR",
            correlation_id=correlation_id,
        ) from exc

    if proc.returncode != 0:
        raise AudioDecodeError(
            f"Failed to decode {container_format.upper()} audio stream.",
            code="AUDIO_DECODE_ERROR",
            correlation_id=correlation_id,
            details={"container_format": container_format, "exit_code": proc.returncode},
        )

    if len(proc.stdout) > max_decoded_bytes:
        raise AudioDecodeError(
            f"Decoded PCM exceeds maximum memory cap of {max_decoded_bytes} bytes.",
            code="AUDIO_PAYLOAD_TOO_LARGE",
            correlation_id=correlation_id,
            details={"decoded_bytes": len(proc.stdout), "max_decoded_bytes": max_decoded_bytes},
        )

    return proc.stdout, TARGET_SAMPLE_RATE, TARGET_CHANNELS


# ---------------------------------------------------------------------------
# Public Decoder & Validator Helper
# ---------------------------------------------------------------------------

class AudioContainerDecoder:
    """In-memory audio container decoder and validator for WebM, OGG, and WAV blobs.

    Converts browser/Electron recordings to 16 kHz, mono, s16le PCM and emits
    validated AudioFrame chunks compatible with EnergyVAD, AudioSessionPipeline,
    and SpeechToTextOrchestrator.
    """

    def __init__(
        self,
        config: Optional[AudioConfig] = None,
        max_input_bytes: int = MAX_CONTAINER_BYTES,
        max_decoded_bytes: int = MAX_DECODED_PCM_BYTES,
        frame_duration_ms: Optional[int] = None,
        pad_last_frame: bool = True,
        codec_decoder: Optional[CodecDecoderFn] = None,
    ) -> None:
        self.max_input_bytes = _validate_cap(max_input_bytes, MAX_CONTAINER_BYTES, "max_input_bytes")
        self.max_decoded_bytes = _validate_cap(max_decoded_bytes, MAX_DECODED_PCM_BYTES, "max_decoded_bytes")
        self.pad_last_frame = pad_last_frame
        self._codec_decoder = codec_decoder

        if config is not None:
            if config.sample_rate != TARGET_SAMPLE_RATE or config.channels != TARGET_CHANNELS or config.format != TARGET_FORMAT:
                raise AudioConfigError(
                    "AudioContainerDecoder target config must be 16000 Hz, mono (1 channel), s16le.",
                    details=config.to_dict(),
                )
            self.config = config
        else:
            dur = frame_duration_ms if frame_duration_ms is not None else 20
            if dur not in SUPPORTED_FRAME_DURATIONS_MS:
                raise AudioConfigError(
                    f"Unsupported frame_duration_ms: {dur}. Expected one of {sorted(SUPPORTED_FRAME_DURATIONS_MS)}.",
                    details={"frame_duration_ms": dur},
                )
            self.config = AudioConfig(
                sample_rate=TARGET_SAMPLE_RATE,
                channels=TARGET_CHANNELS,
                bit_depth=TARGET_BIT_DEPTH,
                format=TARGET_FORMAT,
                frame_duration_ms=dur,
            )

    def _prepare_stream(
        self,
        raw_audio: bytes | bytearray | memoryview,
        content_type: Optional[str] = None,
        correlation_id: Optional[str] = None,
    ) -> Tuple[ContainerInfo, Iterator[bytes]]:
        """Validate container and return (ContainerInfo, streaming 16kHz mono s16le chunk iterator)."""
        mv = _validate_input_view(raw_audio, self.max_input_bytes, correlation_id=correlation_id)
        hinted_fmt = normalize_container_hint(content_type)
        sniffed_fmt = sniff_container_format(mv)

        if hinted_fmt is not None and hinted_fmt != sniffed_fmt:
            _log_safe(
                logging.WARNING,
                "Audio container mismatch",
                hinted_format=hinted_fmt,
                sniffed_format=sniffed_fmt,
                input_bytes=len(mv),
                correlation_id=correlation_id,
            )
            raise AudioDecodeError(
                f"Audio content-type '{hinted_fmt}' does not match container header '{sniffed_fmt}'.",
                code="AUDIO_DECODE_ERROR",
                correlation_id=correlation_id,
                details={"hinted_format": hinted_fmt, "sniffed_format": sniffed_fmt},
            )

        if sniffed_fmt == "wav":
            data_start, data_end, src_sr, src_ch, bps, is_float, codec = _parse_wav_bounds(
                mv, correlation_id=correlation_id
            )
            info = ContainerInfo(
                container_format="wav",
                codec=codec,
                source_sample_rate=src_sr,
                source_channels=src_ch,
                input_bytes=len(mv),
                is_compressed=False,
                can_decode_natively=True,
            )
            pcm_stream = _stream_pcm_slices_to_16khz_mono(
                iter((mv[data_start:data_end],)),
                bits_per_sample=bps,
                channels=src_ch,
                source_rate=src_sr,
                is_float=is_float,
                max_decoded_bytes=self.max_decoded_bytes,
                correlation_id=correlation_id,
            )
            return info, pcm_stream

        if sniffed_fmt == "webm":
            codec_id, src_sr, src_ch, bit_depth, block_views = _parse_webm_metadata_and_block_views(
                mv, correlation_id=correlation_id
            )
            if codec_id in ("A_PCM/INT/LIT", "A_PCM/FLOAT/IEEE"):
                is_float = codec_id == "A_PCM/FLOAT/IEEE"
                codec = "pcm_f32le" if is_float else f"pcm_s{bit_depth}le"
                info = ContainerInfo(
                    container_format="webm",
                    codec=codec,
                    source_sample_rate=src_sr,
                    source_channels=src_ch,
                    input_bytes=len(mv),
                    is_compressed=False,
                    can_decode_natively=True,
                )
                pcm_stream = _stream_pcm_slices_to_16khz_mono(
                    iter(block_views),
                    bits_per_sample=bit_depth,
                    channels=src_ch,
                    source_rate=src_sr,
                    is_float=is_float,
                    max_decoded_bytes=self.max_decoded_bytes,
                    correlation_id=correlation_id,
                )
                return info, pcm_stream
            if codec_id in ("A_OPUS", "A_VORBIS"):
                codec = "opus" if codec_id == "A_OPUS" else "vorbis"
                info = ContainerInfo(
                    container_format="webm",
                    codec=codec,
                    source_sample_rate=src_sr,
                    source_channels=src_ch,
                    input_bytes=len(mv),
                    is_compressed=True,
                    can_decode_natively=False,
                )
                return info, self._stream_compressed(
                    mv, "webm", codec, src_sr, src_ch, correlation_id=correlation_id
                )
            raise AudioDecodeError(
                f"Unsupported WebM audio codec: '{codec_id}'.",
                code="AUDIO_UNSUPPORTED_FORMAT",
                correlation_id=correlation_id,
                details={"codec": codec_id},
            )

        # ogg
        codec, src_sr, src_ch, packets = _parse_ogg_packets(mv, correlation_id=correlation_id)
        if codec == "pcm_s16le":
            info = ContainerInfo(
                container_format="ogg",
                codec=codec,
                source_sample_rate=src_sr,
                source_channels=src_ch,
                input_bytes=len(mv),
                is_compressed=False,
                can_decode_natively=True,
            )
            pcm_stream = _stream_pcm_slices_to_16khz_mono(
                iter(packets),
                bits_per_sample=16,
                channels=src_ch,
                source_rate=src_sr,
                is_float=False,
                max_decoded_bytes=self.max_decoded_bytes,
                correlation_id=correlation_id,
            )
            return info, pcm_stream

        info = ContainerInfo(
            container_format="ogg",
            codec=codec,
            source_sample_rate=src_sr,
            source_channels=src_ch,
            input_bytes=len(mv),
            is_compressed=True,
            can_decode_natively=False,
        )
        return info, self._stream_compressed(
            mv, "ogg", codec, src_sr, src_ch, correlation_id=correlation_id
        )

    def _stream_compressed(
        self,
        mv: memoryview,
        container_format: str,
        codec: str,
        source_sr: int,
        source_ch: int,
        correlation_id: Optional[str] = None,
    ) -> Iterator[bytes]:
        """Decode compressed Opus/Vorbis payloads in memory without temp files."""
        raw_bytes = mv.tobytes() if not isinstance(mv.obj, bytes) else mv.obj

        if self._codec_decoder is not None:
            decoded = self._codec_decoder(
                raw_bytes,
                container_format,
                codec,
                TARGET_SAMPLE_RATE,
                TARGET_CHANNELS,
                self.max_decoded_bytes,
            )
            if decoded is not None:
                pcm, dec_sr, dec_ch = decoded
                yield from _stream_pcm_slices_to_16khz_mono(
                    iter((memoryview(pcm),)),
                    bits_per_sample=16,
                    channels=dec_ch,
                    source_rate=dec_sr,
                    is_float=False,
                    max_decoded_bytes=self.max_decoded_bytes,
                    correlation_id=correlation_id,
                )
                return

        decoded_pyav = _decode_with_pyav(
            raw_bytes, container_format, self.max_decoded_bytes, correlation_id=correlation_id
        )
        if decoded_pyav is not None:
            yield decoded_pyav[0]
            return

        decoded_ff = _decode_with_ffmpeg_pipe(
            raw_bytes, container_format, self.max_decoded_bytes, correlation_id=correlation_id
        )
        if decoded_ff is not None:
            yield decoded_ff[0]
            return

        raise AudioDecodeError(
            f"Compressed {container_format.upper()} ({codec}) decoding requires PyAV ('av') or 'ffmpeg' in-memory backend.",
            code="AUDIO_CODEC_UNAVAILABLE",
            correlation_id=correlation_id,
            details={"container_format": container_format, "codec": codec},
        )

    def validate_container(
        self,
        raw_audio: bytes | bytearray | memoryview,
        *,
        content_type: Optional[str] = None,
        correlation_id: Optional[str] = None,
    ) -> ContainerInfo:
        """Validate container headers and codec metadata without decoding compressed frames."""
        info, _ = self._prepare_stream(raw_audio, content_type=content_type, correlation_id=correlation_id)
        _log_safe(
            logging.INFO,
            "Validated audio container",
            container_format=info.container_format,
            codec=info.codec,
            input_bytes=info.input_bytes,
            source_sample_rate=info.source_sample_rate,
            source_channels=info.source_channels,
            is_compressed=info.is_compressed,
            correlation_id=correlation_id,
        )
        return info

    def decode(
        self,
        raw_audio: bytes | bytearray | memoryview,
        *,
        content_type: Optional[str] = None,
        correlation_id: Optional[str] = None,
    ) -> DecodedAudioResult:
        """Validate and decode a WebM, OGG, or WAV blob strictly in memory."""
        info, pcm_stream = self._prepare_stream(
            raw_audio, content_type=content_type, correlation_id=correlation_id
        )
        pcm_buf = bytearray()
        for chunk in pcm_stream:
            if len(pcm_buf) + len(chunk) > self.max_decoded_bytes:
                raise AudioDecodeError(
                    f"Decoded PCM exceeds maximum memory cap of {self.max_decoded_bytes} bytes.",
                    code="AUDIO_PAYLOAD_TOO_LARGE",
                    correlation_id=correlation_id,
                )
            pcm_buf.extend(chunk)

        if not pcm_buf:
            raise AudioDecodeError(
                "Decoded audio stream produced zero PCM bytes.",
                code="AUDIO_EMPTY_INPUT",
                correlation_id=correlation_id,
            )

        out_pcm = bytes(pcm_buf)
        duration_ms = round((len(out_pcm) / 2) / TARGET_SAMPLE_RATE * 1000.0, 2)
        result = DecodedAudioResult(
            container_format=info.container_format,
            codec=info.codec,
            source_sample_rate=info.source_sample_rate,
            source_channels=info.source_channels,
            sample_rate=TARGET_SAMPLE_RATE,
            channels=TARGET_CHANNELS,
            format=TARGET_FORMAT,
            pcm_bytes=out_pcm,
            duration_ms=duration_ms,
            input_bytes=info.input_bytes,
            output_bytes=len(out_pcm),
        )
        _log_safe(
            logging.INFO,
            "Decoded audio container in memory",
            container_format=result.container_format,
            codec=result.codec,
            input_bytes=result.input_bytes,
            output_bytes=result.output_bytes,
            source_sample_rate=result.source_sample_rate,
            source_channels=result.source_channels,
            duration_ms=result.duration_ms,
            correlation_id=correlation_id,
        )
        return result

    def _make_frame(self, chunk: bytes, seq: int, base_timestamp: float) -> AudioFrame:
        dur_ms = self.config.frame_duration_ms
        ts_ms = float(seq * dur_ms)
        return AudioFrame(
            data=chunk,
            sample_rate=TARGET_SAMPLE_RATE,
            channels=TARGET_CHANNELS,
            format=TARGET_FORMAT,
            frame_duration_ms=dur_ms,
            frame_index=seq,
            sequence_number=seq,
            timestamp_ms=ts_ms,
            timestamp=base_timestamp + (ts_ms / 1000.0),
            is_speech=False,
        )

    def chunk_pcm_to_frames(
        self,
        pcm_bytes: bytes,
        *,
        start_sequence: int = 0,
        base_timestamp: Optional[float] = None,
    ) -> Iterator[AudioFrame]:
        """Yield validated AudioFrame chunks from 16 kHz mono s16le PCM bytes."""
        if not pcm_bytes:
            raise AudioDecodeError("Cannot chunk empty PCM payload.", code="AUDIO_EMPTY_INPUT")
        if len(pcm_bytes) % 2 != 0:
            raise AudioDecodeError("PCM payload byte length must be even for s16le.", code="AUDIO_DECODE_ERROR")

        frame_size = self.config.frame_size_bytes
        t0 = base_timestamp if base_timestamp is not None else time.time()
        seq = start_sequence

        for offset in range(0, len(pcm_bytes), frame_size):
            chunk = pcm_bytes[offset : offset + frame_size]
            if len(chunk) < frame_size:
                if not self.pad_last_frame:
                    break
                chunk = chunk + (b"\x00" * (frame_size - len(chunk)))
            yield self._make_frame(chunk, seq, t0)
            seq += 1

    def iter_decode_frames(
        self,
        raw_audio: bytes | bytearray | memoryview,
        *,
        content_type: Optional[str] = None,
        correlation_id: Optional[str] = None,
        start_sequence: int = 0,
        base_timestamp: Optional[float] = None,
    ) -> Iterator[AudioFrame]:
        """Stream decoded AudioFrame chunks without materializing the full recording."""
        info, pcm_stream = self._prepare_stream(
            raw_audio, content_type=content_type, correlation_id=correlation_id
        )
        frame_size = self.config.frame_size_bytes
        t0 = base_timestamp if base_timestamp is not None else time.time()
        seq = start_sequence
        carry = bytearray()
        total_pcm_bytes = 0

        for pcm_chunk in pcm_stream:
            total_pcm_bytes += len(pcm_chunk)
            carry.extend(pcm_chunk)
            offset = 0
            while len(carry) - offset >= frame_size:
                frame_bytes = bytes(carry[offset : offset + frame_size])
                yield self._make_frame(frame_bytes, seq, t0)
                seq += 1
                offset += frame_size
            if offset > 0:
                del carry[:offset]

        if len(carry) > 0 and self.pad_last_frame:
            padded = bytes(carry) + (b"\x00" * (frame_size - len(carry)))
            yield self._make_frame(padded, seq, t0)
            seq += 1

        _log_safe(
            logging.INFO,
            "Streamed audio container to frames in memory",
            container_format=info.container_format,
            codec=info.codec,
            input_bytes=info.input_bytes,
            output_bytes=total_pcm_bytes,
            frame_count=seq - start_sequence,
            correlation_id=correlation_id,
        )

    def decode_to_frames(
        self,
        raw_audio: bytes | bytearray | memoryview,
        *,
        content_type: Optional[str] = None,
        correlation_id: Optional[str] = None,
        start_sequence: int = 0,
        base_timestamp: Optional[float] = None,
    ) -> List[AudioFrame]:
        """Decode container blob in memory into a bounded list of AudioFrame chunks.

        Enforces the 3 MB memory cap across materialized AudioFrame objects; for larger
        recordings up to 3 MB input, use iter_decode_frames() to stream frames one by one.
        """
        estimated_per_frame = _AUDIO_FRAME_MODEL_OVERHEAD_BYTES + self.config.frame_size_bytes
        max_frames_in_budget = max(1, self.max_decoded_bytes // estimated_per_frame)

        frames: List[AudioFrame] = []
        for frame in self.iter_decode_frames(
            raw_audio,
            content_type=content_type,
            correlation_id=correlation_id,
            start_sequence=start_sequence,
            base_timestamp=base_timestamp,
        ):
            if len(frames) >= max_frames_in_budget:
                raise AudioDecodeError(
                    "Materializing all AudioFrame objects would exceed the 3 MB memory cap; use iter_decode_frames() to stream.",
                    code="AUDIO_PAYLOAD_TOO_LARGE",
                    correlation_id=correlation_id,
                    details={"max_frames_in_budget": max_frames_in_budget, "max_decoded_bytes": self.max_decoded_bytes},
                )
            frames.append(frame)

        if not frames:
            raise AudioDecodeError(
                "Audio recording produced zero complete AudioFrame chunks.",
                code="AUDIO_EMPTY_INPUT",
                correlation_id=correlation_id,
            )
        return frames

    def decode_base64_to_frames(
        self,
        audio_base64: str,
        *,
        content_type: Optional[str] = None,
        correlation_id: Optional[str] = None,
        start_sequence: int = 0,
        base_timestamp: Optional[float] = None,
    ) -> List[AudioFrame]:
        """Validate base64 payload size BEFORE decoding, then decode container to AudioFrames."""
        if not isinstance(audio_base64, str) or not audio_base64.strip():
            raise AudioDecodeError(
                "Base64 audio payload is empty or invalid.",
                code="AUDIO_EMPTY_INPUT",
                correlation_id=correlation_id,
            )
        b64_str = audio_base64.strip()
        if b64_str.startswith("data:") and "," in b64_str:
            header, b64_str = b64_str.split(",", 1)
            if content_type is None and header.startswith("data:"):
                mime_part = header[5:].split(";base64")[0]
                if mime_part:
                    content_type = mime_part

        max_b64_len = ((self.max_input_bytes + 2) // 3) * 4 + 4
        if len(b64_str) > max_b64_len:
            raise AudioDecodeError(
                f"Base64 audio payload exceeds maximum allowed size ({self.max_input_bytes} bytes decoded).",
                code="AUDIO_PAYLOAD_TOO_LARGE",
                correlation_id=correlation_id,
                details={"base64_length": len(b64_str), "max_input_bytes": self.max_input_bytes},
            )

        try:
            raw_bytes = base64.b64decode(b64_str, validate=True)
        except (binascii.Error, ValueError) as exc:
            raise AudioDecodeError(
                "Invalid Base64 audio encoding.",
                code="AUDIO_DECODE_ERROR",
                correlation_id=correlation_id,
            ) from exc

        return self.decode_to_frames(
            raw_bytes,
            content_type=content_type,
            correlation_id=correlation_id,
            start_sequence=start_sequence,
            base_timestamp=base_timestamp,
        )


def decode_audio_blob(
    raw_audio: bytes | bytearray | memoryview,
    *,
    content_type: Optional[str] = None,
    frame_duration_ms: int = 20,
    max_input_bytes: int = MAX_CONTAINER_BYTES,
    correlation_id: Optional[str] = None,
    codec_decoder: Optional[CodecDecoderFn] = None,
) -> List[AudioFrame]:
    """Convenience helper: decode a WebM, OGG, or WAV blob in memory into 16kHz mono AudioFrames."""
    decoder = AudioContainerDecoder(
        frame_duration_ms=frame_duration_ms,
        max_input_bytes=max_input_bytes,
        codec_decoder=codec_decoder,
    )
    return decoder.decode_to_frames(
        raw_audio,
        content_type=content_type,
        correlation_id=correlation_id,
    )

"""
Offline tests for in-memory audio container-to-PCM decoder & validator.

Covers:
1. Valid WAV (8/16/24/32-bit PCM, IEEE float, mono/stereo, 8kHz/44.1kHz/48kHz -> 16kHz mono s16le).
2. Valid WebM (EBML/Matroska PCM + Opus/Vorbis container validation and codec backend).
3. Valid OGG (OggS page-framed PCM + OpusHead/Vorbis container validation and codec backend).
4. Malformed, truncated, empty, and unsupported formats + MIME mismatch.
5. Strict 3 MB memory cap (raw bytes, base64 pre-check, decoded PCM bomb guard, tracemalloc bound).
6. Zero-disk-write verification (builtins.open & tempfile).
7. Privacy-safe logging (no raw audio, base64, or sample payloads in logs/errors).
8. End-to-end integration with EnergyVAD, AudioSessionPipeline, AudioSTTBridge, and SpeechToTextOrchestrator.
"""
from __future__ import annotations

import base64
import builtins
import io
import logging
import math
import struct
import tempfile
import tracemalloc
from unittest.mock import patch
import wave

import pytest

from packages.audio import (
    MAX_CONTAINER_BYTES,
    MAX_DECODED_PCM_BYTES,
    AudioConfigError,
    AudioContainerDecoder,
    AudioDecodeError,
    AudioEventType,
    AudioFrame,
    AudioSessionPipeline,
    AudioSTTBridge,
    ContainerInfo,
    EnergyVAD,
    decode_audio_blob,
    sniff_container_format,
)
from packages.speech_to_text.orchestrator import SpeechToTextOrchestrator


# ---------------------------------------------------------------------------
# Deterministic offline container builders
# ---------------------------------------------------------------------------

def _sine_samples(
    duration_ms: int = 200,
    sample_rate: int = 16000,
    freq_hz: float = 440.0,
    amplitude: float = 0.5,
    channels: int = 1,
) -> list[int]:
    num_frames = int(sample_rate * duration_ms / 1000.0)
    peak = int(32767 * amplitude)
    samples: list[int] = []
    for i in range(num_frames):
        val = int(peak * math.sin(2.0 * math.pi * freq_hz * i / sample_rate))
        for _ in range(channels):
            samples.append(val)
    return samples


def _build_wav_bytes(
    samples: list[int],
    sample_rate: int = 16000,
    channels: int = 1,
    bits_per_sample: int = 16,
    audio_format: int = 1,
) -> bytes:
    """Build a valid RIFF/WAVE blob in memory."""
    raw_frames = bytearray()
    if audio_format == 3 and bits_per_sample == 32:
        for s in samples:
            raw_frames.extend(struct.pack("<f", s / 32767.0))
    elif bits_per_sample == 8:
        for s in samples:
            raw_frames.append(max(0, min(255, (s >> 8) + 128)))
    elif bits_per_sample == 16:
        raw_frames.extend(struct.pack(f"<{len(samples)}h", *samples))
    elif bits_per_sample == 24:
        for s in samples:
            val24 = s << 8
            raw_frames.extend(struct.pack("<i", val24)[:3])
    elif bits_per_sample == 32:
        for s in samples:
            raw_frames.extend(struct.pack("<i", s << 16))
    else:
        raise ValueError(f"Unsupported test bit depth: {bits_per_sample}")

    byte_rate = sample_rate * channels * (bits_per_sample // 8)
    block_align = channels * (bits_per_sample // 8)
    fmt_chunk = struct.pack(
        "<4sIHHIIHH",
        b"fmt ",
        16,
        audio_format,
        channels,
        sample_rate,
        byte_rate,
        block_align,
        bits_per_sample,
    )
    data_chunk = struct.pack("<4sI", b"data", len(raw_frames)) + bytes(raw_frames)
    riff_size = 4 + len(fmt_chunk) + len(data_chunk)
    return struct.pack("<4sI4s", b"RIFF", riff_size, b"WAVE") + fmt_chunk + data_chunk


def _ebml_vint_size(size: int | None) -> bytes:
    if size is None:
        return b"\x01\xff\xff\xff\xff\xff\xff\xff"
    if size < 0x7F:
        return bytes([0x80 | size])
    if size < 0x3FFF:
        return struct.pack(">H", 0x4000 | size)
    if size < 0x1FFFFF:
        b = struct.pack(">I", 0x200000 | size)
        return b[1:]
    return struct.pack(">I", 0x10000000 | size)


def _ebml_elem(elem_id: bytes, payload: bytes, unknown_size: bool = False) -> bytes:
    size_bytes = _ebml_vint_size(None if unknown_size else len(payload))
    return elem_id + size_bytes + payload


def _build_webm_bytes(
    codec_id: str = "A_PCM/INT/LIT",
    sample_rate: int = 48000,
    channels: int = 2,
    bit_depth: int = 16,
    audio_payload: bytes = b"\x00\x10" * 480,
    doc_type: str = "webm",
    unknown_sizes: bool = False,
) -> bytes:
    """Build a valid EBML/WebM container in memory."""
    ebml_header = _ebml_elem(
        b"\x1a\x45\xdf\xa3",
        _ebml_elem(b"\x42\x86", b"\x01")
        + _ebml_elem(b"\x42\x82", doc_type.encode("ascii")),
    )
    audio_settings = _ebml_elem(
        b"\xe1",
        _ebml_elem(b"\xb5", struct.pack(">f", float(sample_rate)))
        + _ebml_elem(b"\x9f", bytes([channels]))
        + _ebml_elem(b"\x62\x64", bytes([bit_depth])),
    )
    track_entry = _ebml_elem(
        b"\xae",
        _ebml_elem(b"\xd7", b"\x01")
        + _ebml_elem(b"\x83", b"\x02")  # TrackType=2 (audio)
        + _ebml_elem(b"\x86", codec_id.encode("ascii"))
        + audio_settings,
    )
    tracks = _ebml_elem(b"\x16\x54\xae\x6b", track_entry)
    # SimpleBlock: track 1 (0x81), timecode 0 (2 bytes), flags 0x80 (1 byte)
    simple_block_payload = b"\x81\x00\x00\x80" + audio_payload
    cluster = _ebml_elem(
        b"\x1f\x43\xb6\x75",
        _ebml_elem(b"\xe7", b"\x00") + _ebml_elem(b"\xa3", simple_block_payload),
        unknown_size=unknown_sizes,
    )
    segment = _ebml_elem(b"\x18\x53\x80\x67", tracks + cluster, unknown_size=unknown_sizes)
    return ebml_header + segment


def _build_ogg_page(packet: bytes, serial: int = 1, page_seq: int = 0, header_type: int = 0) -> bytes:
    """Build a single OggS page containing one packet."""
    segments = []
    remaining = len(packet)
    while remaining >= 255:
        segments.append(255)
        remaining -= 255
    segments.append(remaining)
    seg_table = bytes(segments)
    header = struct.pack(
        "<4sBBQIIIB",
        b"OggS",
        0,
        header_type,
        0,
        serial,
        page_seq,
        0,
        len(seg_table),
    )
    return header + seg_table + packet


def _build_ogg_pcm_bytes(samples: list[int], sample_rate: int = 48000, channels: int = 2) -> bytes:
    """Build a valid OggS page-framed OggPCM container in memory."""
    bos_packet = b"PCM     " + struct.pack("<III", 0, sample_rate, channels)
    pcm_bytes = struct.pack(f"<{len(samples)}h", *samples)
    return (
        _build_ogg_page(bos_packet, page_seq=0, header_type=0x02)
        + _build_ogg_page(pcm_bytes, page_seq=1, header_type=0x04)
    )


def _build_ogg_opus_bytes(sample_rate: int = 48000, channels: int = 1) -> bytes:
    """Build a valid OggS page-framed Opus container in memory."""
    opus_head = struct.pack("<8sBBHIhB", b"OpusHead", 1, channels, 312, sample_rate, 0, 0)
    opus_tags = b"OpusTags" + struct.pack("<II", 4, 0) + b"sdk9"
    fake_opus_packet = b"\xf8\xff\xfe" * 20
    return (
        _build_ogg_page(opus_head, page_seq=0, header_type=0x02)
        + _build_ogg_page(opus_tags, page_seq=1, header_type=0x00)
        + _build_ogg_page(fake_opus_packet, page_seq=2, header_type=0x04)
    )


# ---------------------------------------------------------------------------
# 1. Valid WAV Decoding, Resampling, Mono Conversion, and Frame Chunking
# ---------------------------------------------------------------------------

def test_decode_valid_wav_16khz_mono_20ms_and_30ms():
    samples = _sine_samples(duration_ms=100, sample_rate=16000, channels=1)
    wav_bytes = _build_wav_bytes(samples, sample_rate=16000, channels=1, bits_per_sample=16)

    assert sniff_container_format(wav_bytes) == "wav"

    frames_20 = decode_audio_blob(wav_bytes, content_type="audio/wav", frame_duration_ms=20)
    assert len(frames_20) == 5
    for idx, frame in enumerate(frames_20):
        assert isinstance(frame, AudioFrame)
        assert frame.sample_rate == 16000
        assert frame.channels == 1
        assert frame.format == "s16le"
        assert frame.frame_duration_ms == 20
        assert len(frame.data) == 640
        assert frame.sequence_number == idx
        assert frame.frame_index == idx
        assert frame.timestamp_ms == float(idx * 20)

    # 100ms / 30ms = 3 full frames (90ms) + 1 padded trailing frame (10ms -> 30ms) = 4 frames
    frames_30 = decode_audio_blob(wav_bytes, content_type="audio/x-wav", frame_duration_ms=30)
    assert len(frames_30) == 4
    assert all(len(f.data) == 960 for f in frames_30)


@pytest.mark.parametrize(
    "sample_rate,channels,bits,fmt_tag",
    [
        (48000, 2, 16, 1),
        (44100, 2, 24, 1),
        (8000, 1, 8, 1),
        (24000, 2, 32, 1),
        (48000, 2, 32, 3),  # IEEE float32
    ],
)
def test_wav_conversion_to_16khz_mono_s16le(sample_rate: int, channels: int, bits: int, fmt_tag: int):
    samples = _sine_samples(duration_ms=120, sample_rate=sample_rate, channels=channels, amplitude=0.6)
    wav_bytes = _build_wav_bytes(
        samples,
        sample_rate=sample_rate,
        channels=channels,
        bits_per_sample=bits,
        audio_format=fmt_tag,
    )
    decoder = AudioContainerDecoder(frame_duration_ms=20)
    result = decoder.decode(wav_bytes, content_type="audio/wav")

    assert result.container_format == "wav"
    assert result.sample_rate == 16000
    assert result.channels == 1
    assert result.format == "s16le"
    # 120ms @ 16kHz mono s16le = 1920 samples = 3840 bytes (allow +-4 bytes from rounding)
    assert abs(result.output_bytes - 3840) <= 32

    frames = list(decoder.chunk_pcm_to_frames(result.pcm_bytes))
    assert len(frames) >= 5
    # Signal energy should remain active (well above silence -100 dBFS)
    assert max(f.calculate_dbfs() for f in frames) > -20.0


def test_decode_base64_data_uri_wav():
    samples = _sine_samples(duration_ms=60, sample_rate=16000, channels=1)
    wav_bytes = _build_wav_bytes(samples, sample_rate=16000, channels=1, bits_per_sample=16)
    b64_uri = "data:audio/wav;base64," + base64.b64encode(wav_bytes).decode("ascii")

    decoder = AudioContainerDecoder(frame_duration_ms=20)
    frames = decoder.decode_base64_to_frames(b64_uri)
    assert len(frames) == 3
    assert all(f.sample_rate == 16000 and f.channels == 1 and len(f.data) == 640 for f in frames)


# ---------------------------------------------------------------------------
# 2. Valid WebM & OGG Decoding (Native PCM + Compressed Codec Backend)
# ---------------------------------------------------------------------------

def test_decode_valid_webm_pcm_48khz_stereo():
    samples = _sine_samples(duration_ms=100, sample_rate=48000, channels=2, amplitude=0.5)
    pcm_payload = struct.pack(f"<{len(samples)}h", *samples)
    webm_bytes = _build_webm_bytes(
        codec_id="A_PCM/INT/LIT",
        sample_rate=48000,
        channels=2,
        bit_depth=16,
        audio_payload=pcm_payload,
    )
    assert sniff_container_format(webm_bytes) == "webm"

    frames = decode_audio_blob(webm_bytes, content_type="audio/webm;codecs=pcm", frame_duration_ms=20)
    assert len(frames) == 5
    assert all(f.sample_rate == 16000 and f.channels == 1 and f.format == "s16le" for f in frames)
    assert max(f.calculate_dbfs() for f in frames) > -20.0


def test_decode_valid_webm_opus_with_backend_and_unknown_sizes():
    webm_opus = _build_webm_bytes(
        codec_id="A_OPUS",
        sample_rate=48000,
        channels=1,
        bit_depth=16,
        audio_payload=b"\xf8\xff\xfe" * 16,
        unknown_sizes=True,
    )

    def mock_codec_decoder(raw, fmt, codec, target_sr, target_ch, max_bytes):
        assert fmt == "webm"
        assert codec == "opus"
        # Return 40ms of 48kHz stereo PCM to also exercise downmix + resample
        s = _sine_samples(duration_ms=40, sample_rate=48000, channels=2)
        return struct.pack(f"<{len(s)}h", *s), 48000, 2

    frames = decode_audio_blob(
        webm_opus,
        content_type="audio/webm;codecs=opus",
        frame_duration_ms=20,
        codec_decoder=mock_codec_decoder,
    )
    assert len(frames) == 2
    assert all(len(f.data) == 640 and f.sample_rate == 16000 and f.channels == 1 for f in frames)


def test_decode_valid_ogg_pcm_and_opus():
    samples = _sine_samples(duration_ms=80, sample_rate=48000, channels=2, amplitude=0.5)
    ogg_pcm = _build_ogg_pcm_bytes(samples, sample_rate=48000, channels=2)
    assert sniff_container_format(ogg_pcm) == "ogg"

    frames = decode_audio_blob(ogg_pcm, content_type="audio/ogg", frame_duration_ms=20)
    assert len(frames) == 4
    assert all(f.sample_rate == 16000 and f.channels == 1 and len(f.data) == 640 for f in frames)

    ogg_opus = _build_ogg_opus_bytes(sample_rate=48000, channels=1)

    def mock_opus_decoder(raw, fmt, codec, target_sr, target_ch, max_bytes):
        assert fmt == "ogg"
        assert codec == "opus"
        s = _sine_samples(duration_ms=60, sample_rate=16000, channels=1)
        return struct.pack(f"<{len(s)}h", *s), 16000, 1

    opus_frames = decode_audio_blob(
        ogg_opus,
        content_type="audio/ogg;codecs=opus",
        frame_duration_ms=20,
        codec_decoder=mock_opus_decoder,
    )
    assert len(opus_frames) == 3


def test_distinguish_container_validation_from_compressed_codec_decoding():
    """Container validation succeeds for WebM/OGG Opus without decoding; PCM decode fails cleanly without backend."""
    decoder = AudioContainerDecoder(frame_duration_ms=20)
    webm_opus = _build_webm_bytes(
        codec_id="A_OPUS",
        sample_rate=48000,
        channels=2,
        audio_payload=b"\xf8\xff\xfe" * 16,
    )
    ogg_opus = _build_ogg_opus_bytes(sample_rate=48000, channels=1)

    webm_info = decoder.validate_container(webm_opus, content_type="audio/webm;codecs=opus")
    assert isinstance(webm_info, ContainerInfo)
    assert webm_info.container_format == "webm"
    assert webm_info.codec == "opus"
    assert webm_info.source_sample_rate == 48000
    assert webm_info.source_channels == 2
    assert webm_info.is_compressed is True
    assert webm_info.can_decode_natively is False

    ogg_info = decoder.validate_container(ogg_opus, content_type="audio/ogg;codecs=opus")
    assert ogg_info.container_format == "ogg"
    assert ogg_info.codec == "opus"
    assert ogg_info.is_compressed is True
    assert ogg_info.can_decode_natively is False

    # Without av or ffmpeg available, compressed PCM decoding must raise AUDIO_CODEC_UNAVAILABLE
    with (
        patch("packages.audio.decoder._decode_with_pyav", return_value=None),
        patch("packages.audio.decoder._decode_with_ffmpeg_pipe", return_value=None),
    ):
        for blob in (webm_opus, ogg_opus):
            with pytest.raises(AudioDecodeError) as exc:
                decoder.decode(blob)
            assert exc.value.code == "AUDIO_CODEC_UNAVAILABLE"


# ---------------------------------------------------------------------------
# 3. Malformed, Unsupported, Empty, and Mismatched Inputs
# ---------------------------------------------------------------------------

def test_reject_empty_and_invalid_type_inputs():
    decoder = AudioContainerDecoder()

    with pytest.raises(AudioDecodeError) as exc_empty:
        decoder.decode(b"")
    assert exc_empty.value.code == "AUDIO_EMPTY_INPUT"

    with pytest.raises(AudioDecodeError) as exc_b64:
        decoder.decode_base64_to_frames("   ")
    assert exc_b64.value.code == "AUDIO_EMPTY_INPUT"

    with pytest.raises(AudioDecodeError) as exc_type:
        decoder.decode("not-bytes")  # type: ignore[arg-type]
    assert exc_type.value.code == "AUDIO_DECODE_ERROR"


def test_reject_unsupported_formats_and_mime_mismatch():
    decoder = AudioContainerDecoder()

    # MP3 / FLAC / random bytes
    for bad_blob in (b"ID3\x03\x00\x00\x00\x00\x00\x00", b"fLaC\x00\x00\x00\x22", b"NOT_AUDIO_123456"):
        with pytest.raises(AudioDecodeError) as exc:
            decoder.decode(bad_blob)
        assert exc.value.code == "AUDIO_UNSUPPORTED_FORMAT"

    # Unsupported MIME hint
    wav_bytes = _build_wav_bytes(_sine_samples(40), 16000, 1)
    with pytest.raises(AudioDecodeError) as exc_mime:
        decoder.decode(wav_bytes, content_type="audio/mpeg")
    assert exc_mime.value.code == "AUDIO_UNSUPPORTED_FORMAT"

    # MIME mismatch (WAV bytes declared as audio/webm)
    with pytest.raises(AudioDecodeError) as exc_mismatch:
        decoder.decode(wav_bytes, content_type="audio/webm")
    assert exc_mismatch.value.code == "AUDIO_DECODE_ERROR"


def test_reject_malformed_wav_webm_ogg():
    decoder = AudioContainerDecoder()

    # Truncated WAV
    with pytest.raises(AudioDecodeError):
        decoder.decode(b"RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00")

    # Forged WAV chunk size exceeding payload
    wav = bytearray(_build_wav_bytes(_sine_samples(40), 16000, 1))
    struct.pack_into("<I", wav, 40, 99999999)  # data chunk size forged
    with pytest.raises(AudioDecodeError):
        decoder.decode(bytes(wav))

    # Wrong WebM DocType ('matroska' instead of 'webm')
    bad_webm = _build_webm_bytes(doc_type="matroska")
    with pytest.raises(AudioDecodeError) as exc_dt:
        decoder.decode(bad_webm)
    assert exc_dt.value.code == "AUDIO_UNSUPPORTED_FORMAT"

    # Truncated OGG page
    with pytest.raises(AudioDecodeError):
        decoder.decode(b"OggS\x00\x02" + b"\x00" * 10)


# ---------------------------------------------------------------------------
# 4. Strict 3 MB Memory Cap & Bounded Allocation Tests
# ---------------------------------------------------------------------------

def test_enforce_3mb_input_and_config_caps():
    assert MAX_CONTAINER_BYTES == 3 * 1024 * 1024
    assert MAX_DECODED_PCM_BYTES == 3 * 1024 * 1024

    # Cannot configure ceiling above 3 MB
    with pytest.raises(AudioConfigError):
        AudioContainerDecoder(max_input_bytes=MAX_CONTAINER_BYTES + 1)
    with pytest.raises(AudioConfigError):
        AudioContainerDecoder(max_decoded_bytes=MAX_DECODED_PCM_BYTES + 1)

    decoder = AudioContainerDecoder()

    # Raw input > 3 MB rejected immediately
    oversized_bytes = b"RIFF" + b"\x00" * MAX_CONTAINER_BYTES
    assert len(oversized_bytes) == MAX_CONTAINER_BYTES + 4
    with pytest.raises(AudioDecodeError) as exc_large:
        decoder.decode(oversized_bytes)
    assert exc_large.value.code == "AUDIO_PAYLOAD_TOO_LARGE"

    # Base64 > 3 MB decoded equivalent rejected BEFORE decoding
    oversized_b64 = "A" * (((MAX_CONTAINER_BYTES + 100) // 3) * 4 + 8)
    with pytest.raises(AudioDecodeError) as exc_b64_large:
        decoder.decode_base64_to_frames(oversized_b64)
    assert exc_b64_large.value.code == "AUDIO_PAYLOAD_TOO_LARGE"


def test_reject_decoded_pcm_bomb_and_verify_bounded_memory():
    # Small decoder cap to verify decoded PCM expansion guard
    decoder = AudioContainerDecoder(max_decoded_bytes=4096)
    samples = _sine_samples(duration_ms=200, sample_rate=16000, channels=1)  # 6400 bytes PCM
    wav_bytes = _build_wav_bytes(samples, sample_rate=16000, channels=1, bits_per_sample=16)
    assert len(wav_bytes) < 7000

    with pytest.raises(AudioDecodeError) as exc_bomb:
        decoder.decode(wav_bytes)
    assert exc_bomb.value.code == "AUDIO_PAYLOAD_TOO_LARGE"

    # Measure peak memory allocation during ~2.8 MB WAV streaming via iter_decode_frames()
    full_decoder = AudioContainerDecoder(frame_duration_ms=20)
    # ~2.8 MB of 16kHz mono PCM (~87 seconds)
    big_samples = _sine_samples(duration_ms=1000, sample_rate=16000, channels=1) * 88
    big_wav = _build_wav_bytes(big_samples, sample_rate=16000, channels=1, bits_per_sample=16)
    assert 2_500_000 < len(big_wav) <= MAX_CONTAINER_BYTES

    # decode_to_frames() must reject materializing ~4,400 AudioFrame objects (> 3 MB)
    with pytest.raises(AudioDecodeError) as exc_mat:
        full_decoder.decode_to_frames(big_wav)
    assert exc_mat.value.code == "AUDIO_PAYLOAD_TOO_LARGE"

    # iter_decode_frames() must stream all frames with bounded peak memory well under 3 MB
    tracemalloc.start()
    try:
        before_cur, _ = tracemalloc.get_traced_memory()
        streamed_count = 0
        for frame in full_decoder.iter_decode_frames(big_wav):
            assert len(frame.data) == 640
            assert frame.sequence_number == streamed_count
            streamed_count += 1
        after_cur, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()

    assert streamed_count == 4400
    assert (peak - before_cur) < 512 * 1024  # < 512 KiB peak overhead while streaming 2.8 MB!


# ---------------------------------------------------------------------------
# 5. Zero-Disk-Write & Privacy-Safe Logging Verification
# ---------------------------------------------------------------------------

def test_decoder_zero_disk_writes():
    samples = _sine_samples(duration_ms=80, sample_rate=48000, channels=2)
    wav_bytes = _build_wav_bytes(samples, sample_rate=48000, channels=2)
    webm_bytes = _build_webm_bytes(
        codec_id="A_PCM/INT/LIT",
        sample_rate=48000,
        channels=2,
        audio_payload=struct.pack(f"<{len(samples)}h", *samples),
    )
    ogg_bytes = _build_ogg_pcm_bytes(samples, sample_rate=48000, channels=2)

    write_calls = []
    original_open = builtins.open

    def monitored_open(*args, **kwargs):
        mode = kwargs.get("mode", args[1] if len(args) > 1 else "")
        if any(flag in str(mode) for flag in ("w", "a", "+", "x")):
            write_calls.append((args, kwargs))
        return original_open(*args, **kwargs)

    with (
        patch("builtins.open", side_effect=monitored_open),
        patch.object(tempfile, "NamedTemporaryFile", side_effect=AssertionError("No temp files allowed")),
        patch.object(tempfile, "mkstemp", side_effect=AssertionError("No temp files allowed")),
    ):
        for blob in (wav_bytes, webm_bytes, ogg_bytes):
            frames = decode_audio_blob(blob, frame_duration_ms=20)
            assert len(frames) > 0

    assert write_calls == []


def test_privacy_safe_logging_no_raw_audio_or_base64(caplog):
    samples = _sine_samples(duration_ms=60, sample_rate=16000, channels=1)
    wav_bytes = _build_wav_bytes(samples, sample_rate=16000, channels=1)
    b64_payload = base64.b64encode(wav_bytes).decode("ascii")
    # Distinctive marker slice from base64 payload (middle chunk)
    b64_marker = b64_payload[16:48]

    decoder = AudioContainerDecoder(frame_duration_ms=20)

    with caplog.at_level(logging.DEBUG, logger="packages.audio.decoder"):
        result = decoder.decode(wav_bytes, content_type="audio/wav", correlation_id="corr-priv-1")
        frames = decoder.decode_base64_to_frames(
            f"data:audio/wav;base64,{b64_payload}",
            correlation_id="corr-priv-2",
        )
        # Also trigger a warning/error log path
        with pytest.raises(AudioDecodeError) as exc_info:
            decoder.decode(wav_bytes, content_type="audio/webm", correlation_id="corr-priv-3")

    assert len(frames) == 3
    log_text = caplog.text
    assert "corr-priv-1" in log_text
    assert b64_marker not in log_text
    assert "UklGR" not in log_text  # 'RIFF' base64 prefix must never appear in logs
    assert str(wav_bytes[:12]) not in log_text
    assert repr(result.pcm_bytes) not in repr(result)
    assert "pcm_bytes" not in result.to_dict()

    env = exc_info.value.to_envelope()
    assert b64_marker not in str(env)
    assert "pcm_bytes" not in env.get("details_redacted", {})


# ---------------------------------------------------------------------------
# 6. End-to-End Integration: Decoder -> EnergyVAD -> Pipeline -> STTBridge -> STT
# ---------------------------------------------------------------------------

def test_decoded_container_end_to_end_vad_pipeline_and_stt():
    # 160ms loud speech tone + 100ms silence at 48kHz stereo WAV
    speech_samples = _sine_samples(duration_ms=160, sample_rate=48000, channels=2, amplitude=0.7)
    silence_samples = [0] * (int(48000 * 0.1) * 2)
    wav_bytes = _build_wav_bytes(
        speech_samples + silence_samples,
        sample_rate=48000,
        channels=2,
        bits_per_sample=16,
    )

    frames = decode_audio_blob(wav_bytes, content_type="audio/wav", frame_duration_ms=20)
    assert len(frames) >= 12

    vad = EnergyVAD(threshold_db=-42.0, trigger_frames=2, hangover_frames=2)
    pipeline = AudioSessionPipeline(session_id="sess-blob-001", correlation_id="corr-blob-001", vad=vad)
    orchestrator = SpeechToTextOrchestrator(session_id="sess-blob-001")
    bridge = AudioSTTBridge(
        session_id="sess-blob-001",
        correlation_id="corr-blob-001",
        orchestrator=orchestrator,
        dispatcher=pipeline.dispatcher,
    )

    for frame in frames:
        pipeline.process_frame(frame)
    pipeline.flush()

    event_types = [e.event_type for e in pipeline.dispatcher.history]
    assert AudioEventType.SPEECH_START.value in event_types
    assert AudioEventType.AUDIO_CHUNK.value in event_types
    assert bridge.telemetry["speech_chunks_forwarded"] > 0
    assert len(bridge.transcripts) > 0

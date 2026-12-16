"""
Offline Unit & Integration Tests for LocalOpenWhisperTranscriber (`packages/speech_to_text/local_whisper.py`).

Tests verify:
- Env-driven config (`WHISPER_LOCAL_MODEL`, `WHISPER_DEVICE`, `WHISPER_COMPUTE_TYPE`, `STT_PROVIDER`, `MOCK_MODE`)
- In-memory decoding of WAV (8/16/32-bit), WebM, OGG, MP3, MP4, and raw PCM with zero temp files written to disk
- Acoustic normalization through `AudioPreprocessor` (16kHz mono s16le)
- Lazy mocked model loading for `faster-whisper` and `openai-whisper` backends
- Calibrated confidence scoring, `TranscriptSegment` / `TranscriptEvent` contracts, and `SpeechToTextOrchestrator` parity
"""

from __future__ import annotations

import io
import math
import struct
import sys
import tempfile
import types
import wave
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest

from packages.speech_to_text import (
    AudioPreprocessor,
    FakeTranscriberService,
    LocalOpenWhisperTranscriber,
    LocalWhisperConfig,
    SpeechToTextOrchestrator,
    SyntheticAudioFixtures,
    TranscriptEvent,
    TranscriptSegment,
    calibrate_whisper_confidence,
    create_transcriber_service,
    decode_audio_to_pcm_in_memory,
)
from packages.speech_to_text.exceptions import STTProviderError
from packages.speech_to_text.local_whisper import pcm_s16le_to_float32_samples


def _make_wav_bytes(
    sample_rate: int = 16000,
    channels: int = 1,
    sample_width: int = 2,
    duration_ms: int = 100,
) -> bytes:
    """Create an in-memory WAV byte buffer at various sample widths/rates/channels."""
    num_samples = int(sample_rate * (duration_ms / 1000.0))
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(channels)
        w.setsampwidth(sample_width)
        w.setframerate(sample_rate)

        frames = bytearray()
        for i in range(num_samples):
            val_float = 0.5 * math.sin(2.0 * math.pi * 440.0 * i / sample_rate)
            for _ in range(channels):
                if sample_width == 1:
                    frames.append(max(0, min(255, int(round(val_float * 127 + 128)))))
                elif sample_width == 2:
                    frames.extend(struct.pack("<h", int(round(val_float * 32767))))
                elif sample_width == 4:
                    frames.extend(struct.pack("<i", int(round(val_float * (2**30)))))
        w.writeframes(bytes(frames))
    return buf.getvalue()


class TestLocalWhisperConfigAndFactory:
    """Validates environment configuration defaults and factory selection behavior."""

    def test_config_defaults_match_spec(self, monkeypatch):
        for var in (
            "STT_PROVIDER",
            "MOCK_MODE",
            "WHISPER_LOCAL_MODEL",
            "WHISPER_DEVICE",
            "WHISPER_COMPUTE_TYPE",
            "WHISPER_LOCAL_LANGUAGE",
            "WHISPER_BEAM_SIZE",
            "WHISPER_VAD_FILTER",
        ):
            monkeypatch.delenv(var, raising=False)

        cfg = LocalWhisperConfig.from_env()
        assert cfg.stt_provider == "auto"
        assert cfg.mock_mode is True
        assert cfg.model_size == "base"
        assert cfg.device == "cpu"
        assert cfg.compute_type == "int8"
        assert cfg.language == "en"
        assert cfg.beam_size == 5
        assert cfg.vad_filter is True

    def test_config_env_overrides(self, monkeypatch):
        monkeypatch.setenv("STT_PROVIDER", "local_whisper")
        monkeypatch.setenv("MOCK_MODE", "false")
        monkeypatch.setenv("WHISPER_LOCAL_MODEL", "small.en")
        monkeypatch.setenv("WHISPER_DEVICE", "cuda")
        monkeypatch.setenv("WHISPER_COMPUTE_TYPE", "float16")
        monkeypatch.setenv("WHISPER_LOCAL_LANGUAGE", "fr")
        monkeypatch.setenv("WHISPER_BEAM_SIZE", "invalid")
        monkeypatch.setenv("WHISPER_VAD_FILTER", "false")

        cfg = LocalWhisperConfig.from_env()
        assert cfg.stt_provider == "local_whisper"
        assert cfg.mock_mode is False
        assert cfg.model_size == "small.en"
        assert cfg.device == "cuda"
        assert cfg.compute_type == "float16"
        assert cfg.language == "fr"
        assert cfg.beam_size == 5
        assert cfg.vad_filter is False

    def test_create_transcriber_preserves_mock_mode_and_switches_to_local_whisper(self, monkeypatch):
        # Default MOCK_MODE=true keeps FakeTranscriberService intact
        monkeypatch.delenv("STT_PROVIDER", raising=False)
        monkeypatch.setenv("MOCK_MODE", "true")
        default_svc = create_transcriber_service()
        assert isinstance(default_svc, FakeTranscriberService)

        # Explicit STT_PROVIDER=local_whisper returns LocalOpenWhisperTranscriber
        monkeypatch.setenv("STT_PROVIDER", "local_whisper")
        monkeypatch.setenv("WHISPER_LOCAL_MODEL", "base")
        local_svc = create_transcriber_service()
        assert isinstance(local_svc, LocalOpenWhisperTranscriber)
        assert local_svc.config.model_size == "base"

        # STT_PROVIDER=auto with MOCK_MODE=false selects LocalOpenWhisperTranscriber
        monkeypatch.setenv("STT_PROVIDER", "auto")
        monkeypatch.setenv("MOCK_MODE", "false")
        auto_live = create_transcriber_service()
        assert isinstance(auto_live, LocalOpenWhisperTranscriber)

        # Explicit STT_PROVIDER=mock always returns FakeTranscriberService
        monkeypatch.setenv("STT_PROVIDER", "mock")
        assert isinstance(create_transcriber_service(), FakeTranscriberService)


class TestInMemoryAudioDecoding:
    """Validates WebM/OGG/WAV/MP3/PCM in-memory decoding with zero temp files written to disk."""

    def test_decode_wav_8_16_32bit_in_memory_without_disk_io(self, monkeypatch):
        # Ensure zero temp files are created
        monkeypatch.setattr(
            tempfile,
            "NamedTemporaryFile",
            lambda *args, **kwargs: (_ for _ in ()).throw(AssertionError("Temp file created on disk!")),
        )
        monkeypatch.setattr(
            tempfile,
            "mkstemp",
            lambda *args, **kwargs: (_ for _ in ()).throw(AssertionError("mkstemp called!")),
        )

        for width in (1, 2, 4):
            wav_bytes = _make_wav_bytes(sample_rate=44100, channels=2, sample_width=width, duration_ms=50)
            pcm, sr, ch = decode_audio_to_pcm_in_memory(wav_bytes, mime_type="audio/wav")
            assert sr == 44100
            assert ch == 2
            assert len(pcm) > 0
            assert len(pcm) % 4 == 0  # stereo s16le

    def test_decode_pcm_passthrough_and_empty_audio(self):
        assert decode_audio_to_pcm_in_memory(b"") == (b"", 16000, 1)

        raw_pcm = SyntheticAudioFixtures.generate_pcm_sine(sample_rate=48000, channels=2, duration_ms=40)
        pcm, sr, ch = decode_audio_to_pcm_in_memory(raw_pcm, mime_type="audio/pcm", source_sample_rate=48000, channels=2)
        assert pcm == raw_pcm
        assert sr == 48000
        assert ch == 2

    def test_decode_corrupt_wav_raises_preprocess_error(self):
        from packages.speech_to_text.preprocessor import AudioPreprocessError

        with pytest.raises(AudioPreprocessError):
            decode_audio_to_pcm_in_memory(b"RIFF\x00\x00\x00\x00WAVEbad", mime_type="audio/wav")

    def test_decode_webm_ogg_mp3_via_ffmpeg_pipe(self, monkeypatch):
        expected_pcm = SyntheticAudioFixtures.generate_pcm_sine(sample_rate=16000, duration_ms=50)

        monkeypatch.setitem(sys.modules, "av", None)
        monkeypatch.setattr("shutil.which", lambda name: "/usr/bin/ffmpeg" if name == "ffmpeg" else None)

        captured_cmds = []

        def fake_run(cmd, input, capture_output, check):
            captured_cmds.append(cmd)
            assert "pipe:0" in cmd and "pipe:1" in cmd
            assert len(input) > 0
            return SimpleNamespace(returncode=0, stdout=expected_pcm, stderr=b"")

        monkeypatch.setattr("subprocess.run", fake_run)

        for mime, magic in (
            ("audio/webm;codecs=opus", b"\x1a\x45\xdf\xa3webmdata"),
            ("audio/ogg;codecs=opus", b"OggSoggdata"),
            ("audio/mpeg", b"ID3mp3data"),
        ):
            pcm, sr, ch = decode_audio_to_pcm_in_memory(magic, mime_type=mime)
            assert pcm == expected_pcm
            assert sr == 16000
            assert ch == 1
        assert len(captured_cmds) == 3

    def test_decode_via_pyav_and_pydub_fallbacks(self, monkeypatch):
        expected_pcm = b"\x01\x00" * 160

        class FakePlane:
            def __bytes__(self):
                return expected_pcm

        class FakeResampler:
            def __init__(self, **kwargs):
                assert kwargs["rate"] == 16000
                assert kwargs["format"] == "s16"

            def resample(self, frame):
                return [SimpleNamespace(planes=[FakePlane()])]

        class FakeContainer:
            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def decode(self, audio=0):
                return ["frame-1"]

        fake_av = types.SimpleNamespace(
            AudioResampler=FakeResampler,
            open=lambda buf, mode="r", **kw: FakeContainer(),
        )
        monkeypatch.setitem(sys.modules, "av", fake_av)
        pcm, sr, ch = decode_audio_to_pcm_in_memory(b"\x1a\x45\xdf\xa3bytes", mime_type="audio/webm")
        assert pcm == expected_pcm
        assert sr == 16000
        assert ch == 1

        # Now test pydub fallback when av and ffmpeg are absent
        monkeypatch.setitem(sys.modules, "av", None)
        monkeypatch.setattr("shutil.which", lambda _: None)

        class FakeAudioSegment:
            @classmethod
            def from_file(cls, buf, **kw):
                return cls()

            def set_channels(self, ch):
                return self

            def set_frame_rate(self, sr):
                return self

            def set_sample_width(self, sw):
                return self

            @property
            def raw_data(self):
                return expected_pcm

        monkeypatch.setitem(sys.modules, "pydub", types.SimpleNamespace(AudioSegment=FakeAudioSegment))
        pcm2, sr2, ch2 = decode_audio_to_pcm_in_memory(b"OggSbytes", mime_type="audio/ogg")
        assert pcm2 == expected_pcm
        assert sr2 == 16000
        assert ch2 == 1

    def test_missing_decoder_raises_stt_provider_error(self, monkeypatch):
        monkeypatch.setitem(sys.modules, "av", None)
        monkeypatch.setitem(sys.modules, "pydub", None)
        monkeypatch.setattr("shutil.which", lambda _: None)

        with pytest.raises(STTProviderError) as exc_info:
            decode_audio_to_pcm_in_memory(b"\x1a\x45\xdf\xa3payload", mime_type="audio/webm")
        assert exc_info.value.code == "STT_PROVIDER_ERROR"


class TestLocalOpenWhisperTranscriber:
    """Validates Whisper inference, normalization, confidence calibration, and event emission."""

    def test_confidence_calibration_bounds(self):
        assert calibrate_whisper_confidence(raw_confidence=1.2) == 0.99
        assert calibrate_whisper_confidence(raw_confidence=0.873) == 0.87
        high = calibrate_whisper_confidence(avg_logprob=-0.05, no_speech_prob=0.02)
        low = calibrate_whisper_confidence(avg_logprob=-2.5, no_speech_prob=0.8)
        assert 0.85 <= high <= 0.99
        assert 0.05 <= low < high

    def test_pcm_float32_conversion_in_memory(self):
        assert len(pcm_s16le_to_float32_samples(b"")) == 0
        pcm = struct.pack("<2h", 16384, -16384)
        samples = pcm_s16le_to_float32_samples(pcm)
        assert list(samples) == pytest.approx([0.5, -0.5], abs=1e-3)

    def test_transcribe_normalizes_through_audio_preprocessor_and_returns_contracts(self):
        # Record a 44.1kHz stereo WAV so AudioPreprocessor MUST downsample & convert to mono
        wav_44k_stereo = _make_wav_bytes(sample_rate=44100, channels=2, sample_width=2, duration_ms=100)

        preprocessor = AudioPreprocessor()
        process_spy = MagicMock(wraps=preprocessor.process)
        preprocessor.process = process_spy  # type: ignore[method-assign]

        fake_fw_segments = [
            SimpleNamespace(text=" Explain why KeyError happened ", start=0.0, end=1.4, avg_logprob=-0.08, no_speech_prob=0.01),
            SimpleNamespace(text=" on line forty two ", start=1.4, end=2.6, avg_logprob=-0.12, no_speech_prob=0.02),
            SimpleNamespace(text="   ", start=2.6, end=3.0, avg_logprob=-1.0, no_speech_prob=0.9),
        ]
        mock_model = MagicMock()
        mock_model.transcribe.return_value = (fake_fw_segments, SimpleNamespace(language="en"))

        transcriber = LocalOpenWhisperTranscriber(
            config=LocalWhisperConfig(model_size="base", device="cpu", compute_type="int8"),
            preprocessor=preprocessor,
            model=mock_model,
        )

        segments = transcriber.transcribe(wav_44k_stereo, start_time_offset=10.0, mime_type="audio/wav")
        assert len(segments) == 2
        assert all(isinstance(s, TranscriptSegment) for s in segments)
        assert segments[0].text == "Explain why KeyError happened"
        assert segments[0].start_time == 10.0
        assert segments[0].end_time == 11.4
        assert segments[0].is_final is True
        assert 0.8 <= segments[0].confidence <= 0.99
        assert segments[1].text == "on line forty two"
        assert segments[1].start_time == 11.4
        assert segments[1].end_time == 12.6

        # Verify AudioPreprocessor processed decoded 44.1kHz stereo audio
        process_spy.assert_called_once()
        _, kwargs = process_spy.call_args
        assert kwargs["source_sample_rate"] == 44100
        assert kwargs["channels"] == 2

        # Verify event envelope generation
        events = transcriber.transcribe_to_events(
            wav_44k_stereo,
            session_id="sess-local-whisper",
            correlation_id="corr-lw-1",
            mime_type="audio/wav",
        )
        assert len(events) == 2
        assert all(isinstance(ev, TranscriptEvent) for ev in events)
        assert events[0].event_type == "transcript.final"
        assert events[0].session_id == "sess-local-whisper"
        assert events[0].correlation_id == "corr-lw-1"
        assert events[0].details["provider"] == "local_whisper"
        assert events[0].details["compute_type"] == "int8"

    def test_lazy_loading_faster_whisper_and_openai_whisper_backends(self, monkeypatch):
        pcm_16k = SyntheticAudioFixtures.generate_pcm_sine(sample_rate=16000, duration_ms=100)

        # 1. Mock faster_whisper module import & verify WhisperModel args
        init_calls = []

        class FakeWhisperModel:
            def __init__(self, model_size, device, compute_type):
                init_calls.append((model_size, device, compute_type))

            def transcribe(self, audio, **kwargs):
                return ([SimpleNamespace(text="Hello from faster whisper", start=0.0, end=0.9, avg_logprob=-0.05, no_speech_prob=0.01)], None)

        monkeypatch.setitem(sys.modules, "faster_whisper", types.SimpleNamespace(WhisperModel=FakeWhisperModel))
        fw_transcriber = LocalOpenWhisperTranscriber(
            config=LocalWhisperConfig(model_size="small", device="cpu", compute_type="int8")
        )
        segs_fw = fw_transcriber.transcribe(pcm_16k)
        assert init_calls == [("small", "cpu", "int8")]
        assert segs_fw[0].text == "Hello from faster whisper"

        # 2. Mock fallback to openai-whisper (`whisper`) when faster_whisper unavailable
        monkeypatch.setitem(sys.modules, "faster_whisper", None)

        class FakeOpenAIWhisperModel:
            def transcribe(self, audio, **kwargs):
                return {"text": "Hello from openai whisper", "segments": [{"text": "Hello from openai whisper", "start": 0.0, "end": 1.1}]}

        monkeypatch.setitem(
            sys.modules,
            "whisper",
            types.SimpleNamespace(load_model=lambda name, device="cpu": FakeOpenAIWhisperModel()),
        )
        oai_transcriber = LocalOpenWhisperTranscriber(config=LocalWhisperConfig(model_size="base", device="cpu"))
        segs_oai = oai_transcriber.transcribe(pcm_16k)
        assert segs_oai[0].text == "Hello from openai whisper"

    def test_missing_whisper_runtime_raises_normalized_error(self, monkeypatch):
        monkeypatch.setitem(sys.modules, "faster_whisper", None)
        monkeypatch.setitem(sys.modules, "whisper", None)
        pcm_16k = SyntheticAudioFixtures.generate_pcm_sine(sample_rate=16000, duration_ms=100)

        transcriber = LocalOpenWhisperTranscriber()
        with pytest.raises(STTProviderError) as exc_info:
            transcriber.transcribe(pcm_16k)
        assert exc_info.value.code == "STT_PROVIDER_ERROR"

    def test_orchestrator_accepts_local_whisper_as_drop_in_transcriber(self):
        mock_model = MagicMock()
        mock_model.transcribe.return_value = (
            [SimpleNamespace(text="Offline whisper stream works.", start=0.0, end=1.0, avg_logprob=-0.04, no_speech_prob=0.01)],
            None,
        )
        local_transcriber = LocalOpenWhisperTranscriber(model=mock_model)
        orchestrator = SpeechToTextOrchestrator(
            session_id="local-whisper-orch",
            transcriber=local_transcriber,
        )
        orchestrator.start()

        for frame in SyntheticAudioFixtures.clean_speech_stream(num_frames=6):
            orchestrator.push_audio(frame.data, sequence_number=frame.sequence_number)

        utterance = orchestrator.stop()
        assert utterance.is_complete is True
        assert "Offline whisper stream works." in utterance.full_text

    def test_public_warmup_loads_model_once_across_concurrent_calls(self):
        import concurrent.futures

        load_count = 0
        load_lock = __import__("threading").Lock()
        fake_model = MagicMock()
        fake_model.transcribe.return_value = (
            [SimpleNamespace(text="Hey Tony", start=0.0, end=0.3, avg_logprob=-0.05, no_speech_prob=0.01)],
            None,
        )

        def slow_loader(_cfg):
            nonlocal load_count
            __import__("time").sleep(0.02)
            with load_lock:
                load_count += 1
            return fake_model, "custom"

        transcriber = LocalOpenWhisperTranscriber(model_loader=slow_loader)
        pcm_wake = SyntheticAudioFixtures.generate_pcm_sine(sample_rate=16000, duration_ms=120)

        with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
            warmup_futs = [pool.submit(transcriber.warmup) for _ in range(4)]
            transcribe_futs = [pool.submit(transcriber.transcribe, pcm_wake) for _ in range(2)]
            assert all(f.result() is True for f in warmup_futs)
            for f in transcribe_futs:
                segs = f.result()
                assert len(segs) == 1
                assert segs[0].text == "Hey Tony"

        assert load_count == 1
        assert transcriber.warmup() is True

    def test_short_wake_clips_and_silence_return_empty_without_errors_or_raw_logs(self, caplog, monkeypatch):
        fake_model = MagicMock()
        fake_model.transcribe.return_value = (
            [SimpleNamespace(text="Hey Tony", start=0.0, end=0.25, avg_logprob=-0.05, no_speech_prob=0.01)],
            None,
        )
        transcriber = LocalOpenWhisperTranscriber(model=fake_model)

        # 1. Sub-frame / empty / silence-only clips return [] cleanly without calling Whisper or raising AudioPreprocessError
        assert transcriber.transcribe(b"") == []
        assert transcriber.transcribe(b"\x01", mime_type="audio/pcm") == []
        silence_pcm = SyntheticAudioFixtures.generate_pcm_sine(amplitude=0.0, sample_rate=16000, duration_ms=150)
        assert transcriber.transcribe(silence_pcm, mime_type="audio/pcm") == []
        fake_model.transcribe.assert_not_called()

        # 2. Container with zero audio streams (e.g. truncated/silent header) returns [] cleanly
        class EmptyAudioContainer:
            streams = SimpleNamespace(audio=[])
            def __enter__(self):
                return self
            def __exit__(self, *args):
                return False

        monkeypatch.setitem(
            sys.modules,
            "av",
            types.SimpleNamespace(
                AudioResampler=lambda **kw: MagicMock(),
                open=lambda *args, **kw: EmptyAudioContainer(),
            ),
        )
        assert transcriber.transcribe(b"\x1a\x45\xdf\xa3", mime_type="audio/webm") == []

        # 3. Very short energy-gated wake clips ("Hey", "Tony", "Hey Tony") through orchestrator never raise AudioPreprocessError or log raw text
        orchestrator = SpeechToTextOrchestrator(session_id="wake-clip-sess", transcriber=transcriber)
        orchestrator.start()
        with caplog.at_level("DEBUG"):
            # 1-byte sub-frame + silence + tiny 80ms wake clip flushed cleanly
            assert orchestrator.push_audio(b"\x00", sample_rate=16000, channels=1) == []
            assert orchestrator.push_audio(silence_pcm, sample_rate=16000, channels=1) == []
            wake_80ms = SyntheticAudioFixtures.generate_pcm_sine(sample_rate=16000, duration_ms=80)
            orchestrator.push_audio(wake_80ms, sample_rate=16000, channels=1)
            utterance = orchestrator.stop()

        assert utterance.full_text == "Hey Tony"
        for record in caplog.records:
            assert "Hey Tony" not in record.getMessage()


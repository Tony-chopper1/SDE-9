"""
Privacy Redaction, Benchmark Validation, and CI Regression Tests for Speech-to-Text.
Owner: Pavan (feature/pavan-week4) - Days 22-29

Acceptance Criteria Validated:
1. Logs never contain transcript text or audio payloads, and a test asserts the redaction.
2. The latency benchmark runs on approved synthetic fixtures (mock provider by default), and its results are recorded.
3. The regression fixtures run in CI.
"""

from __future__ import annotations

import io
import json
import logging
import sys
import pytest

from packages.speech_to_text import (
    SyntheticAudioFixtures,
    get_stt_logger,
    run_latency_benchmark,
)
from packages.speech_to_text.benchmark import (
    BenchmarkMetrics,
    LatencyBenchmarkReport,
    calculate_metrics,
    main as benchmark_cli_main,
)
from packages.speech_to_text.logger import (
    RedactedSTTFilter,
    RedactedSTTFormatter,
    mask_audio_bytes,
    mask_transcript_text,
    redact_object,
)
from packages.speech_to_text.orchestrator import OrchestratorState, SpeechToTextOrchestrator
from packages.speech_to_text.preprocessor import AudioPreprocessor


class TestWeek4PrivacyRedactedLogging:
    """Validates that logs strictly omit raw spoken transcripts and binary audio buffers."""

    def test_logs_never_contain_transcript_text_or_audio_payloads(self):
        """Acceptance Criteria: Logs never contain transcript text or audio payloads, and a test asserts the redaction."""
        log_stream = io.StringIO()
        handler = logging.StreamHandler(log_stream)
        handler.setFormatter(RedactedSTTFormatter("%(levelname)s:%(name)s:%(message)s"))
        handler.addFilter(RedactedSTTFilter())

        logger = get_stt_logger("test.privacy.logger")
        logger.handlers.clear()
        logger.addHandler(handler)
        logger.propagate = False

        # Attempt to log confidential user transcript and raw PCM audio
        secret_user_speech = "My secret banking PIN is 4829 and SSN is 000-11-2222"
        confidential_audio_bytes = b"\xde\xad\xbe\xef" * 800  # 3200 bytes

        # 1. Log with string message
        logger.info(f"Received speech input: text='{secret_user_speech}'")

        # 2. Log with extra dictionary and session identifier
        logger.info(
            "Transcriber committed chunk for session %s",
            "sess-xyz",
            extra={
                "transcript": secret_user_speech,
                "audio_payload": confidential_audio_bytes,
                "session_id": "sess-xyz",
            },
        )

        # 3. Log with structured formatting args
        logger.warning(
            "Reconciliation warning for payload: %s",
            {"text": secret_user_speech, "raw_audio": confidential_audio_bytes},
        )

        handler.flush()
        captured_logs = log_stream.getvalue()

        # Strict Assertions: Original text and bytes must NEVER appear in logs
        assert secret_user_speech not in captured_logs, "LEAK: Raw transcript text was found in log output!"
        assert "4829" not in captured_logs, "LEAK: Sensitive numbers leaked into logs!"
        assert "\\xde\\xad" not in captured_logs, "LEAK: Raw audio bytes leaked into logs!"

        # Assert Redacted Masks ARE present
        assert "[REDACTED_TRANSCRIPT: len=" in captured_logs
        assert "[REDACTED_AUDIO: 3200 bytes]" in captured_logs
        assert "sess-xyz" in captured_logs  # Non-sensitive diagnostic metadata is preserved

    def test_redact_object_recursive_sanitization(self):
        """Verify deep dictionaries and nested lists are scrubbed thoroughly."""
        sensitive_payload = {
            "session_id": "safe-session-123",
            "metadata": {
                "spoken_words": "Schedule an urgent doctor appointment",
                "nested_audio": {
                    "pcm_raw": b"\x01\x02\x03\x04" * 100,
                },
            },
            "unrelated_key": 42,
        }
        scrubbed = redact_object(sensitive_payload)

        assert scrubbed["session_id"] == "safe-session-123"
        assert scrubbed["unrelated_key"] == 42
        assert scrubbed["metadata"]["spoken_words"] == "[REDACTED_TRANSCRIPT: len=37]"
        assert scrubbed["metadata"]["nested_audio"]["pcm_raw"] == "[REDACTED_AUDIO: 400 bytes]"


class TestWeek4LatencyBenchmarkAndRegressionFixtures:
    """Validates latency benchmarking and synthetic CI regression fixtures."""

    def test_latency_benchmark_runs_and_passes_sla_in_mock_mode(self):
        """Acceptance Criteria: The latency benchmark runs on approved synthetic fixtures and passes SLA."""
        report = run_latency_benchmark(iterations=50, warmups=5, max_acceptable_e2e_p95_ms=50.0)

        assert report.iterations == 50
        assert report.sla_passed is True
        # Verify p95 end-to-end latency is sub-millisecond on mock provider (< 50ms SLA)
        assert report.end_to_end_frame_latency.p95_ms < 50.0
        assert report.preprocessing_latency.mean_ms < 10.0
        assert report.transcription_latency.mean_ms < 10.0

    def test_regression_fixtures_multi_sample_rate_resampling(self):
        """Acceptance Criteria: The regression fixtures run in CI (multi-rate resampling)."""
        preprocessor = AudioPreprocessor()
        fixtures = SyntheticAudioFixtures.multi_sample_rate_fixtures()

        for sr, ch, data in fixtures:
            processed = preprocessor.process(data, source_sample_rate=sr, channels=ch)
            assert len(processed) > 0
            # Target is always 16kHz s16le mono (2 bytes per sample)
            assert len(processed) % 2 == 0

    def test_regression_fixtures_out_of_order_stream(self):
        """Acceptance Criteria: The regression fixtures run in CI (out-of-order packet simulation)."""
        orchestrator = SpeechToTextOrchestrator(session_id="ci-ooo-test")
        orchestrator.start()

        disordered_frames = SyntheticAudioFixtures.out_of_order_stream(total_frames=10)
        for frame in disordered_frames:
            orchestrator.push_audio(frame.data, sequence_number=frame.sequence_number)

        # Disordered frames were registered
        assert orchestrator.out_of_order_chunks_count > 0
        assert orchestrator.state == OrchestratorState.RUNNING

    def test_regression_fixtures_sequence_gaps(self):
        """Acceptance Criteria: The regression fixtures run in CI (sequence gap loss simulation)."""
        orchestrator = SpeechToTextOrchestrator(session_id="ci-gaps-test")
        orchestrator.start()

        gap_frames = SyntheticAudioFixtures.sequence_gap_stream()
        for frame in gap_frames:
            orchestrator.push_audio(frame.data, sequence_number=frame.sequence_number)

        # Sequence gap was tracked
        assert orchestrator.missing_chunks_count > 0
        assert orchestrator.state == OrchestratorState.RUNNING


class TestWeek4LoggerEdgeCasesAndRedaction:
    """Additional edge-case tests for privacy-first masking and logging sanitization."""

    def test_mask_transcript_text_edge_cases(self):
        """Verify masking behavior for None, blank strings, and already-redacted strings."""
        assert mask_transcript_text(None) == "[EMPTY_TRANSCRIPT]"
        assert mask_transcript_text("") == "[EMPTY_TRANSCRIPT]"
        assert mask_transcript_text("   \t\n  ") == "[EMPTY_TRANSCRIPT]"
        assert mask_transcript_text("[REDACTED_TRANSCRIPT: len=12]") == "[REDACTED_TRANSCRIPT: len=12]"
        assert mask_transcript_text("  hello world  ") == "[REDACTED_TRANSCRIPT: len=11]"

    def test_mask_audio_bytes_edge_cases(self):
        """Verify masking behavior across None, bytes, bytearray, memoryview, chunk objects, and fallback types."""
        assert mask_audio_bytes(None) == "[EMPTY_AUDIO]"
        assert mask_audio_bytes("[REDACTED_AUDIO: 64 bytes]") == "[REDACTED_AUDIO: 64 bytes]"
        assert mask_audio_bytes(b"\x00\x01\x02") == "[REDACTED_AUDIO: 3 bytes]"
        assert mask_audio_bytes(bytearray(10)) == "[REDACTED_AUDIO: 10 bytes]"
        assert mask_audio_bytes(memoryview(b"abcdef")) == "[REDACTED_AUDIO: 6 bytes]"

        chunk = next(SyntheticAudioFixtures.clean_speech_stream(num_frames=1))
        assert mask_audio_bytes(chunk) == f"[REDACTED_AUDIO: {len(chunk.data)} bytes]"
        assert mask_audio_bytes(12345) == "[REDACTED_AUDIO]"

    def test_redact_object_lists_tuples_and_regex_patterns(self):
        """Verify nested lists/tuples preserve types and regex scrubs quoted transcript patterns."""
        payload = (
            [b"\xff\xfe", "hypothesis='Top secret password'"],
            {"Transcript": "Confidential summary", "RAW_AUDIO": bytearray(16)},
        )
        scrubbed = redact_object(payload)

        assert isinstance(scrubbed, tuple)
        assert isinstance(scrubbed[0], list)
        assert scrubbed[0][0] == "[REDACTED_AUDIO: 2 bytes]"
        assert "Top secret password" not in scrubbed[0][1]
        assert "[REDACTED_TRANSCRIPT: len=19]" in scrubbed[0][1]
        assert scrubbed[1]["Transcript"] == "[REDACTED_TRANSCRIPT: len=20]"
        assert scrubbed[1]["RAW_AUDIO"] == "[REDACTED_AUDIO: 16 bytes]"

    def test_get_stt_logger_idempotent_filter_registration(self):
        """Repeated calls to get_stt_logger must not attach duplicate RedactedSTTFilter instances."""
        logger_name = "test.privacy.idempotent"
        logger_first = get_stt_logger(logger_name)
        initial_filter_count = sum(isinstance(f, RedactedSTTFilter) for f in logger_first.filters)

        logger_second = get_stt_logger(logger_name)
        second_filter_count = sum(isinstance(f, RedactedSTTFilter) for f in logger_second.filters)

        assert logger_first is logger_second
        assert initial_filter_count == 1
        assert second_filter_count == 1

    def test_redacted_formatter_scrubs_without_filter(self):
        """RedactedSTTFormatter independently scrubs sensitive patterns in formatted output."""
        formatter = RedactedSTTFormatter("%(levelname)s:%(message)s")
        record = logging.LogRecord(
            name="test.formatter",
            level=logging.INFO,
            pathname=__file__,
            lineno=1,
            msg='utterance="Secret medical note"',
            args=(),
            exc_info=None,
        )
        rendered = formatter.format(record)
        assert "Secret medical note" not in rendered
        assert "[REDACTED_TRANSCRIPT: len=19]" in rendered


class TestWeek4BenchmarkAndFixturesCoverage:
    """Tests for benchmark statistics edge cases, CLI modes, and synthetic audio generators."""

    def test_calculate_metrics_empty_and_single_value(self):
        """Empty list returns zeroed metrics; single value computes exact rounded percentiles."""
        empty_metrics = calculate_metrics([])
        assert empty_metrics == BenchmarkMetrics(
            count=0, mean_ms=0.0, median_ms=0.0, p95_ms=0.0, p99_ms=0.0, min_ms=0.0, max_ms=0.0
        )

        single_metrics = calculate_metrics([4.5678])
        assert single_metrics.count == 1
        assert single_metrics.mean_ms == 4.568
        assert single_metrics.median_ms == 4.568
        assert single_metrics.p95_ms == 4.568
        assert single_metrics.p99_ms == 4.568

    def test_benchmark_sla_failure_detection(self):
        """Strict zero-ms SLA threshold accurately marks sla_passed=False."""
        report = run_latency_benchmark(
            iterations=5,
            warmups=1,
            max_acceptable_e2e_p95_ms=0.0,
        )
        assert report.sla_passed is False
        assert report.details["sla_target_ms"] == "0.0"

    def test_benchmark_cli_json_and_text_outputs(self, monkeypatch, capsys):
        """Verify benchmark CLI executes cleanly in both --json and human-readable modes."""
        monkeypatch.setattr(sys, "argv", ["benchmark.py", "--iterations", "5", "--json"])
        benchmark_cli_main()
        json_out = capsys.readouterr().out
        parsed = LatencyBenchmarkReport.model_validate(json.loads(json_out))
        assert parsed.iterations == 5
        assert parsed.sla_passed is True

        monkeypatch.setattr(sys, "argv", ["benchmark.py", "--iterations", "5"])
        benchmark_cli_main()
        text_out = capsys.readouterr().out
        assert "SDK-9 Speech-to-Text Latency Benchmark Results" in text_out
        assert "SLA Verification:  PASSED" in text_out

    def test_low_confidence_noise_stream_and_sine_clamping(self):
        """Verify low-confidence noise fixture and sine wave amplitude/channel boundary behavior."""
        noise_frames = list(SyntheticAudioFixtures.low_confidence_noise_stream(num_frames=5))
        assert len(noise_frames) == 5
        assert all(f.is_speech is True and f.intended_text == "faint murmur" for f in noise_frames)

        # Clamped amplitude > 1.0 should still match 1.0 without struct packing overflow
        clamped = SyntheticAudioFixtures.generate_pcm_sine(amplitude=2.5, sample_rate=16000, duration_ms=10)
        full_scale = SyntheticAudioFixtures.generate_pcm_sine(amplitude=1.0, sample_rate=16000, duration_ms=10)
        assert clamped == full_scale

        # Zero amplitude yields exact PCM silence; stereo doubles byte length
        silence = SyntheticAudioFixtures.generate_pcm_sine(amplitude=0.0, sample_rate=16000, duration_ms=10, channels=1)
        assert silence == b"\x00" * len(silence)
        stereo = SyntheticAudioFixtures.generate_pcm_sine(amplitude=0.5, sample_rate=16000, duration_ms=10, channels=2)
        assert len(stereo) == len(silence) * 2

    def test_synthetic_fixtures_deterministic_reproducibility(self):
        """Consecutive fixture generations must produce byte-identical streams."""
        assert list(SyntheticAudioFixtures.clean_speech_stream(num_frames=5)) == list(
            SyntheticAudioFixtures.clean_speech_stream(num_frames=5)
        )
        assert SyntheticAudioFixtures.out_of_order_stream(8) == SyntheticAudioFixtures.out_of_order_stream(8)
        assert SyntheticAudioFixtures.sequence_gap_stream() == SyntheticAudioFixtures.sequence_gap_stream()

    def test_week4_public_api_exports(self):
        """Public package init exports Week 4 logging, benchmark, and fixture symbols."""
        assert callable(get_stt_logger)
        assert callable(run_latency_benchmark)
        assert hasattr(SyntheticAudioFixtures, "long_session_stream")

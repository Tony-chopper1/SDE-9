"""
Offline tests for Calibrated Speech vs. Transient Detection, Shared VADConfig,
Adaptive Noise-Floor VAD, Conversational Barge-In, and Short-Clip STT Gating.
"""
from __future__ import annotations

import logging
import math
import struct

import pytest

from packages.audio import (
    AudioConfigError,
    AudioEventType,
    AudioFrame,
    AudioSessionPipeline,
    BargeInDetector,
    CalibratedSpeechVAD,
    EnergyVAD,
    VADConfig,
    analyze_frame_acoustics,
    gate_audio_clip,
)


# ---------------------------------------------------------------------------
# Deterministic offline synthetic audio frame builders (16 kHz mono s16le)
# ---------------------------------------------------------------------------

def _make_frame(samples: list[int], seq: int = 0, duration_ms: int = 20) -> AudioFrame:
    raw = struct.pack(f"<{len(samples)}h", *[max(-32768, min(32767, s)) for s in samples])
    return AudioFrame(
        data=raw,
        sample_rate=16000,
        channels=1,
        format="s16le",
        frame_duration_ms=duration_ms,
        frame_index=seq,
        sequence_number=seq,
        timestamp_ms=float(seq * duration_ms),
    )


def _speech_frame(seq: int = 0, amplitude: int = 10000, duration_ms: int = 20) -> AudioFrame:
    """Voiced human speech-like harmonic waveform (220 Hz + 440 Hz)."""
    n = int(16000 * duration_ms / 1000)
    samples = [
        int(
            amplitude
            * (0.7 * math.sin(2.0 * math.pi * 220.0 * i / 16000.0)
               + 0.3 * math.sin(2.0 * math.pi * 440.0 * i / 16000.0))
        )
        for i in range(n)
    ]
    return _make_frame(samples, seq=seq, duration_ms=duration_ms)


def _impulse_clap_frame(seq: int = 0, peak: int = 30000, duration_ms: int = 20) -> AudioFrame:
    """Sharp clap/click impulse: narrow high-frequency alternating spike with high crest factor."""
    n = int(16000 * duration_ms / 1000)
    samples = [0] * n
    # Sharp bipolar click/clap burst over 10 samples -> high crest factor + high-freq energy
    burst = [peak, -peak, int(peak * 0.8), -int(peak * 0.8), int(peak * 0.5), -int(peak * 0.5)]
    for idx, val in enumerate(burst):
        samples[20 + idx] = val
    return _make_frame(samples, seq=seq, duration_ms=duration_ms)


def _background_noise_frame(seq: int = 0, amplitude: int = 120, duration_ms: int = 20) -> AudioFrame:
    """Low-level steady background hum/noise (~ -51 dBFS)."""
    n = int(16000 * duration_ms / 1000)
    samples = [int(amplitude * math.sin(2.0 * math.pi * 120.0 * i / 16000.0)) for i in range(n)]
    return _make_frame(samples, seq=seq, duration_ms=duration_ms)


def _silence_frame(seq: int = 0, duration_ms: int = 20) -> AudioFrame:
    n = int(16000 * duration_ms / 1000)
    return _make_frame([0] * n, seq=seq, duration_ms=duration_ms)


# ---------------------------------------------------------------------------
# 1. Sustained Human Speech Detection
# ---------------------------------------------------------------------------

def test_sustained_human_speech_detection():
    cfg = VADConfig(trigger_frames=2, min_speech_duration_ms=40.0, hangover_frames=2)
    vad = CalibratedSpeechVAD(cfg)

    # First frame alone should not trigger (requires 2 frames / 40 ms)
    res0 = vad.process_frame(_speech_frame(seq=0))
    assert res0.is_speech is False
    assert res0.metadata["is_transient"] is False

    # Second+ frames confirm sustained speech
    results = [vad.process_frame(_speech_frame(seq=i)) for i in range(1, 6)]
    assert all(r.is_speech is True for r in results)
    assert all(r.confidence >= 0.5 for r in results)
    assert results[-1].metadata["engine"] == "CalibratedSpeechVAD"


# ---------------------------------------------------------------------------
# 2. Single Impulse / Clap Rejection
# ---------------------------------------------------------------------------

def test_single_impulse_clap_rejected():
    cfg = VADConfig(trigger_frames=1, min_speech_duration_ms=0.0, transient_cooldown_ms=100.0)
    vad = CalibratedSpeechVAD(cfg)

    # Warm up with 2 silence frames
    vad.process_frame(_silence_frame(seq=0))
    vad.process_frame(_silence_frame(seq=1))

    clap = _impulse_clap_frame(seq=2, peak=30000)
    metrics = analyze_frame_acoustics(clap)
    assert metrics.crest_factor_db >= cfg.transient_crest_factor_db
    assert metrics.high_freq_energy_ratio >= cfg.transient_high_freq_ratio

    res = vad.process_frame(clap)
    assert res.is_speech is False
    assert res.metadata["is_transient"] is True
    assert vad.transients_rejected == 1
    assert vad.cooldown_remaining_ms == cfg.transient_cooldown_ms


# ---------------------------------------------------------------------------
# 3 & 4. Noise-Floor Adaptation & Speech Detection After Background Noise
# ---------------------------------------------------------------------------

def test_noise_floor_adaptation_and_speech_after_background_noise():
    cfg = VADConfig(
        initial_noise_floor_db=-65.0,
        noise_floor_alpha=0.1,
        speech_margin_db=8.0,
        trigger_frames=2,
        min_speech_duration_ms=40.0,
    )
    vad = CalibratedSpeechVAD(cfg)
    initial_floor = vad.noise_floor_db

    # Feed 25 frames (500 ms) of steady ~ -51 dBFS background noise
    for seq in range(25):
        res = vad.process_frame(_background_noise_frame(seq=seq, amplitude=120))
        assert res.is_speech is False

    adapted_floor = vad.noise_floor_db
    assert adapted_floor > initial_floor + 5.0
    assert vad.effective_threshold_db >= adapted_floor + cfg.speech_margin_db - 0.1

    # Now feed sustained speech clearly above adapted threshold
    speech_results = [vad.process_frame(_speech_frame(seq=25 + i, amplitude=10000)) for i in range(5)]
    assert speech_results[1].is_speech is True
    assert speech_results[-1].is_speech is True


# ---------------------------------------------------------------------------
# 5. Cooldown Behavior After Impulse
# ---------------------------------------------------------------------------

def test_cooldown_behavior_after_impulse():
    cfg = VADConfig(
        trigger_frames=1,
        min_speech_duration_ms=0.0,
        transient_cooldown_ms=60.0,  # 3 frames at 20 ms
    )
    vad = CalibratedSpeechVAD(cfg)
    vad.process_frame(_silence_frame(seq=0))

    # Impulse triggers 60 ms cooldown
    res_clap = vad.process_frame(_impulse_clap_frame(seq=1))
    assert res_clap.is_speech is False
    assert res_clap.metadata["is_transient"] is True
    assert vad.cooldown_remaining_ms == 60.0

    # Next 3 frames (60 ms) are within cooldown: cooldown decrements 60 -> 40 -> 20 -> 0
    for seq in (2, 3, 4):
        r = vad.process_frame(_speech_frame(seq=seq))
        assert r.metadata["cooldown_active"] is True
        assert r.is_speech is False

    assert vad.cooldown_remaining_ms == 0.0

    # Once cooldown expires, sustained speech triggers normally
    r_after = vad.process_frame(_speech_frame(seq=5))
    assert r_after.metadata["cooldown_active"] is False
    assert r_after.is_speech is True


# ---------------------------------------------------------------------------
# 6. Barge-In Decision Behavior
# ---------------------------------------------------------------------------

def test_barge_in_detector_rejects_clap_and_confirms_sustained_speech():
    cfg = VADConfig(
        trigger_frames=2,
        min_speech_duration_ms=40.0,
        barge_in_min_speech_ms=100.0,
        transient_cooldown_ms=80.0,
    )
    detector = BargeInDetector(cfg)

    # Isolated clap must NOT trigger barge-in
    d_clap = detector.evaluate_frame(_impulse_clap_frame(seq=0))
    assert d_clap.should_barge_in is False
    assert d_clap.transient_rejected is True
    assert d_clap.reason == "transient_impulse_rejected"

    # Let cooldown expire with silence
    for s in range(1, 6):
        detector.evaluate_frame(_silence_frame(seq=s))

    # Sustained speech reaches 100 ms (5 x 20ms frames) -> triggers barge-in
    decisions = [detector.evaluate_frame(_speech_frame(seq=6 + i)) for i in range(6)]
    assert decisions[0].should_barge_in is False
    assert any(d.should_barge_in and d.reason == "sustained_speech_confirmed" for d in decisions)


# ---------------------------------------------------------------------------
# 7. Short-Clip STT Gating
# ---------------------------------------------------------------------------

def test_short_clip_stt_gating():
    cfg = VADConfig(
        trigger_frames=2,
        min_speech_duration_ms=40.0,
        clip_min_speech_frames=3,
        clip_min_speech_ms=60.0,
    )

    # Empty clip -> reject
    assert gate_audio_clip([], cfg).should_transcribe is False

    # Silence / background noise -> reject
    noise_clip = [_background_noise_frame(seq=i) for i in range(6)]
    res_noise = gate_audio_clip(noise_clip, cfg)
    assert res_noise.should_transcribe is False
    assert res_noise.reason == "insufficient_speech_for_stt"

    # Clap-only clip -> reject
    clap_clip = [_silence_frame(0), _impulse_clap_frame(1), _silence_frame(2), _silence_frame(3)]
    res_clap = gate_audio_clip(clap_clip, cfg)
    assert res_clap.should_transcribe is False
    assert res_clap.transient_frames_rejected == 1
    assert res_clap.reason == "transient_only_rejected"

    # Sustained speech clip -> pass
    speech_clip = [_speech_frame(seq=i) for i in range(6)]
    res_speech = gate_audio_clip(speech_clip, cfg)
    assert res_speech.should_transcribe is True
    assert res_speech.speech_frame_count >= 3
    assert res_speech.speech_duration_ms >= 60.0
    assert res_speech.reason == "speech_gate_passed"


# ---------------------------------------------------------------------------
# 8. Invalid Configuration & Threshold Validation
# ---------------------------------------------------------------------------

def test_vad_config_validation_rejects_invalid_thresholds():
    with pytest.raises(AudioConfigError):
        VADConfig.create(speech_threshold_db=5.0)  # > 0 dBFS

    with pytest.raises(AudioConfigError):
        VADConfig.create(initial_noise_floor_db=-20.0, max_noise_floor_db=-30.0)  # initial > max

    with pytest.raises(AudioConfigError):
        VADConfig.create(noise_floor_alpha=0.0)  # must be > 0

    with pytest.raises(AudioConfigError):
        VADConfig.create(trigger_frames=0)

    with pytest.raises(AudioConfigError):
        VADConfig.create(transient_cooldown_ms=-10.0)


# ---------------------------------------------------------------------------
# 9. Backward Compatibility, Pipeline Integration & Privacy-Safe Logging
# ---------------------------------------------------------------------------

def test_backward_compatibility_and_pipeline_integration(caplog):
    # EnergyVAD defaults remain completely unchanged
    legacy_vad = EnergyVAD()
    assert legacy_vad.threshold_db == -42.0
    assert legacy_vad.hangover_frames == 3
    assert legacy_vad.trigger_frames == 2

    cfg = VADConfig(speech_threshold_db=-40.0, trigger_frames=2, hangover_frames=2, min_speech_duration_ms=40.0)
    from_cfg = EnergyVAD.from_config(cfg)
    assert from_cfg.threshold_db == -40.0
    assert from_cfg.trigger_frames == 2

    # CalibratedSpeechVAD drops cleanly into AudioSessionPipeline
    calibrated_vad = CalibratedSpeechVAD(cfg)
    pipeline = AudioSessionPipeline(session_id="sess-cal-001", vad=calibrated_vad)

    with caplog.at_level(logging.DEBUG, logger="packages.audio.vad_calibration"):
        for i in range(5):
            pipeline.process_frame(_speech_frame(seq=i))
        pipeline.process_frame(_impulse_clap_frame(seq=5))
        for i in range(6, 10):
            pipeline.process_frame(_silence_frame(seq=i))

    event_types = [e.event_type for e in pipeline.dispatcher.history]
    assert AudioEventType.SPEECH_START.value in event_types
    assert AudioEventType.SPEECH_END.value in event_types
    # Privacy: no raw audio bytes or base64 in logs
    assert "b'" not in caplog.text
    assert "audio_data_base64" not in caplog.text

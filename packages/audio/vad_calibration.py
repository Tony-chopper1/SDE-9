"""
Calibrated Speech vs. Transient Detection, Adaptive Noise-Floor VAD,
Shared Typed VAD Configuration, Conversational Barge-In, and Short-Clip STT Gating.

Strictly scoped to packages/audio/ with zero external dependencies and zero disk/network I/O.
"""
from __future__ import annotations

import logging
import math
import struct
from typing import Any, Dict, Iterable, Optional

from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator

from packages.audio.exceptions import AudioConfigError, VADError
from packages.audio.models import AudioFrame, VADResult
from packages.audio.vad import BaseVAD

logger = logging.getLogger("packages.audio.vad_calibration")


class VADConfig(BaseModel):
    """Shared, typed VAD configuration with explicit units for audio, backend, and desktop consumers."""

    model_config = ConfigDict(frozen=True, extra="ignore")

    # Core speech energy & temporal smoothing
    speech_threshold_db: float = Field(
        default=-42.0,
        ge=-90.0,
        le=0.0,
        description="Base speech activation threshold in dBFS (default: -42.0 dBFS).",
    )
    speech_margin_db: float = Field(
        default=8.0,
        ge=1.0,
        le=40.0,
        description="Required margin in dB above adaptive noise floor for speech activation.",
    )
    trigger_frames: int = Field(
        default=2,
        ge=1,
        le=50,
        description="Consecutive qualified frames required to confirm speech start.",
    )
    hangover_frames: int = Field(
        default=3,
        ge=0,
        le=50,
        description="Frames to hold speech state after energy drops below threshold.",
    )
    min_speech_duration_ms: float = Field(
        default=60.0,
        ge=0.0,
        le=5000.0,
        description="Minimum consecutive speech duration in milliseconds before confirming speech.",
    )

    # Adaptive noise-floor estimation
    noise_floor_adaptation: bool = Field(
        default=True,
        description="Enable exponential moving average (EMA) noise-floor adaptation on non-speech frames.",
    )
    initial_noise_floor_db: float = Field(
        default=-65.0,
        ge=-100.0,
        le=-10.0,
        description="Initial background noise-floor estimate in dBFS.",
    )
    max_noise_floor_db: float = Field(
        default=-25.0,
        ge=-80.0,
        le=-5.0,
        description="Upper clamp for adaptive noise floor in dBFS.",
    )
    noise_floor_alpha: float = Field(
        default=0.05,
        gt=0.0,
        le=0.5,
        description="EMA smoothing factor (0 < alpha <= 0.5) applied per non-speech frame.",
    )

    # Transient / impulse rejection & cooldown
    transient_rejection_enabled: bool = Field(
        default=True,
        description="Enable rejection of isolated claps, clicks, and sharp high-frequency impulses.",
    )
    transient_crest_factor_db: float = Field(
        default=12.0,
        ge=3.0,
        le=40.0,
        description="Peak-to-RMS crest factor threshold in dB above which a frame is considered impulsive.",
    )
    transient_high_freq_ratio: float = Field(
        default=0.55,
        gt=0.0,
        le=1.0,
        description="Normalized high-frequency difference-energy ratio [0..1] indicating click/clap transients.",
    )
    transient_rise_db: float = Field(
        default=15.0,
        ge=3.0,
        le=60.0,
        description="Sudden frame-to-frame dB jump above prior/noise level indicative of an impulse.",
    )
    transient_cooldown_ms: float = Field(
        default=120.0,
        ge=0.0,
        le=2000.0,
        description="Cooldown duration in milliseconds after a rejected transient impulse.",
    )

    # Conversational barge-in & short-clip STT gating
    barge_in_min_speech_ms: float = Field(
        default=100.0,
        ge=20.0,
        le=2000.0,
        description="Sustained speech duration in milliseconds required to trigger conversational barge-in.",
    )
    clip_min_speech_ms: float = Field(
        default=80.0,
        ge=20.0,
        le=5000.0,
        description="Minimum speech duration in milliseconds required for short-clip STT gating.",
    )
    clip_min_speech_frames: int = Field(
        default=3,
        ge=1,
        le=100,
        description="Minimum speech frames required for short-clip STT gating.",
    )

    @model_validator(mode="after")
    def _validate_cross_fields(self) -> "VADConfig":
        if self.initial_noise_floor_db > self.max_noise_floor_db:
            raise ValueError(
                f"initial_noise_floor_db ({self.initial_noise_floor_db}) cannot exceed "
                f"max_noise_floor_db ({self.max_noise_floor_db})"
            )
        return self

    @classmethod
    def create(cls, **kwargs: Any) -> "VADConfig":
        """Construct VADConfig, translating Pydantic ValidationError into AudioConfigError."""
        try:
            return cls(**kwargs)
        except ValidationError as exc:
            raise AudioConfigError(
                f"Invalid VAD configuration: {exc.errors()[0].get('msg', 'validation error')}",
                details={"errors": [{"loc": e.get("loc"), "msg": e.get("msg")} for e in exc.errors()]},
            ) from exc

    def to_dict(self) -> Dict[str, Any]:
        """Serialize VAD configuration to dictionary."""
        return self.model_dump()


class FrameAcousticMetrics(BaseModel):
    """Acoustic and transient metrics computed in-memory from a single AudioFrame."""

    model_config = ConfigDict(frozen=True)

    rms: float = Field(description="Linear RMS amplitude [0..32768]")
    energy_db: float = Field(description="Frame energy in dBFS [-100..0]")
    peak_amplitude: int = Field(description="Maximum absolute 16-bit sample amplitude [0..32768]")
    crest_factor_db: float = Field(description="Peak-to-RMS crest factor in dB")
    zero_crossing_rate: float = Field(description="Normalized zero-crossing rate [0..1]")
    high_freq_energy_ratio: float = Field(
        description="Normalized first-difference high-frequency energy ratio [0..1]"
    )


def analyze_frame_acoustics(frame: AudioFrame) -> FrameAcousticMetrics:
    """Compute RMS, dBFS, crest factor, ZCR, and high-frequency energy ratio from s16le PCM."""
    if not isinstance(frame, AudioFrame):
        raise VADError(f"Expected AudioFrame instance, got {type(frame).__name__}")

    sample_count = len(frame.data) // 2
    if sample_count == 0:
        return FrameAcousticMetrics(
            rms=0.0,
            energy_db=-100.0,
            peak_amplitude=0,
            crest_factor_db=0.0,
            zero_crossing_rate=0.0,
            high_freq_energy_ratio=0.0,
        )

    samples = struct.unpack(f"<{sample_count}h", frame.data)
    sum_sq = 0
    diff_sq = 0
    peak = 0
    zero_crossings = 0

    prev = samples[0]
    abs_prev = -prev if prev < 0 else prev
    peak = abs_prev
    sum_sq = prev * prev

    for s in samples[1:]:
        abs_s = -s if s < 0 else s
        if abs_s > peak:
            peak = abs_s
        sum_sq += s * s
        d = s - prev
        diff_sq += d * d
        if (s >= 0 and prev < 0) or (s < 0 and prev >= 0):
            zero_crossings += 1
        prev = s

    rms = math.sqrt(sum_sq / sample_count)
    energy_db = -100.0 if rms <= 1e-4 else max(-100.0, 20.0 * math.log10(rms / 32767.0))
    crest_db = 0.0 if (rms <= 1e-4 or peak == 0) else max(0.0, 20.0 * math.log10(peak / rms))
    zcr = zero_crossings / max(1, sample_count - 1)
    # 4 * sum_sq is the theoretical maximum of sum((s[i] - s[i-1])^2) at Nyquist
    hf_ratio = 0.0 if sum_sq == 0 else min(1.0, diff_sq / (4.0 * sum_sq))

    return FrameAcousticMetrics(
        rms=round(rms, 4),
        energy_db=round(energy_db, 2),
        peak_amplitude=peak,
        crest_factor_db=round(crest_db, 2),
        zero_crossing_rate=round(zcr, 4),
        high_freq_energy_ratio=round(hf_ratio, 4),
    )


class CalibratedSpeechVAD(BaseVAD):
    """Adaptive noise-floor VAD with spectral/crest-factor transient rejection and cooldown.

    Implements BaseVAD so it can be used directly in AudioSessionPipeline or standalone.
    """

    def __init__(self, config: Optional[VADConfig] = None) -> None:
        self.config: VADConfig = config or VADConfig()
        self._noise_floor_db: float = self.config.initial_noise_floor_db
        self._prev_energy_db: float = self.config.initial_noise_floor_db
        self._is_in_speech: bool = False
        self._consecutive_active_frames: int = 0
        self._consecutive_active_ms: float = 0.0
        self._hangover_counter: int = 0
        self._cooldown_remaining_ms: float = 0.0
        self._total_frames: int = 0
        self._transients_rejected: int = 0

    def reset(self) -> None:
        """Reset adaptive noise floor, temporal smoothing, and cooldown state."""
        self._noise_floor_db = self.config.initial_noise_floor_db
        self._prev_energy_db = self.config.initial_noise_floor_db
        self._is_in_speech = False
        self._consecutive_active_frames = 0
        self._consecutive_active_ms = 0.0
        self._hangover_counter = 0
        self._cooldown_remaining_ms = 0.0
        self._total_frames = 0
        self._transients_rejected = 0

    @property
    def noise_floor_db(self) -> float:
        return round(self._noise_floor_db, 2)

    @property
    def effective_threshold_db(self) -> float:
        if not self.config.noise_floor_adaptation:
            return self.config.speech_threshold_db
        return round(
            max(self.config.speech_threshold_db, self._noise_floor_db + self.config.speech_margin_db),
            2,
        )

    @property
    def cooldown_remaining_ms(self) -> float:
        return round(self._cooldown_remaining_ms, 2)

    @property
    def transients_rejected(self) -> int:
        return self._transients_rejected

    def _is_transient_impulse(self, metrics: FrameAcousticMetrics, threshold_db: float) -> bool:
        """Detect isolated claps, clicks, and sharp high-frequency impulses."""
        if not self.config.transient_rejection_enabled:
            return False
        if metrics.energy_db < threshold_db:
            return False

        high_crest = metrics.crest_factor_db >= self.config.transient_crest_factor_db
        high_hf = metrics.high_freq_energy_ratio >= self.config.transient_high_freq_ratio
        sharp_jump = (metrics.energy_db - self._prev_energy_db) >= self.config.transient_rise_db

        # Impulsive if:
        # 1) High crest factor (sharp spike) + either high-frequency content or sudden jump, OR
        # 2) Extreme high-frequency burst with sudden jump (e.g. broadband clap/click)
        return (high_crest and (high_hf or sharp_jump)) or (high_hf and sharp_jump)

    def process_frame(self, frame: AudioFrame) -> VADResult:
        """Classify an AudioFrame as sustained speech, silence, or rejected transient."""
        if not isinstance(frame, AudioFrame):
            raise VADError(f"Expected AudioFrame instance, got {type(frame).__name__}")

        self._total_frames += 1
        metrics = analyze_frame_acoustics(frame)
        frame_dur_ms = float(frame.frame_duration_ms)
        threshold_db = self.effective_threshold_db

        is_transient = self._is_transient_impulse(metrics, threshold_db)
        cooldown_active = self._cooldown_remaining_ms > 0.0
        frame_active = (metrics.energy_db >= threshold_db) and not is_transient

        if is_transient:
            self._transients_rejected += 1
            self._consecutive_active_frames = 0
            self._consecutive_active_ms = 0.0
            self._cooldown_remaining_ms = self.config.transient_cooldown_ms
            if not self._is_in_speech:
                self._hangover_counter = 0
            logger.debug(
                "Rejected transient impulse | frame_index=%s crest_db=%s hf_ratio=%s cooldown_ms=%s",
                frame.frame_index,
                metrics.crest_factor_db,
                metrics.high_freq_energy_ratio,
                self._cooldown_remaining_ms,
            )
        elif cooldown_active:
            # Decrement cooldown; only allow sustained speech to accumulate if frame is clean & active,
            # while suppressing speech activation until cooldown expires.
            self._cooldown_remaining_ms = max(0.0, self._cooldown_remaining_ms - frame_dur_ms)
            if frame_active:
                self._consecutive_active_frames += 1
                self._consecutive_active_ms += frame_dur_ms
            else:
                self._consecutive_active_frames = 0
                self._consecutive_active_ms = 0.0
            if self._hangover_counter > 0:
                self._hangover_counter -= 1
            else:
                self._is_in_speech = False
        elif frame_active:
            self._consecutive_active_frames += 1
            self._consecutive_active_ms += frame_dur_ms
            if (
                self._consecutive_active_frames >= self.config.trigger_frames
                and self._consecutive_active_ms >= self.config.min_speech_duration_ms
            ):
                self._is_in_speech = True
                self._hangover_counter = self.config.hangover_frames
        else:
            self._consecutive_active_frames = 0
            self._consecutive_active_ms = 0.0
            if self._hangover_counter > 0:
                self._hangover_counter -= 1
            else:
                self._is_in_speech = False

        # Adapt noise floor only on clean non-speech, non-transient frames
        if (
            self.config.noise_floor_adaptation
            and not self._is_in_speech
            and not is_transient
            and not frame_active
        ):
            alpha = self.config.noise_floor_alpha
            updated = (1.0 - alpha) * self._noise_floor_db + alpha * metrics.energy_db
            self._noise_floor_db = max(-100.0, min(self.config.max_noise_floor_db, updated))

        self._prev_energy_db = metrics.energy_db

        margin = metrics.energy_db - threshold_db
        if self._is_in_speech:
            confidence = min(1.0, max(0.5, 0.5 + (margin / 30.0)))
        else:
            confidence = max(0.0, min(0.49, 0.5 + (margin / 30.0)))

        return VADResult(
            is_speech=self._is_in_speech,
            confidence=round(confidence, 4),
            energy_db=metrics.energy_db,
            metadata={
                "engine": "CalibratedSpeechVAD",
                "noise_floor_db": self.noise_floor_db,
                "effective_threshold_db": threshold_db,
                "is_transient": is_transient,
                "cooldown_active": cooldown_active,
                "cooldown_remaining_ms": self.cooldown_remaining_ms,
                "crest_factor_db": metrics.crest_factor_db,
                "high_freq_energy_ratio": metrics.high_freq_energy_ratio,
                "zero_crossing_rate": metrics.zero_crossing_rate,
                "consecutive_active_frames": self._consecutive_active_frames,
                "consecutive_active_ms": self._consecutive_active_ms,
                "transients_rejected": self._transients_rejected,
                "total_frames": self._total_frames,
            },
        )


class BargeInDecision(BaseModel):
    """Result of conversational barge-in evaluation on an incoming AudioFrame."""

    model_config = ConfigDict(frozen=True)

    should_barge_in: bool
    sustained_speech_ms: float
    transient_rejected: bool
    cooldown_active: bool
    confidence: float
    effective_threshold_db: float
    noise_floor_db: float
    reason: str


class BargeInDetector:
    """Stateful conversational barge-in helper rejecting claps/clicks and confirming sustained speech."""

    def __init__(self, config: Optional[VADConfig] = None) -> None:
        self.config: VADConfig = config or VADConfig()
        self.vad = CalibratedSpeechVAD(self.config)
        self._barge_in_triggered: bool = False

    def reset(self) -> None:
        self.vad.reset()
        self._barge_in_triggered = False

    def evaluate_frame(self, frame: AudioFrame) -> BargeInDecision:
        """Evaluate an AudioFrame and return whether conversational barge-in should trigger."""
        res = self.vad.process_frame(frame)
        meta = res.metadata
        sustained_ms = float(meta.get("consecutive_active_ms", 0.0))
        is_transient = bool(meta.get("is_transient", False))
        cooldown_active = bool(meta.get("cooldown_active", False))

        should_barge_in = (
            res.is_speech
            and not is_transient
            and not cooldown_active
            and sustained_ms >= self.config.barge_in_min_speech_ms
        )
        if should_barge_in:
            self._barge_in_triggered = True
            reason = "sustained_speech_confirmed"
        elif is_transient:
            reason = "transient_impulse_rejected"
        elif cooldown_active:
            reason = "transient_cooldown_active"
        elif res.is_speech:
            reason = "speech_below_barge_in_duration"
        else:
            reason = "no_speech_detected"

        return BargeInDecision(
            should_barge_in=should_barge_in,
            sustained_speech_ms=sustained_ms,
            transient_rejected=is_transient,
            cooldown_active=cooldown_active,
            confidence=res.confidence,
            effective_threshold_db=float(meta["effective_threshold_db"]),
            noise_floor_db=float(meta["noise_floor_db"]),
            reason=reason,
        )


class ClipGateResult(BaseModel):
    """Result of short-clip STT gating evaluation."""

    model_config = ConfigDict(frozen=True)

    should_transcribe: bool
    speech_frame_count: int
    total_frame_count: int
    speech_duration_ms: float
    transient_frames_rejected: int
    max_energy_db: float
    noise_floor_db: float
    reason: str


def gate_audio_clip(
    frames: Iterable[AudioFrame],
    config: Optional[VADConfig] = None,
) -> ClipGateResult:
    """Gate a short audio clip before STT transcription.

    Returns should_transcribe=True only if the clip contains sustained speech meeting
    both clip_min_speech_frames and clip_min_speech_ms after transient rejection.
    """
    cfg = config or VADConfig()
    vad = CalibratedSpeechVAD(cfg)

    total_frames = 0
    speech_frames = 0
    speech_ms = 0.0
    max_energy = -100.0

    for frame in frames:
        total_frames += 1
        res = vad.process_frame(frame)
        if res.energy_db > max_energy:
            max_energy = res.energy_db
        if res.is_speech:
            speech_frames += 1
            speech_ms += float(frame.frame_duration_ms)

    if total_frames == 0:
        return ClipGateResult(
            should_transcribe=False,
            speech_frame_count=0,
            total_frame_count=0,
            speech_duration_ms=0.0,
            transient_frames_rejected=0,
            max_energy_db=-100.0,
            noise_floor_db=vad.noise_floor_db,
            reason="empty_clip",
        )

    should_transcribe = (
        speech_frames >= cfg.clip_min_speech_frames
        and speech_ms >= cfg.clip_min_speech_ms
    )
    if should_transcribe:
        reason = "speech_gate_passed"
    elif vad.transients_rejected > 0 and speech_frames == 0:
        reason = "transient_only_rejected"
    else:
        reason = "insufficient_speech_for_stt"

    return ClipGateResult(
        should_transcribe=should_transcribe,
        speech_frame_count=speech_frames,
        total_frame_count=total_frames,
        speech_duration_ms=round(speech_ms, 2),
        transient_frames_rejected=vad.transients_rejected,
        max_energy_db=round(max_energy, 2),
        noise_floor_db=vad.noise_floor_db,
        reason=reason,
    )


__all__ = [
    "VADConfig",
    "FrameAcousticMetrics",
    "analyze_frame_acoustics",
    "CalibratedSpeechVAD",
    "BargeInDecision",
    "BargeInDetector",
    "ClipGateResult",
    "gate_audio_clip",
]

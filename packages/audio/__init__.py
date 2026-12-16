"""
Audio & Voice Activity Detection (VAD) module for SDK-9.
Owner: Satwik A (feature/audio-vad)

Public Interfaces:
- Models & Schemas: AudioConfig, AudioFrame, VADState, VADEvent, VADResult, EventEnvelope
- Audio Sources: AudioSource, MockMicrophoneSource, MockMicSource
- VAD Detectors: BaseVAD, MockVAD, EnergyVAD, SimpleVADDetector
- Device Management (Week 2, D8-9): AudioDeviceAdapter, MockAudioDeviceAdapter, DeviceInfo, PermissionState
- Lifecycle Management (Week 2, D10-11): StreamLifecycleController, StreamState, StreamLifecycleError, InvalidStateTransitionError
- Bounded Buffer (Week 2, D12-13): BoundedAudioBuffer, BackpressureStrategy, BufferTelemetry, BufferError
- Typed Exceptions: AudioError, AudioConfigError, AudioFrameValidationError, AudioSourceError,
                    VADError, AudioDeviceError, DevicePermissionError, DeviceNotFoundError,
                    StreamLifecycleError, InvalidStateTransitionError, BufferError
"""
from packages.audio.buffer import (
    BackpressureStrategy,
    BoundedAudioBuffer,
    BufferError,
    BufferTelemetry,
)
from packages.audio.decoder import (
    MAX_CONTAINER_BYTES,
    MAX_DECODED_PCM_BYTES,
    AudioContainerDecoder,
    ContainerInfo,
    DecodedAudioResult,
    decode_audio_blob,
    normalize_container_hint,
    sniff_container_format,
)
from packages.audio.device import (
    AudioDeviceAdapter,
    DeviceInfo,
    MockAudioDeviceAdapter,
    PermissionState,
)
from packages.audio.events import (
    AudioEventDispatcher,
    AudioEventType,
    AudioSessionPipeline,
)
from packages.audio.stt_bridge import (
    AudioSTTBridge,
    MultiSessionSTTBridge,
)
from packages.audio.exceptions import (
    AudioConfigError,
    AudioDecodeError,
    AudioDeviceError,
    AudioError,
    AudioFrameValidationError,
    AudioSourceError,
    DeviceNotFoundError,
    DevicePermissionError,
    VADError,
)
from packages.audio.lifecycle import (
    InvalidStateTransitionError,
    StreamLifecycleController,
    StreamLifecycleError,
    StreamState,
)
from packages.audio.mock_mic import (
    AudioSource,
    MockMicSource,
    MockMicrophoneSource,
)
from packages.audio.models import (
    AudioChunk,
    AudioConfig,
    AudioFormat,
    AudioFrame,
    EventEnvelope,
    VADEvent,
    VADResult,
    VADState,
)
from packages.audio.profiler import (
    AudioProfiler,
    LatencyStats,
    MemoryStats,
    ProfileReport,
    profile_audio_pipeline,
)
from packages.audio.vad import (
    BaseVAD,
    EnergyVAD,
    MockVAD,
    SimpleVADDetector,
)
from packages.audio.vad_calibration import (
    BargeInDecision,
    BargeInDetector,
    CalibratedSpeechVAD,
    ClipGateResult,
    FrameAcousticMetrics,
    VADConfig,
    analyze_frame_acoustics,
    gate_audio_clip,
)

__all__ = [
    # Team starter interfaces
    "AudioChunk",
    "AudioConfig",
    "AudioFormat",
    "AudioFrame",
    "VADEvent",
    "VADState",
    "MockMicrophoneSource",
    "SimpleVADDetector",
    # Extended models and shared contracts
    "VADResult",
    "EventEnvelope",
    # Sources and aliases
    "AudioSource",
    "MockMicSource",
    # VAD detector implementations
    "BaseVAD",
    "MockVAD",
    "EnergyVAD",
    # Calibrated Speech/Transient VAD & Shared Config
    "VADConfig",
    "FrameAcousticMetrics",
    "analyze_frame_acoustics",
    "CalibratedSpeechVAD",
    "BargeInDecision",
    "BargeInDetector",
    "ClipGateResult",
    "gate_audio_clip",
    # Device management (Week 2 D8-9)
    "PermissionState",
    "DeviceInfo",
    "AudioDeviceAdapter",
    "MockAudioDeviceAdapter",
    # Lifecycle controller (Week 2 D10-11)
    "StreamState",
    "StreamLifecycleController",
    "StreamLifecycleError",
    "InvalidStateTransitionError",
    # Bounded buffer (Week 2 D12-13)
    "BoundedAudioBuffer",
    "BackpressureStrategy",
    "BufferTelemetry",
    "BufferError",
    # Speech Events & Pipeline (Week 3 D15-16)
    "AudioEventType",
    "AudioEventDispatcher",
    "AudioSessionPipeline",
    # Audio-to-STT Bridge (Week 3 D19-20)
    "AudioSTTBridge",
    "MultiSessionSTTBridge",
    # Profiling & Diagnostics (Week 4 D22-24)
    "AudioProfiler",
    "ProfileReport",
    "LatencyStats",
    "MemoryStats",
    "profile_audio_pipeline",
    # Container-to-PCM decoder
    "MAX_CONTAINER_BYTES",
    "MAX_DECODED_PCM_BYTES",
    "AudioContainerDecoder",
    "ContainerInfo",
    "DecodedAudioResult",
    "decode_audio_blob",
    "normalize_container_hint",
    "sniff_container_format",
    # Error envelope exceptions
    "AudioError",
    "AudioConfigError",
    "AudioDecodeError",
    "AudioFrameValidationError",
    "AudioSourceError",
    "VADError",
    "AudioDeviceError",
    "DevicePermissionError",
    "DeviceNotFoundError",
]

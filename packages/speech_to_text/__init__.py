from packages.speech_to_text.models import (
    AccumulatedUtterance,
    AccumulatorState,
    TranscriptEvent,
    TranscriptSegment,
)
from packages.speech_to_text.fake_transcriber import FakeTranscriberService
from packages.speech_to_text.local_whisper import (
    LocalOpenWhisperTranscriber,
    LocalWhisperConfig,
    calibrate_whisper_confidence,
    create_transcriber_service,
    decode_audio_to_pcm_in_memory,
)
from packages.speech_to_text.accumulator import SegmentAccumulator
from packages.speech_to_text.preprocessor import (
    AudioPreprocessError,
    AudioPreprocessor,
)
from packages.speech_to_text.exceptions import (
    STTConnectionError,
    STTError,
    STTProviderError,
    STTQuotaExceededError,
    STTRateLimitError,
    STTTimeoutError,
    normalize_stt_exception,
)
from packages.speech_to_text.retry import BoundedRetryHandler
from packages.speech_to_text.reconciler import TranscriptReconciler
from packages.speech_to_text.orchestrator import (
    OrchestratorState,
    SpeechToTextOrchestrator,
)
from packages.speech_to_text.event_stream import TranscriptEventBridge
from packages.speech_to_text.logger import get_stt_logger
from packages.speech_to_text.benchmark import run_latency_benchmark
from packages.speech_to_text.fixtures import SyntheticAudioFixtures

__all__ = [
    "get_stt_logger",
    "run_latency_benchmark",
    "SyntheticAudioFixtures",
    "AccumulatorState",
    "TranscriptSegment",
    "AccumulatedUtterance",
    "TranscriptEvent",
    "FakeTranscriberService",
    "LocalOpenWhisperTranscriber",
    "LocalWhisperConfig",
    "create_transcriber_service",
    "decode_audio_to_pcm_in_memory",
    "calibrate_whisper_confidence",
    "SegmentAccumulator",
    "AudioPreprocessor",
    "AudioPreprocessError",
    "STTError",
    "STTTimeoutError",
    "STTProviderError",
    "STTConnectionError",
    "STTRateLimitError",
    "STTQuotaExceededError",
    "normalize_stt_exception",
    "BoundedRetryHandler",
    "TranscriptReconciler",
    "SpeechToTextOrchestrator",
    "OrchestratorState",
    "TranscriptEventBridge",
]

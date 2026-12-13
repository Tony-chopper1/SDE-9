"""
Context and Reasoning Package.

Exposes multimodal context management, opt-in screen capture, OCR/vision adapters,
bounded context building, versioned prompt templates, mock reasoning services,
and resilient LLM adapters for the AI Voice Co-Pilot.
"""
from packages.context_reasoning.models import (
    WindowContext,
    SourceReference,
    ContextItem,
    Observation,
    ScreenContext,
    ConversationTurn,
    ConversationContext,
    VersionedPromptTemplate,
    ReasoningRequest,
    ReasoningResult,
    VisionRegion,
    VisionResult,
    LLMResponse,
    CaptureConfig,
    ContextBuilderConfig,
    DesktopAnalysisResult,
)
from packages.context_reasoning.exceptions import (
    ContextReasoningError,
    CaptureDisabledError,
    SamplingRateLimitError,
    FrameSizeLimitError,
    VisionProcessingError,
    LLMError,
    LLMTimeoutError,
    LLMRetryExhaustedError,
    MalformedOutputError,
)
from packages.context_reasoning.context_manager import ContextManager
from packages.context_reasoning.prompt_manager import (
    PROMPT_VERSIONS,
    VersionedPromptManager,
    format_untrusted_block,
    sanitize_untrusted_text,
)
from packages.context_reasoning.mock_reasoning import MockReasoningService
from packages.context_reasoning.capture_adapter import CaptureAdapter, compute_frame_digest
from packages.context_reasoning.vision_adapter import (
    BaseDesktopVisionProvider,
    BaseVisionAdapter,
    MockDesktopVisionProvider,
    MockVisionAdapter,
    OllamaVisionProvider,
    OpenAICompatibleVisionProvider,
    VisionProviderConfig,
    build_sanitized_vision_prompt,
    create_desktop_vision_provider,
)
from packages.context_reasoning.context_builder import ContextBuilder, approximate_tokens
from packages.context_reasoning.llm_adapter import BaseLLMClient, MockLLMClient, LLMAdapter
from packages.context_reasoning.grounded_reasoner import GroundedReasoner
from packages.context_reasoning.latency_instrumentation import (
    STAGE_CAPTURE,
    STAGE_CONTEXT_BUILD,
    STAGE_GROUNDED_REASONING,
    STAGE_LLM_INVOKE,
    STAGE_PROMPT_RENDER,
    STAGE_VISION_OCR,
    STAGE_WORKFLOW_HANDOFF,
    LatencyInstrumenter,
    run_latency_benchmark,
)
from packages.context_reasoning.redaction import (
    RedactingLogFilter,
    contains_sensitive_text,
    get_redacting_logger,
    redact_mapping,
    redact_sensitive_text,
)
from packages.context_reasoning.workflow_proposal import (
    MockWorkflowEngine,
    WorkflowProposal,
    hand_off_to_workflow,
    handoff_proposal_to_w4,
)

__all__ = [
    # Domain Models
    "WindowContext",
    "SourceReference",
    "ContextItem",
    "Observation",
    "ScreenContext",
    "ConversationTurn",
    "ConversationContext",
    "VersionedPromptTemplate",
    "ReasoningRequest",
    "ReasoningResult",
    "VisionRegion",
    "VisionResult",
    "LLMResponse",
    "CaptureConfig",
    "ContextBuilderConfig",
    "DesktopAnalysisResult",
    "WorkflowProposal",
    # Exceptions
    "ContextReasoningError",
    "CaptureDisabledError",
    "SamplingRateLimitError",
    "FrameSizeLimitError",
    "VisionProcessingError",
    "LLMError",
    "LLMTimeoutError",
    "LLMRetryExhaustedError",
    "MalformedOutputError",
    # Core Components
    "ContextManager",
    "VersionedPromptManager",
    "PROMPT_VERSIONS",
    "MockReasoningService",
    "GroundedReasoner",
    "CaptureAdapter",
    "compute_frame_digest",
    "BaseVisionAdapter",
    "MockVisionAdapter",
    "VisionProviderConfig",
    "BaseDesktopVisionProvider",
    "MockDesktopVisionProvider",
    "OpenAICompatibleVisionProvider",
    "OllamaVisionProvider",
    "create_desktop_vision_provider",
    "build_sanitized_vision_prompt",
    "ContextBuilder",
    "approximate_tokens",
    "BaseLLMClient",
    "MockLLMClient",
    "LLMAdapter",
    "MockWorkflowEngine",
    "hand_off_to_workflow",
    "handoff_proposal_to_w4",
    "format_untrusted_block",
    "sanitize_untrusted_text",
    "redact_sensitive_text",
    "redact_mapping",
    "contains_sensitive_text",
    "RedactingLogFilter",
    "get_redacting_logger",
    "LatencyInstrumenter",
    "run_latency_benchmark",
    "STAGE_CAPTURE",
    "STAGE_VISION_OCR",
    "STAGE_CONTEXT_BUILD",
    "STAGE_PROMPT_RENDER",
    "STAGE_GROUNDED_REASONING",
    "STAGE_LLM_INVOKE",
    "STAGE_WORKFLOW_HANDOFF",
]

# Context & Reasoning Module

The **Context & Reasoning** module establishes multimodal context tracking, opt-in screen capture with sampling/size bounds, deterministic OCR vision processing, bounded context budgeting, versioned prompt template management, and resilient LLM client execution for the SDK-9 AI Voice Co-Pilot.

---

## 🏛️ Architecture & Component Overview

```mermaid
flowchart TD
    subgraph CapturePipeline["Opt-in Capture & Vision (Week 2)"]
        Cap["CaptureAdapter\n(Opt-in, Off by Default, FPS & Size Limits)"]
        Frame["Synthetic ScreenContext\n(0 Real Screenshots, Deterministic Pattern)"]
        OCR["MockVisionAdapter (BaseVisionAdapter)\n(Region Segmentation & Code OCR)"]
        Cap --> Frame
        Frame --> OCR
    end

    subgraph ContextEngine["Bounded Context & State Engine"]
        CM["ContextManager\n(Bounded History Window, 0 Leaks)"]
        CB["ContextBuilder\n(Token Budget, Stale Filter, Recency & Relevance)"]
        OCR --> CB
        CM --> CB
    end

    subgraph PromptEngine["Prompt System"]
        PM["VersionedPromptManager\n(v1.0, v1.1, v2.0 Templates)"]
        Trust["Trust Boundary Enforcement\n(Delimited Untrusted Blocks & Sanitization)"]
        CB --> PM
        PM --> Trust
    end

    subgraph LLMAdapters["LLM Execution Layer"]
        LLM["LLMAdapter (BaseLLMClient)\n(MockLLMClient Default, Timeout, Exponential Retry)"]
        Val["Structured Output Validation\n(ReasoningResult Schema & Malformed Recovery)"]
        Trust --> LLM
        LLM --> Val
    end
```

---

## 📦 Core Components & Domain Schemas

### 1. Domain Models (`models.py` & `types.ts`)
- **`ScreenContext`**:
  - Captures screen frames or visual context.
  - **Privacy-first**: `capture_enabled` defaults to `False` (opt-in only).
  - Deterministic synthetic test frame generator: `ScreenContext.create_synthetic(width, height, pattern, ...)`.
- **`CaptureConfig`**: Governs opt-in state, sampling rate limit (`max_fps`), dimension limits (`max_width`, `max_height`), and byte limits (`max_bytes`).
- **`VisionRegion` & `VisionResult`**: Segmented screen UI regions (editor, terminal, title bar) and OCR extraction result with calibrated confidence and latency.
- **`ContextBuilderConfig`**: Bounded context parameters: `token_budget` (approx. tokens), `stale_threshold_seconds` (item TTL), `screen_stale_seconds`, and `relevance_threshold`.
- **`ContextItem` & `SourceReference`**: Discrete context items with explicit trust boundary tags (`is_trusted=False` for untrusted external data).
- **`ReasoningRequest` & `ReasoningResult`**: Strictly validated request and structured decision models.
- **`LLMResponse`**: Standardized response container with parsed JSON, validated Pydantic model, latency metrics, and retry telemetry.

### 2. Opt-in Capture Adapter (`capture_adapter.py`)
- **Privacy Policy**: Screen capture is strictly opt-in and **disabled by default** (`CaptureDisabledError` raised if attempted when disabled).
- **Sampling Frequency Limits**: Enforces `max_fps` (e.g., 2.0 FPS). Throttled requests raise `SamplingRateLimitError` or return cached frames with `throttle_cached=True`.
- **Dimension and Byte Limits**: Proportional downscaling when `downscale_on_overflow=True`; enforces strict `max_bytes` byte-payload caps with `FrameSizeLimitError`.
- **Zero Real Screenshots**: Exclusively uses deterministic synthetic test patterns.

### 3. OCR and Vision Adapter (`vision_adapter.py`)
- **`BaseVisionAdapter`**: Abstract interface declaring `process_frame`, `extract_text`, and `detect_regions`.
- **`MockVisionAdapter`**: Deterministic simulation of OCR text extraction and UI region detection (code editor, terminal console, title bar) with latency tracking and configurable failure injection.

### 4. Bounded Context Builder (`context_builder.py`)
- **Token-Budget Approximation**: Approximates tokens (~4 characters/token) and enforces strict upper bound (`token_budget`).
- **Stale Filtering**: Filters out context items and screen frames exceeding time-to-live thresholds.
- **Recency & Relevance Scoring**: Evaluates keyword term overlap (`score_relevance`) and exponential age decay (`score_recency`), weighting trusted system items higher.
- **Sliding History Selection**: Preserves chronological order while selecting the most recent turns within history allowance.

### 5. Resilient LLM Adapter (`llm_adapter.py`)
- **`BaseLLMClient` & `MockLLMClient`**: Default offline mock client generating deterministic JSON responses without external keys or network calls.
- **Timeout Enforcement**: Enforces per-call timeout (`LLMTimeoutError`).
- **Exponential Backoff Retry**: Automatically retries transient errors with configurable backoff factor and retry limits (`LLMRetryExhaustedError`).
- **Structured Output Validation**: Validates model output against Pydantic schemas (e.g., `ReasoningResult`). Malformed JSON, missing fields, or invalid types raise `MalformedOutputError`.
- **Graceful Fallback Mode**: Optional `fallback_on_failure=True` yields safe, nominal responses under critical failures.

---

## ⚡ Quickstart & Usage

### End-to-End Pipeline:
```python
from packages.context_reasoning import (
    CaptureAdapter,
    CaptureConfig,
    MockVisionAdapter,
    ContextBuilder,
    ContextBuilderConfig,
    LLMAdapter,
    ReasoningResult,
    ContextManager,
)

# 1. Capture synthetic screen frame (opt-in enabled)
capture = CaptureAdapter(CaptureConfig(capture_enabled=True, max_fps=2.0))
frame = capture.capture_frame(width=1280, height=720, visible_text="def add(a, b): return a + b")

# 2. Extract OCR and UI regions
vision = MockVisionAdapter()
vision_result = vision.process_frame(frame)

# 3. Assemble bounded context
cm = ContextManager("session-001")
cm.update_active_window("VS Code", "math.py", visible_snippet=vision_result.extracted_text)
raw_context = cm.update_user_query("Calculate 25 * 4")

builder = ContextBuilder(ContextBuilderConfig(token_budget=1024))
bounded_request = builder.build_context(raw_context)

# 4. Invoke LLM with retries and structured validation
llm = LLMAdapter()
prompt = f"Query: {bounded_request.query}\nContext: {bounded_request.context.active_window.visible_snippet}"
response = llm.invoke(prompt, schema=ReasoningResult)

result: ReasoningResult = response.structured_data
print(f"Intent: {result.intent}, Planned Tool: {result.planned_tool_name}")
```

---

## 🧪 Testing, Latency & Quality Assurance

Run the full Context & Reasoning test suite (including Week 4 golden test set, redaction, consent-revocation, and latency tests in mock mode):
```bash
pytest packages/context_reasoning/tests/ -v
```

Run the Day 30 release demonstration (normal path + failure/security scenarios):
```bash
python -m packages.context_reasoning.cli --simulate
```

### Week 3 & Week 4 Additions
- **`Observation` & `GroundedReasoner` (`grounded_reasoner.py`)**: Evidence-backed reasoning with `source_references`, `"Not enough evidence..."` fallback (`NO_EVIDENCE`), stale/duplicate frame filtering, and prompt-injection defense treating screen text strictly as untrusted (`is_trusted=False`).
- **`WorkflowProposal` (`workflow_proposal.py`)**: Structured W3 -> W4 (`packages.agentic_workflow.AgentStateMachine`) handoff preserving `SourceReference` provenance and W4 safety-level gating.
- **Privacy & Redaction (`redaction.py`)**: Masks emails, Bearer/JWT tokens, provider keys, and credential assignments before text reaches prompts or logs (`RedactingLogFilter`), plus consent revocation (`ContextManager.withdraw_consent()`).
- **Per-Stage Latency Instrumentation (`latency_instrumentation.py`)**: High-resolution millisecond timings across `capture` (mean `0.089ms`), `vision_ocr` (`0.139ms`), `context_build` (`0.226ms`), `prompt_render` (`0.142ms`), `grounded_reasoning` (`0.699ms`), and `workflow_handoff` (`0.659ms`) — total mean `1.955ms`, p95 `4.475ms` across 50 mock iterations (`python -m packages.context_reasoning.latency_instrumentation`).
- **Golden Test Set & CI (`tests/golden_test_set.json`, `tests/test_golden_set.py`, `.github/workflows/ci.yml`)**: Runs in CI in deterministic mock mode.
- **Data Handling & Prompt Versions (`docs/data_handling.md`)**: Documents captured/processed/retained data, TTL/0s revocation retention, and registered prompt versions (`v1.0`, `v1.1`, `v2.0`).

### Known Limitations
- **Deterministic Mock Adapters**: `MockVisionAdapter`, `GroundedReasoner`, and `MockLLMClient` operate in deterministic offline/mock mode using keyword overlap and rule-based extraction; synonym-heavy queries without shared keywords return `NO_EVIDENCE`.
- **Pattern-Based Redaction**: `redact_sensitive_text` targets standard email, Bearer/JWT, provider token prefixes, and `key=value` secrets; arbitrary unformatted secrets without recognizable delimiters/prefixes are outside regex coverage.
- **Ephemeral In-Memory State**: Session state (`history`, `screen_context`, `observations`, `context_items`) resides purely in memory unless callers serialize via `ContextManager.to_dict()` / `to_json()`.

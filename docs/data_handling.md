# Data Handling, Privacy & Prompt Version Record (`packages/context_reasoning`)

This document specifies exactly what data the SDK-9 **Context & Reasoning** module captures, how it is processed, what is retained (and for how long), how consent revocation works, and the versioned prompt templates in use.

---

## 1. What Is Captured

| Data Category | Source Component | Opt-In / Default State | Notes |
|---|---|---|---|
| **User Query / Transcript** | `ContextManager.update_user_query`, `ConversationTurn` | Active during session | Spoken/typed developer query text. |
| **Active Window Metadata** | `WindowContext` | Active during session | `app_name`, `window_title`, `app_type`, optional `visible_snippet`, optional `url`. |
| **Screen Frames** | `CaptureAdapter` -> `ScreenContext` | **Strictly Opt-In (`capture_enabled=False` by default)** | Uses deterministic synthetic frames (`is_synthetic=True`) in mock/test/CI runs. **No real screenshots or personal images are committed.** |
| **OCR Observations & Context Items** | `MockVisionAdapter` -> `Observation`, `ContextItem` | Derived only from captured frames / attached context | Tagged with `SourceReference` (`is_trusted=False` for screen sources). |
| **Operational Telemetry** | `CaptureAdapter`, `ContextBuilder`, `LatencyInstrumenter` | Always active (non-PII counters & timings) | Frame dimensions, byte counts, stale/duplicate drop counts, per-stage `latency_ms`. |

---

## 2. How Data Is Processed

1. **Consent Gate (`CaptureAdapter`, `ContextManager`)**
   - Screen capture is blocked (`CaptureDisabledError` / `PermissionError`) unless explicitly enabled (`enable()` / `set_capture_enabled(True)`).
2. **Stale & Duplicate Filtering (`CaptureAdapter`, `ContextBuilder`, `GroundedReasoner`)**
   - Frames and observations older than the configured TTL (`screen_stale_seconds`, default `60.0s`) are dropped.
   - Consecutive identical frames (checked via SHA-256 content digest `compute_frame_digest` and `frame_id`) and duplicate observations (`is_duplicate=True` or repeated content) are dropped.
3. **PII & Secret Redaction (`packages/context_reasoning/redaction.py`)**
   - Before text enters any rendered prompt (`VersionedPromptManager.render_prompt`), bounded request (`ContextBuilder.build_context`), LLM call (`LLMAdapter.invoke`), grounded response (`GroundedReasoner`), or logger (`RedactingLogFilter` / `get_redacting_logger`), sensitive values are masked:
     - Emails -> `[REDACTED_EMAIL]`
     - Bearer tokens, JWTs (`eyJ...`), and provider tokens (`sk-...`, `ghp_...`, `AIza...`, `xoxb-...`, `AKIA...`) -> `[REDACTED_TOKEN]`
     - Credential assignments (`token=...`, `api_key=...`, `password=...`, `secret=...`) -> `[REDACTED_SECRET]`
4. **Trust Boundaries & Prompt-Injection Defense (`VersionedPromptManager`, `GroundedReasoner`)**
   - Screen text and user queries are wrapped inside `<<<UNTRUSTED_SCREEN_CONTENT>>>` / `<<<UNTRUSTED_USER_QUERY>>>` delimiters and sanitized against delimiter breakouts (`sanitize_untrusted_text`).
   - `GroundedReasoner` enforces `is_trusted=False` on all screen `SourceReference`s, strips/blocks embedded instruction overrides, never triggers tools or `WorkflowProposal`s from screen text, and returns `"Not enough evidence..."` (`NO_EVIDENCE`) when context is insufficient.
5. **Per-Stage Latency Instrumentation (`LatencyInstrumenter`)**
   - Records high-resolution timings (`perf_counter`) per stage (`capture`, `vision_ocr`, `context_build`, `prompt_render`, `grounded_reasoning`, `filter_observations`, `sanitize_and_match`, `synthesize_response`) in milliseconds.

---

## 3. What Is Retained and For How Long

| Stored State | Storage Location | Retention Duration ("How Long") | Deletion / Purge Trigger |
|---|---|---|---|
| **Active `ScreenContext` & Cached Frame** | In-memory (`ContextManager`, `CaptureAdapter`) | **Up to `60 seconds`** (`ContextBuilderConfig.screen_stale_seconds`, default `60.0s`); overwritten on next capture. **Never persisted to disk (0s disk retention).** | TTL expiry (>60s), `reset()`, or `withdraw_consent()`. |
| **Session `Observation`s** | In-memory (`ContextManager._observations`) | **Up to `60 seconds`** (`GroundedReasoner.max_observation_age_seconds`, default `60.0s`) or end of session. **Never persisted to disk.** | TTL expiry (>60s), `reset()`, or `withdraw_consent()`. |
| **`ContextItem` Snippets** | In-memory (`ConversationContext.context_items`) | **Up to `300 seconds`** (`ContextBuilderConfig.stale_threshold_seconds`, default `300.0s`) or end of session. | TTL expiry (>300s), `reset()`, or `withdraw_consent()`. |
| **Dialogue History (`history`)** | In-memory bounded sliding window | **Session lifetime only**, bounded by `ContextManager.max_turns` (default `100` turns) and `ContextBuilderConfig.max_history_turns` (default `20` turns). | Sliding-window eviction, `clear_history()`, `reset()`, or `withdraw_consent()`. |
| **Application Logs** | Stream/memory logging via `RedactingLogFilter` | Process/session lifetime (CI stdout only); PII/secrets masked before formatting. | Process termination. |
| **W4 Workflow Handoffs (`WorkflowProposal`)** | In-memory (`AgentStateMachine`) | Session/plan execution lifetime; carries only `SourceReference` metadata and safe tool parameters. | Plan completion/rejection or session cleanup. |

---

## 4. Consent Revocation Guarantees

Calling `ContextManager.withdraw_consent()` (alias `revoke_consent()`, or `set_capture_enabled(False)`) immediately:
1. Sets `capture_enabled = False` on both `ContextManager` and any attached `CaptureAdapter`.
2. Causes all subsequent capture/store attempts (`capture_synthetic_frame`, `update_screen_context`, `add_observation`, `CaptureAdapter.capture_frame`) to fail closed (`PermissionError` / `CaptureDisabledError`).
3. Clears all stored context in memory (`screen_context = None`, `history = []`, `context_items = []`, `user_query = ""`, `_observations = []`, `active_window = WindowContext()`, `CaptureAdapter._last_frame = None`) with **0-second post-revocation retention**.

Verified by `packages/context_reasoning/tests/test_consent_revocation.py` and `packages/context_reasoning/tests/test_week3_reasoning.py`.

---

## 5. Measured Per-Stage Latency (Mock Mode, 50 Iterations)

Measured via `python -m packages.context_reasoning.latency_instrumentation`:

| Stage | Min (ms) | Mean (ms) | p95 (ms) | Max (ms) |
|---|---|---|---|---|
| `capture` | 0.050 | 0.089 | 0.144 | 0.431 |
| `vision_ocr` | 0.082 | 0.139 | 0.227 | 0.314 |
| `context_build` | 0.119 | 0.226 | 0.653 | 1.001 |
| `prompt_render` | 0.083 | 0.142 | 0.274 | 0.620 |
| `grounded_reasoning` | 0.232 | 0.699 | 2.151 | 9.750 |
| `workflow_handoff` | 0.338 | 0.659 | 1.456 | 2.853 |
| **`total_ms`** | **0.919** | **1.955** | **4.475** | **10.974** |

---

## 6. Prompt Versions Record

All prompt templates are registered and versioned in `packages/context_reasoning/prompt_manager.py` via `VersionedPromptManager` (schema: `VersionedPromptTemplate` in `models.py`):

| Version | Constant / Registration | Purpose & Behavior | Trust & Safety Controls |
|---|---|---|---|
| **`v1.0`** *(default)* | `DEFAULT_V1_0_TEMPLATE` | Baseline contextual Q&A and code/error assistance. | `[TRUSTED SYSTEM DIRECTIVE]`, `[SECURITY BOUNDARY]`, `<<<UNTRUSTED_SCREEN_CONTENT>>>`, `<<<UNTRUSTED_CONVERSATION_HISTORY>>>`, `<<<UNTRUSTED_USER_QUERY>>>`, delimiter escaping + PII redaction. |
| **`v1.1`** | `DEFAULT_V1_1_TEMPLATE` | Tool-oriented intent classification (`file.search`, `file.move`, `calc.evaluate`). | Same untrusted delimiter boundaries + PII redaction + structured decision output fields. |
| **`v2.0`** | `DEFAULT_V2_0_TEMPLATE` | Enterprise safety-gated agentic planning aligned with W4 Safety Levels `A`–`D`. | Same untrusted delimiter boundaries + PII redaction + explicit Level `A`/`B`/`C`/`D` approval rules. |

---

## 7. Known Limitations

- **Mock/Rule-Based Grounding & Vision**: In offline/CI mock mode, `MockVisionAdapter`, `GroundedReasoner`, and `MockLLMClient` use deterministic rule-based OCR and keyword-overlap matching rather than a live multimodal VLM; semantic paraphrasing without shared keywords may return `NO_EVIDENCE` (`"Not enough evidence..."`).
- **Regex-Based Redaction**: `redact_sensitive_text` masks structured patterns (emails, Bearer/JWT tokens, known `sk-`/`ghp_`/`AIza`/`AKIA` prefixes, and `key=value` secret assignments); arbitrary unstructured secrets without recognizable prefixes or keys may not be detected.
- **In-Memory Ephemeral State**: `ContextManager` stores session context purely in process memory (`to_dict`/`to_json` are provided for caller-managed persistence); process restarts discard active context unless serialized externally.
- **Keyword Overlap Heuristic**: `GroundedReasoner._relevance` relies on stopword-filtered token overlap (`min_match_ratio=0.3` by default), so synonyms without overlapping tokens are treated conservatively as insufficient evidence.

"""Tests for per-stage latency instrumentation in Context & Reasoning."""

from __future__ import annotations

from packages.context_reasoning import (
    STAGE_CAPTURE,
    STAGE_CONTEXT_BUILD,
    STAGE_GROUNDED_REASONING,
    STAGE_PROMPT_RENDER,
    STAGE_VISION_OCR,
    CaptureAdapter,
    CaptureConfig,
    ContextBuilder,
    ContextBuilderConfig,
    ConversationContext,
    GroundedReasoner,
    LatencyInstrumenter,
    MockVisionAdapter,
    ReasoningRequest,
    VersionedPromptManager,
    PROMPT_VERSIONS,
    run_latency_benchmark,
)


def test_grounded_reasoner_reports_per_stage_latency() -> None:
    capture = CaptureAdapter(CaptureConfig(capture_enabled=True))
    vision = MockVisionAdapter(simulated_latency_ms=1.0)
    builder = ContextBuilder(ContextBuilderConfig(token_budget=1024))
    pm = VersionedPromptManager()
    reasoner = GroundedReasoner()

    pipeline_timer = LatencyInstrumenter()

    with pipeline_timer.stage(STAGE_CAPTURE):
        frame = capture.capture_frame(visible_text="ValueError: invalid port in config.py")

    with pipeline_timer.stage(STAGE_VISION_OCR):
        vision_res = vision.process_frame(frame)

    with pipeline_timer.stage(STAGE_CONTEXT_BUILD):
        req_ctx = builder.build_context(
            ConversationContext(
                session_id="lat-1",
                user_query="Why did ValueError happen in config.py?",
                screen_context=frame,
            )
        )

    with pipeline_timer.stage(STAGE_PROMPT_RENDER):
        _ = pm.render_prompt(snippet=vision_res.extracted_text, query=req_ctx.query)

    with pipeline_timer.stage(STAGE_GROUNDED_REASONING):
        result = reasoner.reason(
            ReasoningRequest(
                session_id="lat-1",
                query=req_ctx.query,
                observations=vision_res.observations,
            )
        )

    pipeline_ms = pipeline_timer.report_ms()
    assert STAGE_CAPTURE in pipeline_ms
    assert STAGE_VISION_OCR in pipeline_ms
    assert STAGE_CONTEXT_BUILD in pipeline_ms
    assert STAGE_PROMPT_RENDER in pipeline_ms
    assert STAGE_GROUNDED_REASONING in pipeline_ms
    assert pipeline_ms["total_ms"] >= 0.0

    # ContextBuilder stage timings
    assert "latency_ms" in req_ctx.metadata
    assert "context_build" in req_ctx.metadata["latency_ms"]

    # GroundedReasoner internal per-stage timings
    reasoner_lat = result.metadata["latency_ms"]
    assert "filter_observations" in reasoner_lat
    assert "sanitize_and_match" in reasoner_lat
    assert "synthesize_response" in reasoner_lat
    assert reasoner_lat["total_ms"] >= 0.0
    assert "total=" in pipeline_timer.format_report()


def test_latency_benchmark_and_prompt_version_record() -> None:
    stats = run_latency_benchmark(iterations=10)
    for stage in (
        STAGE_CAPTURE,
        STAGE_VISION_OCR,
        STAGE_CONTEXT_BUILD,
        STAGE_PROMPT_RENDER,
        STAGE_GROUNDED_REASONING,
        "workflow_handoff",
        "total_ms",
    ):
        assert stage in stats
        assert stats[stage]["mean_ms"] >= 0.0
        assert stats[stage]["p95_ms"] >= stats[stage]["min_ms"]

    pm = VersionedPromptManager()
    record = pm.get_version_record()
    assert set(record.keys()) >= {"v1.0", "v1.1", "v2.0"}
    assert "v1.0" in PROMPT_VERSIONS
    assert record["v1.0"]["is_default"] is True


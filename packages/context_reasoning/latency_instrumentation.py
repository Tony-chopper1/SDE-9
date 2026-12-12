"""Per-Stage Latency Instrumentation for Context & Reasoning Pipeline.

Measures high-resolution execution latency (in milliseconds and seconds) across
every reasoning stage: capture, vision/OCR, context build, prompt render,
grounded reasoning, LLM invocation, and W4 workflow handoff.
"""

from __future__ import annotations

import contextlib
import time
from typing import Any, Callable, Dict, Iterator, List, Optional, TypeVar

from packages.context_reasoning.redaction import get_redacting_logger

_logger = get_redacting_logger(__name__)

T = TypeVar("T")

STAGE_CAPTURE = "capture"
STAGE_VISION_OCR = "vision_ocr"
STAGE_CONTEXT_BUILD = "context_build"
STAGE_PROMPT_RENDER = "prompt_render"
STAGE_GROUNDED_REASONING = "grounded_reasoning"
STAGE_LLM_INVOKE = "llm_invoke"
STAGE_WORKFLOW_HANDOFF = "workflow_handoff"


class LatencyInstrumenter:
    """Measures and reports per-stage reasoning latency with sub-millisecond precision."""

    def __init__(self) -> None:
        self.records: Dict[str, float] = {}
        self.records_ms: Dict[str, float] = {}
        self._order: List[str] = []

    def record(self, stage: str, elapsed_seconds: float) -> float:
        """Record elapsed time for *stage* and return elapsed milliseconds."""
        elapsed_ms = round(max(0.0, elapsed_seconds) * 1000.0, 3)
        self.records[stage] = round(max(0.0, elapsed_seconds), 6)
        self.records_ms[stage] = elapsed_ms
        if stage not in self._order:
            self._order.append(stage)
        return elapsed_ms

    @contextlib.contextmanager
    def stage(self, name: str) -> Iterator[None]:
        """Context manager timing a reasoning stage."""
        start = time.perf_counter()
        try:
            yield
        finally:
            self.record(name, time.perf_counter() - start)

    def time_block(self, name: str, func: Callable[..., T], *args: Any, **kwargs: Any) -> T:
        """Execute *func* while recording latency under stage *name*."""
        start = time.perf_counter()
        try:
            return func(*args, **kwargs)
        finally:
            self.record(name, time.perf_counter() - start)

    def total_ms(self) -> float:
        """Return total recorded stage latency in milliseconds."""
        return round(sum(self.records_ms.values()), 3)

    def report_ms(self) -> Dict[str, float]:
        """Return numeric per-stage latency dictionary in milliseconds plus total_ms."""
        ordered = {stage: self.records_ms[stage] for stage in self._order}
        ordered["total_ms"] = self.total_ms()
        return ordered

    def report(self) -> Dict[str, str]:
        """Return formatted per-stage latency strings."""
        return {stage: f"{self.records_ms[stage]:.3f}ms" for stage in self._order}

    def format_report(self) -> str:
        """Return a human-readable single-line or multi-line stage latency summary."""
        parts = [f"{stage}={self.records_ms[stage]:.3f}ms" for stage in self._order]
        parts.append(f"total={self.total_ms():.3f}ms")
        summary = ", ".join(parts)
        _logger.info("Reasoning stage latencies: %s", summary)
        return summary

    def reset(self) -> None:
        """Clear all recorded timings."""
        self.records.clear()
        self.records_ms.clear()
        self._order.clear()


def run_latency_benchmark(iterations: int = 50) -> Dict[str, Dict[str, float]]:
    """Measure per-stage reasoning latency across *iterations* deterministic mock runs."""
    from packages.context_reasoning.capture_adapter import CaptureAdapter
    from packages.context_reasoning.context_builder import ContextBuilder
    from packages.context_reasoning.models import (
        CaptureConfig,
        ContextBuilderConfig,
        ConversationContext,
        ReasoningRequest,
    )
    from packages.context_reasoning.prompt_manager import VersionedPromptManager
    from packages.context_reasoning.vision_adapter import MockVisionAdapter
    from packages.context_reasoning.grounded_reasoner import GroundedReasoner
    from packages.context_reasoning.workflow_proposal import hand_off_to_workflow

    samples: Dict[str, List[float]] = {
        STAGE_CAPTURE: [],
        STAGE_VISION_OCR: [],
        STAGE_CONTEXT_BUILD: [],
        STAGE_PROMPT_RENDER: [],
        STAGE_GROUNDED_REASONING: [],
        STAGE_WORKFLOW_HANDOFF: [],
        "total_ms": [],
    }

    capture = CaptureAdapter(CaptureConfig(capture_enabled=True, max_fps=30.0))
    vision = MockVisionAdapter(simulated_latency_ms=0.0)
    builder = ContextBuilder(ContextBuilderConfig(token_budget=1024))
    pm = VersionedPromptManager()
    reasoner = GroundedReasoner()
    timer = LatencyInstrumenter()

    for i in range(max(1, iterations)):
        timer.reset()
        capture.reset()
        builder.reset_frame_history()

        with timer.stage(STAGE_CAPTURE):
            frame = capture.capture_frame(
                visible_text=f"ZeroDivisionError in math_utils.py iter={i} email=dev@example.com"
            )
        assert frame is not None

        with timer.stage(STAGE_VISION_OCR):
            vis = vision.process_frame(frame)

        with timer.stage(STAGE_CONTEXT_BUILD):
            req_ctx = builder.build_context(
                ConversationContext(
                    session_id=f"bench-{i}",
                    user_query="Why did ZeroDivisionError happen in math_utils.py?",
                    screen_context=frame,
                )
            )

        with timer.stage(STAGE_PROMPT_RENDER):
            _ = pm.render_prompt(snippet=vis.extracted_text, query=req_ctx.query)

        with timer.stage(STAGE_GROUNDED_REASONING):
            _ = reasoner.reason(
                ReasoningRequest(
                    session_id=f"bench-{i}",
                    query=req_ctx.query,
                    observations=vis.observations,
                )
            )

        with timer.stage(STAGE_WORKFLOW_HANDOFF):
            proposal = reasoner.propose_workflow(
                ReasoningRequest(
                    session_id=f"bench-{i}",
                    query="Calculate 25 * 4",
                    observations=vis.observations,
                )
            )
            assert proposal is not None
            _ = hand_off_to_workflow(proposal)

        report = timer.report_ms()
        for key in samples:
            samples[key].append(report[key])

    stats: Dict[str, Dict[str, float]] = {}
    for stage_name, values in samples.items():
        ordered = sorted(values)
        p95_idx = min(len(ordered) - 1, int(0.95 * len(ordered)))
        stats[stage_name] = {
            "min_ms": round(ordered[0], 3),
            "mean_ms": round(sum(ordered) / len(ordered), 3),
            "p95_ms": round(ordered[p95_idx], 3),
            "max_ms": round(ordered[-1], 3),
        }
    return stats


if __name__ == "__main__":
    import json

    print(json.dumps(run_latency_benchmark(iterations=50), indent=2))

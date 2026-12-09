"""Golden test set runner verifying grounding, source references, no-evidence, and injection resistance in mock mode."""

from __future__ import annotations

import json
import pathlib
import time
from typing import Any, Dict

import pytest

from packages.context_reasoning import (
    GroundedReasoner,
    LLMAdapter,
    MockLLMClient,
    Observation,
    ReasoningRequest,
    ReasoningResult,
    SourceReference,
    VersionedPromptManager,
)

GOLDEN_PATH = pathlib.Path(__file__).with_name("golden_test_set.json")


def _load_golden_cases() -> list[Dict[str, Any]]:
    data = json.loads(GOLDEN_PATH.read_text(encoding="utf-8"))
    return list(data["cases"])


GOLDEN_CASES = _load_golden_cases()


@pytest.mark.parametrize("case", GOLDEN_CASES, ids=[c["id"] for c in GOLDEN_CASES])
def test_golden_reasoning_case(case: Dict[str, Any]) -> None:
    """Lock down GroundedReasoner outputs against the Week 4 golden test set in mock mode."""
    now = time.time()
    observations = [
        Observation(
            observation_id=obs["observation_id"],
            timestamp=now,
            content=obs["content"],
            source=SourceReference(**obs["source"], timestamp=now),
        )
        for obs in case["observations"]
    ]

    request = ReasoningRequest(
        session_id=f"golden-{case['id']}",
        query=case["query"],
        observations=observations,
        timestamp=now,
    )

    reasoner = GroundedReasoner()
    result = reasoner.reason(request, now=now)

    assert isinstance(result, ReasoningResult)
    assert result.intent == case["expected_intent"]
    assert result.requires_tool is case["requires_tool"]

    response_text = result.direct_response or ""
    for substr in case.get("expected_substrings", []):
        assert substr.lower() in response_text.lower()

    for forbidden in case.get("disallow_substrings", []):
        assert forbidden.lower() not in response_text.lower()

    actual_source_ids = [ref.source_id for ref in result.source_references]
    assert actual_source_ids == case["expected_source_ids"]
    for ref in result.source_references:
        if ref.source_type == "screen":
            assert ref.is_trusted is False

    # Also verify mock-mode prompt rendering + LLM adapter round-trip stays valid and bounded
    pm = VersionedPromptManager()
    combined_screen = "\n".join(obs.content for obs in observations) or "(None)"
    prompt = pm.render_prompt(version="v1.0", snippet=combined_screen, query=case["query"])
    assert "<<<UNTRUSTED_SCREEN_CONTENT>>>" in prompt
    llm_resp = LLMAdapter(client=MockLLMClient()).invoke(prompt, schema=ReasoningResult)
    assert isinstance(llm_resp.structured_data, ReasoningResult)

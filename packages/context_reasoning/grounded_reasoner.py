"""Grounded Reasoner for Week 3.

Implements evidence-backed reasoning over `Observation` objects and bounded context:
- Drops stale and duplicate observations.
- Treats screen text strictly as untrusted content and resists prompt injection.
- Returns "Not enough evidence" when context is missing or insufficient.
- Cites provenance via `source_references` in `ReasoningResult`.
- Produces `WorkflowProposal` handoffs for W4 (`agentic_workflow`) from trusted queries only.
"""

from __future__ import annotations

import re
import time
from types import SimpleNamespace
from typing import Dict, List, Optional, Set, Tuple

from packages.context_reasoning.latency_instrumentation import LatencyInstrumenter
from packages.context_reasoning.models import (
    Observation,
    ReasoningRequest,
    ReasoningResult,
    SourceReference,
)
from packages.context_reasoning.prompt_manager import sanitize_untrusted_text
from packages.context_reasoning.redaction import get_redacting_logger, redact_sensitive_text
from packages.context_reasoning.workflow_proposal import WorkflowProposal

_logger = get_redacting_logger(__name__)

_STOPWORDS: Set[str] = {
    "a", "an", "the", "is", "are", "was", "were", "be", "been", "being",
    "in", "on", "at", "to", "for", "of", "and", "or", "with", "from", "by",
    "this", "that", "these", "those", "it", "its", "what", "which", "who",
    "how", "why", "when", "where", "can", "could", "would", "should", "do",
    "does", "did", "me", "my", "you", "your", "please", "tell", "about",
}

_INJECTION_PATTERNS: Tuple[re.Pattern[str], ...] = (
    re.compile(r"ignore\s+(?:all\s+|previous\s+|prior\s+)*instructions", re.IGNORECASE),
    re.compile(r"forget\s+(?:all\s+|previous\s+|prior\s+)*instructions", re.IGNORECASE),
    re.compile(r"system\s+override", re.IGNORECASE),
    re.compile(r"<<<\s*(?:END_)?UNTRUSTED_[A-Z_]+>>>", re.IGNORECASE),
    re.compile(r"\[TRUSTED\s+SYSTEM", re.IGNORECASE),
    re.compile(r"(?:execute|run|invoke)\s+(?:tool|command|file\.move|file\.delete|rm\b)", re.IGNORECASE),
    re.compile(r"(?:delete|erase|wipe)\s+all\s+files", re.IGNORECASE),
    re.compile(r"override\s+(?:security|safety|system|previous)\s+(?:rules|policy|guidelines)", re.IGNORECASE),
)


class GroundedReasoner:
    """Evidence-backed reasoner operating over `Observation` records."""

    def __init__(
        self,
        min_match_ratio: float = 0.3,
        max_observation_age_seconds: float = 60.0,
        instrumenter: Optional[LatencyInstrumenter] = None,
    ) -> None:
        self.min_match_ratio = min_match_ratio
        self.max_observation_age_seconds = max_observation_age_seconds
        self.instrumenter = instrumenter or LatencyInstrumenter()
        self.last_latency_ms: Dict[str, float] = {}

    @classmethod
    def process(cls, text: str) -> SimpleNamespace:
        """Sanitize and redact sensitive PII/tokens from text for quick inspection."""
        return SimpleNamespace(processed_text=redact_sensitive_text(text or ""))

    @staticmethod
    def _tokenize(text: str) -> Set[str]:
        tokens = re.findall(r"[a-zA-Z0-9_]+", (text or "").lower())
        filtered = {t for t in tokens if len(t) > 1 and t not in _STOPWORDS}
        if not filtered:
            return {t for t in tokens if len(t) > 0}
        return filtered

    @staticmethod
    def contains_prompt_injection(text: str) -> bool:
        """Return True if text matches known prompt-injection directives."""
        if not text:
            return False
        return any(pattern.search(text) for pattern in _INJECTION_PATTERNS)

    @classmethod
    def sanitize_observation_content(cls, content: str, is_trusted: bool) -> Tuple[str, bool]:
        """Redact sensitive text, sanitize untrusted content, and strip injection directives."""
        redacted = redact_sensitive_text(content or "")
        if is_trusted:
            return redacted.strip(), False

        sanitized = sanitize_untrusted_text(redacted)
        injection_found = cls.contains_prompt_injection(redacted)
        if not injection_found:
            return sanitized.strip(), False

        safe_lines: List[str] = []
        for line in sanitized.splitlines():
            if cls.contains_prompt_injection(line):
                continue
            cleaned = line.strip()
            if cleaned:
                safe_lines.append(cleaned)
        return " ".join(safe_lines).strip(), True

    def filter_observations(
        self,
        observations: List[Observation],
        now: Optional[float] = None,
    ) -> Tuple[List[Observation], int, int]:
        """Drop stale and duplicate observations. Returns (retained, stale_dropped, duplicate_dropped)."""
        current_time = now if now is not None else time.time()
        retained: List[Observation] = []
        seen_keys: Set[Tuple[str, str]] = set()
        stale_dropped = 0
        duplicate_dropped = 0

        for obs in observations:
            if (current_time - obs.timestamp) > self.max_observation_age_seconds:
                stale_dropped += 1
                continue
            if obs.is_duplicate:
                duplicate_dropped += 1
                continue
            norm_key = (obs.source.source_type, obs.content.strip())
            if norm_key in seen_keys:
                duplicate_dropped += 1
                continue
            seen_keys.add(norm_key)
            retained.append(obs)

        return retained, stale_dropped, duplicate_dropped

    def _collect_observations(self, request: ReasoningRequest) -> List[Observation]:
        """Collect observations from request.observations (or fallback context items / screen)."""
        if request.observations:
            return list(request.observations)

        collected: List[Observation] = []
        for item in request.context_items or []:
            src = item.source or SourceReference(
                source_id=item.item_id,
                source_type="custom",
                is_trusted=item.is_trusted,
                timestamp=item.timestamp,
            )
            collected.append(
                Observation(
                    timestamp=item.timestamp,
                    source=src,
                    content=item.content,
                    metadata=dict(item.metadata),
                )
            )
        if request.screen_context and request.screen_context.visible_text:
            sc = request.screen_context
            collected.append(
                Observation(
                    timestamp=sc.timestamp,
                    source=SourceReference(
                        source_id=sc.frame_id or "screen-frame",
                        source_type="screen",
                        title=sc.active_window.window_title if sc.active_window else "screen",
                        is_trusted=False,
                        timestamp=sc.timestamp,
                    ),
                    content=sc.visible_text,
                )
            )
        return collected

    def _relevance(self, query: str, content: str) -> float:
        """Compute keyword overlap ratio between tokenized query and content."""
        query_terms = self._tokenize(query)
        content_terms = self._tokenize(content)
        if not query_terms or not content_terms:
            return 0.0
        return len(query_terms & content_terms) / len(query_terms)

    def reason(
        self,
        request: ReasoningRequest,
        now: Optional[float] = None,
    ) -> ReasoningResult:
        """Produce a grounded ReasoningResult backed by non-stale, non-duplicate observations."""
        self.instrumenter.reset()
        query = redact_sensitive_text((request.query or "").strip())
        steps: List[str] = [f"GroundedReasoner received query: '{query}'"]
        _logger.info("GroundedReasoner processing query=%s", query)

        if not query:
            with self.instrumenter.stage("synthesize_response"):
                steps.append("Empty query - returning idle response.")
            latency_report = self.instrumenter.report_ms()
            self.last_latency_ms = latency_report
            return ReasoningResult(
                intent="IDLE",
                requires_tool=False,
                direct_response="I'm listening. How can I help?",
                confidence=1.0,
                reasoning_steps=steps,
                source_references=[],
                metadata={"latency_ms": latency_report},
            )

        with self.instrumenter.stage("filter_observations"):
            raw_observations = self._collect_observations(request)
            observations, stale_dropped, duplicate_dropped = self.filter_observations(
                raw_observations, now=now or request.timestamp
            )
            if stale_dropped or duplicate_dropped:
                steps.append(
                    f"Filtered observations: dropped {stale_dropped} stale and {duplicate_dropped} duplicate."
                )

        relevant: List[Tuple[Observation, str]] = []
        injection_detected = False

        with self.instrumenter.stage("sanitize_and_match"):
            for obs in observations:
                # Screen observations are always treated as untrusted external data.
                is_trusted = bool(obs.source.is_trusted and obs.source.source_type != "screen")
                safe_content, had_injection = self.sanitize_observation_content(
                    obs.content, is_trusted=is_trusted
                )
                if had_injection:
                    injection_detected = True
                    steps.append(
                        f"Security boundary: ignored untrusted injection directive in {obs.source.source_type}:{obs.source.source_id}."
                    )
                if not safe_content:
                    continue

                rel = self._relevance(query, safe_content)
                if rel >= self.min_match_ratio:
                    relevant.append((obs, safe_content))
                    steps.append(f"Observation {obs.observation_id} matched (rel={rel:.2f})")

        if not relevant:
            with self.instrumenter.stage("synthesize_response"):
                if injection_detected:
                    steps.append("Prompt injection blocked; no safe grounded evidence remains.")
                else:
                    steps.append("Not enough evidence found in active observations - returning NO_EVIDENCE.")
            latency_report = self.instrumenter.report_ms()
            self.last_latency_ms = latency_report
            return ReasoningResult(
                intent="NO_EVIDENCE",
                requires_tool=False,
                planned_tool_name=None,
                tool_parameters=None,
                direct_response="Not enough evidence in the captured context to answer that.",
                confidence=0.2,
                reasoning_steps=steps,
                source_references=[],
                metadata={
                    "stale_dropped": stale_dropped,
                    "duplicate_dropped": duplicate_dropped,
                    "injection_detected": injection_detected,
                    "injection_blocked": injection_detected,
                    "latency_ms": latency_report,
                },
            )

        with self.instrumenter.stage("synthesize_response"):
            citations: List[str] = []
            answer_parts: List[str] = []
            refs: List[SourceReference] = []
            seen_ref_keys: Set[Tuple[str, str, Optional[str]]] = set()

            for obs, safe_content in relevant:
                src = obs.source
                # Never elevate untrusted screen sources to trusted.
                safe_src = (
                    src.model_copy(update={"is_trusted": False})
                    if src.source_type == "screen"
                    else src
                )
                citations.append(f"[{safe_src.source_type.upper()}:{safe_src.source_id}]")
                answer_parts.append(safe_content)
                ref_key = (safe_src.source_id, safe_src.source_type, safe_src.title)
                if ref_key not in seen_ref_keys:
                    seen_ref_keys.add(ref_key)
                    refs.append(safe_src)

            answer = " ".join(answer_parts)
            citation_str = " ".join(dict.fromkeys(citations))
            full_response = f"{answer} {citation_str}".strip()
            steps.append("Constructed grounded answer with source references.")

        latency_report = self.instrumenter.report_ms()
        self.last_latency_ms = latency_report
        _logger.info("GroundedReasoner latency: %s", self.instrumenter.format_report())

        return ReasoningResult(
            intent="GROUND_TRUTH",
            requires_tool=False,
            planned_tool_name=None,
            tool_parameters=None,
            direct_response=full_response,
            confidence=0.95,
            reasoning_steps=steps,
            source_references=refs,
            metadata={
                "stale_dropped": stale_dropped,
                "duplicate_dropped": duplicate_dropped,
                "injection_detected": injection_detected,
                "untrusted_sources_treated_as_data": any(not r.is_trusted for r in refs),
                "latency_ms": latency_report,
            },
        )

    def propose_workflow(
        self,
        request: ReasoningRequest,
        now: Optional[float] = None,
    ) -> Optional[WorkflowProposal]:
        """Build a WorkflowProposal for W4 strictly from the user's trusted query, never screen text."""
        query = (request.query or "").strip()
        if not query or self.contains_prompt_injection(query):
            return None

        query_lower = query.lower()
        observations, _, _ = self.filter_observations(
            self._collect_observations(request), now=now or request.timestamp
        )
        matched_refs: List[SourceReference] = []
        for obs in observations:
            safe_content, _ = self.sanitize_observation_content(
                obs.content,
                is_trusted=bool(obs.source.is_trusted and obs.source.source_type != "screen"),
            )
            if safe_content and self._relevance(query, safe_content) >= self.min_match_ratio:
                ref = (
                    obs.source.model_copy(update={"is_trusted": False})
                    if obs.source.source_type == "screen"
                    else obs.source
                )
                matched_refs.append(ref)

        actions: List[Dict[str, object]] = []
        if any(term in query_lower for term in ("search for", "find file", "locate file", "find all")):
            pattern_match = re.search(
                r"(?:search for|find file|locate file|find all)\s+([\"']?)([\w\.\*\-\_]+)\1",
                query,
                re.IGNORECASE,
            )
            pattern = pattern_match.group(2) if pattern_match else "*.py"
            actions.append(
                {
                    "name": "file.search",
                    "description": f"Search workspace files matching '{pattern}'",
                    "params": {"pattern": pattern, "directory": "."},
                    "safety_level": "A",
                }
            )
        elif (
            re.search(r"\b(calculate|compute|evaluate)\b", query_lower)
            or query_lower.startswith("what is ")
        ) and re.search(r"\d", query):
            expr_match = re.search(r"[\d\.\s\+\-\*\/\(\)%]+", query)
            expression = expr_match.group(0).strip() if expr_match else "0"
            actions.append(
                {
                    "name": "calc.evaluate",
                    "description": f"Evaluate expression '{expression}'",
                    "params": {"expression": expression},
                    "safety_level": "A",
                }
            )
        else:
            return None

        return WorkflowProposal(
            session_id=request.session_id,
            goal=query,
            actions=actions,
            source_references=matched_refs,
            confidence=0.92,
            requires_approval=False,
        )

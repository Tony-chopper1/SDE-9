
"""
SDK-9 Week 3 - Integrated Pipeline Service.

Connects Audio/VAD, Speech-to-Text, Context/Reasoning, Agentic Workflow policy,
backend approval state, checkpointing, and real-time SSE event publishing.
"""

from __future__ import annotations

import os
from typing import Any, Dict, List, Tuple
from uuid import UUID

from backend.schemas.events import EventCreate
from backend.services.event_service import event_service
from backend.services.workflow_service import workflow_service
from packages.agentic_workflow import ToolRegistry
from packages.audio import AudioConfig, AudioFrame, MockVAD
from packages.context_reasoning import (
    ContextManager,
    HybridLLMRouter,
    MockReasoningService,
    ReasoningResult,
)
from packages.speech_to_text import FakeTranscriberService


class PipelineService:
    """Coordinates the full SDK-9 Audio -> STT -> Reasoning -> Workflow -> SSE pipeline."""

    def __init__(self) -> None:
        self.audio_config = AudioConfig()
        self.transcriber = FakeTranscriberService()
        self.reasoning_service = MockReasoningService()
        self.reasoning_router: HybridLLMRouter | None = None
        self.tool_registry: ToolRegistry = workflow_service.tool_registry

    @staticmethod
    def _is_mock_mode() -> bool:
        return os.getenv("MOCK_MODE", "true").strip().lower() in {
            "1", "true", "yes", "on"
        }

    def _get_reasoning_result(
        self, transcript: str, context: Any
    ) -> Tuple[ReasoningResult, Dict[str, Any] | None]:
        """Use deterministic mock reasoning or the configured hybrid LLM router."""
        if self._is_mock_mode():
            return self.reasoning_service.reason(context), None

        if self.reasoning_router is None:
            self.reasoning_router = HybridLLMRouter.from_env()

        outcome = self.reasoning_router.complete_with_metadata(
            prompt=f"Respond helpfully to the user's request:\n{transcript}",
            query=transcript,
            timeout=30.0,
        )

        result = ReasoningResult(
            intent="GENERAL_CONVERSATION",
            requires_tool=False,
            planned_tool_name=None,
            tool_parameters=None,
            direct_response=outcome.content,
            confidence=0.85,
            reasoning_steps=[
                "Generated a conversational response using the hybrid LLM router.",
                f"Selected provider: {outcome.provider_used}.",
                f"Routing reason: {outcome.route_reason}.",
            ],
        )

        routing_metadata = {
            "provider": outcome.provider_used,
            "model": outcome.model_name,
            "route_reason": outcome.route_reason,
            "complexity": outcome.complexity,
        }
        return result, routing_metadata

    def _run_pipeline_stages(
        self,
        session_id: UUID,
        audio_data: bytes | None = None,
        correlation_id: str | None = None,
        phrase_index: int = 0,
        transcript_override: str | None = None,
        approval_ttl_seconds: float | None = None,
    ) -> Tuple[Dict[str, Any], List[Tuple[str, str, Dict[str, Any]]]]:
        """Execute Audio -> VAD -> STT -> Reasoning -> Workflow stages synchronously."""
        if audio_data is None:
            audio_data = b"\x01" * 6400

        if not audio_data:
            raise ValueError("Audio input cannot be empty")

        pending_events: List[Tuple[str, str, Dict[str, Any]]] = []

        # 1. Audio and VAD
        frame_size = (
            self.audio_config.sample_rate
            * self.audio_config.channels
            * self.audio_config.bit_depth
            // 8
            * self.audio_config.frame_duration_ms
            // 1000
        )

        frame_data = audio_data[:frame_size]
        if len(frame_data) < frame_size:
            frame_data += b"\x00" * (frame_size - len(frame_data))

        vad = MockVAD(scripted_decisions=[True])
        frame = AudioFrame(
            data=frame_data,
            sample_rate=self.audio_config.sample_rate,
            channels=self.audio_config.channels,
            frame_index=0,
            sequence_number=0,
            is_speech=True,
        )
        vad_result = vad.process_frame(frame)

        # 2. Speech-to-Text
        transcript_segments = []
        if transcript_override is not None:
            from packages.speech_to_text.models import TranscriptSegment

            transcript = transcript_override.strip()
            transcript_segments = [
                TranscriptSegment(
                    id=f"seg-override-{phrase_index}",
                    text=transcript,
                    confidence=0.98,
                    start_time=0.0,
                    end_time=max(0.5, len(transcript) * 0.05),
                    is_final=True,
                    language="en",
                )
            ]
        else:
            if vad_result.is_speech:
                transcript_segments = self.transcriber.transcribe(
                    audio_data,
                    phrase_index=phrase_index,
                )
            transcript = " ".join(
                segment.text for segment in transcript_segments
            ).strip()

        if not transcript:
            transcript = "No speech detected"

        pending_events.append((
            "transcript.final",
            "speech_to_text",
            {
                "text": transcript,
                "segments": [s.model_dump(mode="json") for s in transcript_segments],
                "correlation_id": correlation_id,
            },
        ))

        # 3. Context and Reasoning
        context_manager = ContextManager(session_id=str(session_id))
        context_manager.update_user_query(transcript)
        reasoning_result, routing_metadata = self._get_reasoning_result(
            transcript, context_manager.get_context()
        )

        # 4. Agentic Workflow policy evaluation, safety gate & execution
        bridge_result, workflow_events = workflow_service.run_reasoning_workflow(
            session_id=session_id,
            reasoning_result=reasoning_result,
            goal=transcript,
            ttl_seconds=approval_ttl_seconds,
        )
        pending_events.extend(workflow_events)

        plan = bridge_result.plan
        req = bridge_result.approval_request

        workflow_payload: Dict[str, Any] = {
            "status": bridge_result.status,
            "tool_name": bridge_result.tool_name,
            "permission_granted": bridge_result.permission_granted,
            "approval_required": bridge_result.approval_required,
            "plan_created": bridge_result.plan_created,
            "executed": bridge_result.executed,
            "plan_id": plan.plan_id if plan else None,
            "plan_status": (
                plan.status.value if plan and hasattr(plan.status, "value")
                else (str(plan.status) if plan else None)
            ),
            "request_id": req.request_id if req else None,
            "steps": bridge_result.steps_summary,
            "step_audit_trail": [
                ev.model_dump(mode="json") for ev in (plan.step_audit_trail if plan else [])
            ],
            "error": bridge_result.error,
        }

        response_data: Dict[str, Any] = {
            "session_id": str(session_id),
            "correlation_id": correlation_id,
            "mock_mode": self._is_mock_mode(),
            "audio": {
                "received_bytes": len(audio_data),
                "frame_bytes": frame_size,
                "speech_detected": vad_result.is_speech,
                "vad_confidence": vad_result.confidence,
            },
            "transcription": {
                "text": transcript,
                "segments": [
                    segment.model_dump(mode="json")
                    for segment in transcript_segments
                ],
            },
            "reasoning": {
                "intent": reasoning_result.intent,
                "requires_tool": reasoning_result.requires_tool,
                "planned_tool_name": reasoning_result.planned_tool_name,
                "tool_parameters": reasoning_result.tool_parameters,
                "direct_response": reasoning_result.direct_response,
                "confidence": reasoning_result.confidence,
            },
            "routing": routing_metadata,
            "workflow": workflow_payload,
        }
        return response_data, pending_events

    def process_audio(
        self,
        session_id: UUID,
        audio_data: bytes | None = None,
        correlation_id: str | None = None,
        phrase_index: int = 0,
        transcript_override: str | None = None,
        approval_ttl_seconds: float | None = None,
    ) -> dict:
        """Process audio synchronously through all pipeline stages and record SSE events."""
        response_data, pending_events = self._run_pipeline_stages(
            session_id=session_id,
            audio_data=audio_data,
            correlation_id=correlation_id,
            phrase_index=phrase_index,
            transcript_override=transcript_override,
            approval_ttl_seconds=approval_ttl_seconds,
        )
        for event_type, producer, payload in pending_events:
            event_service.publish_event_sync(
                session_id,
                EventCreate(
                    event_type=event_type,
                    schema_version="1.0",
                    producer=producer,
                    payload=payload,
                ),
            )
        return response_data

    async def process_audio_async(
        self,
        session_id: UUID,
        audio_data: bytes | None = None,
        correlation_id: str | None = None,
        phrase_index: int = 0,
        transcript_override: str | None = None,
        approval_ttl_seconds: float | None = None,
    ) -> dict:
        """Process audio and asynchronously publish live SSE events for connected UI clients."""
        response_data, pending_events = self._run_pipeline_stages(
            session_id=session_id,
            audio_data=audio_data,
            correlation_id=correlation_id,
            phrase_index=phrase_index,
            transcript_override=transcript_override,
            approval_ttl_seconds=approval_ttl_seconds,
        )
        for event_type, producer, payload in pending_events:
            await event_service.publish_event(
                session_id,
                EventCreate(
                    event_type=event_type,
                    schema_version="1.0",
                    producer=producer,
                    payload=payload,
                ),
            )
        return response_data


pipeline_service = PipelineService()

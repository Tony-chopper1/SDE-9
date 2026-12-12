"""
Day 21 End-to-End Integration Tests.

Verifies the complete SDK-9 session lifecycle across ALL modules:
  Audio (MockMicrophoneSource + AudioFrame + EnergyVAD/MockVAD)
  -> Speech-to-Text (FakeTranscriberService)
  -> Context & Reasoning (ContextManager + MockReasoningService)
  -> Workflow Policy & Recovery (ReasoningWorkflowBridge + AgentStateMachine +
     CheckpointStore + ApprovalManager + MockToolExecutor + StepAuditTrail)
  -> Backend API & SSE Event Stream (/api/v1/sessions, /api/v1/pipeline/process,
     /api/v1/approvals/{id}/decision, /api/v1/workflows/{plan_id}/audit,
     EventService SSE stream replay).
"""

from __future__ import annotations

import asyncio
import base64
import time
from uuid import UUID

import pytest
from fastapi.testclient import TestClient

from backend.main import app
from backend.services.event_service import event_service
from backend.services.workflow_service import workflow_service
from packages.agentic_workflow import (
    AgentState,
    AgentStateMachine,
    ApprovalManager,
    FileCheckpointStore,
    MockToolExecutor,
    PermissionScope,
    PlanStatus,
    ReasoningWorkflowBridge,
    SafetyLevel,
    ToolRegistry,
    WorkflowStep,
)
from packages.audio import AudioConfig, EnergyVAD, MockMicrophoneSource
from packages.speech_to_text import FakeTranscriberService


client = TestClient(app)


class TestDay21EndToEndGate:
    def test_full_session_audio_stt_reasoning_workflow_auto_approved_flow(self):
        """
        End-to-end session using real Audio frames + EnergyVAD + FakeTranscriber +
        Reasoning + Safety A Workflow + Backend API + SSE stream events.
        """
        # 1. Create backend session
        sess_res = client.post("/api/v1/sessions", json={"user_id": "day21-user"})
        assert sess_res.status_code == 201
        session_id = sess_res.json()["session_id"]

        # 2. Generate realistic PCM audio frames with MockMicrophoneSource + EnergyVAD
        audio_cfg = AudioConfig(sample_rate=16000, channels=1, format="s16le", frame_duration_ms=20)
        vad = EnergyVAD(threshold_db=-45.0, trigger_frames=1, hangover_frames=1)
        captured_pcm = bytearray()
        speech_frames = 0
        with MockMicrophoneSource(config=audio_cfg, pattern="speech", max_frames=10) as mic:
            for frame in mic.stream():
                captured_pcm.extend(frame.data)
                if vad.process_frame(frame).is_speech:
                    speech_frames += 1

        assert speech_frames > 0
        audio_b64 = base64.b64encode(bytes(captured_pcm)).decode("ascii")

        # 3. Process through backend pipeline using phrase_index=5 ("Search for the latest benchmark results in our codebase.")
        proc_res = client.post(
            "/api/v1/pipeline/process",
            json={
                "session_id": session_id,
                "audio_base64": audio_b64,
                "phrase_index": 5,
            },
        )
        assert proc_res.status_code == 200
        data = proc_res.json()["data"]

        assert data["audio"]["speech_detected"] is True
        assert "search" in data["transcription"]["text"].lower()
        assert data["reasoning"]["intent"] == "FILE_SEARCH"
        assert data["reasoning"]["requires_tool"] is True
        assert data["workflow"]["tool_name"] == "file.search"
        assert data["workflow"]["approval_required"] is False
        assert data["workflow"]["executed"] is True
        assert data["workflow"]["plan_status"] == "COMPLETED"
        assert len(data["workflow"]["step_audit_trail"]) >= 2

        # 4. Verify ordered SSE event sequence delivered to session stream history
        events = event_service.get_events(UUID(session_id))
        event_types = [e.event_type for e in events]
        assert "transcript.final" in event_types
        assert "workflow.plan" in event_types
        assert "workflow.step" in event_types

        # Step completed event matches UI WorkflowStepUpdatePayload shape
        step_completed_events = [
            e for e in events
            if e.event_type == "workflow.step" and e.payload.get("status") == "completed"
        ]
        assert len(step_completed_events) >= 1
        assert step_completed_events[0].payload["tool_name"] == "file.search"

    def test_full_session_approval_gate_approve_flow_through_sse(self):
        """
        Sensitive request flows Audio -> STT -> Reasoning -> Safety C -> Approval Gate ->
        Operator Approves via Backend API -> Executes -> Audit Trail & SSE events updated.
        """
        sess_res = client.post("/api/v1/sessions", json={"user_id": "day21-approver"})
        session_id = sess_res.json()["session_id"]

        execs_before = workflow_service.executor.get_real_execution_count()

        # phrase_index=2 -> "Move these files into the project folder." -> file.move (SafetyLevel C)
        proc_res = client.post(
            "/api/v1/pipeline/process",
            json={"session_id": session_id, "phrase_index": 2},
        )
        assert proc_res.status_code == 200
        wf = proc_res.json()["data"]["workflow"]

        assert wf["plan_status"] == "AWAITING_APPROVAL"
        assert wf["approval_required"] is True
        assert wf["executed"] is False
        # Zero tools executed before human approval
        assert workflow_service.executor.get_real_execution_count() == execs_before

        request_id = wf["request_id"]
        plan_id = wf["plan_id"]

        # Verify UI-consumable approval.request event is in SSE history
        events = event_service.get_events(UUID(session_id))
        req_ev = next(e for e in events if e.event_type == "approval.request")
        assert req_ev.payload["request_id"] == request_id
        assert req_ev.payload["plan_id"] == plan_id
        assert req_ev.payload["safety_level"] == "C"

        # Operator approves via UI backend endpoint
        approve_res = client.post(
            f"/api/v1/approvals/{request_id}/decision",
            json={"decision": "APPROVED", "decided_by": "operator-ui"},
        )
        assert approve_res.status_code == 200
        assert approve_res.json()["data"]["executed"] is True
        assert approve_res.json()["data"]["workflow"]["status"] == "COMPLETED"
        assert workflow_service.executor.get_real_execution_count() == execs_before + 1

        # Verify SSE approval.decision & workflow.plan COMPLETED events
        updated_events = event_service.get_events(UUID(session_id))
        assert any(
            e.event_type == "approval.decision" and e.payload.get("decision") == "APPROVED"
            for e in updated_events
        )
        assert any(
            e.event_type == "workflow.plan" and e.payload.get("status") == "COMPLETED"
            for e in updated_events
        )

    def test_full_session_approval_gate_rejection_runs_zero_tools(self):
        sess_res = client.post("/api/v1/sessions", json={"user_id": "day21-rejector"})
        session_id = sess_res.json()["session_id"]
        execs_before = workflow_service.executor.get_real_execution_count()

        proc_res = client.post(
            "/api/v1/pipeline/process",
            json={"session_id": session_id, "phrase_index": 2},
        )
        wf = proc_res.json()["data"]["workflow"]
        req_id = wf["request_id"]
        plan_id = wf["plan_id"]

        # Operator rejects
        rej_res = client.post(
            f"/api/v1/approvals/{req_id}/decision",
            json={"decision": "REJECTED", "reason": "Blocked by operator policy"},
        )
        assert rej_res.status_code == 200
        assert rej_res.json()["data"]["workflow"]["status"] == "REJECTED"
        assert workflow_service.executor.get_real_execution_count() == execs_before

        # Duplicate decision rejected with 409
        dup_res = client.post(
            f"/api/v1/approvals/{req_id}/decision",
            json={"decision": "APPROVED"},
        )
        assert dup_res.status_code == 409
        assert workflow_service.executor.get_real_execution_count() == execs_before

        # Safe audit trail logged rejection cleanly
        audit_res = client.get(f"/api/v1/workflows/{plan_id}/audit")
        assert audit_res.status_code == 200
        assert any(
            e["decision"] == "REJECTED" for e in audit_res.json()["data"]["decision_audit_trail"]
        )

    def test_checkpoint_recovery_across_file_store_restart(self, tmp_path):
        """
        Simulates process restart recovery: Step 1 completes & persists to FileCheckpointStore;
        Step 2 transiently fails; a brand-new AgentStateMachine reloads the checkpoint from disk,
        skips Step 1 (asserting 0 extra executions of Step 1), and completes Step 2.
        """
        store = FileCheckpointStore(str(tmp_path))
        executor = MockToolExecutor(registry=ToolRegistry())
        fsm1 = AgentStateMachine(checkpoint_store=store)
        fsm1.transition_to(AgentState.LISTENING)
        fsm1.transition_to(AgentState.PLANNING)

        s1 = WorkflowStep(
            id="init-search",
            step_number=1,
            description="Search config files",
            tool_name="file.search",
            parameters={"pattern": "*.json"},
            safety_level=SafetyLevel.A,
            is_idempotent=True,
        )
        s2 = WorkflowStep(
            id="calc-tax",
            step_number=2,
            description="Compute total",
            tool_name="calc.evaluate",
            parameters={"expression": "100 * 1.15"},
            safety_level=SafetyLevel.A,
            depends_on=["init-search"],
            is_idempotent=True,
        )
        plan = fsm1.build_plan(session_id="day21-restart", goal="Resilient multi-step", steps=[s1, s2])

        # Fail all 3 retry attempts on calc.evaluate during initial run
        executor.set_fail_first_n_attempts("calc.evaluate", 3)
        failed = fsm1.execute_plan(executor=executor)
        assert failed.status == PlanStatus.FAILED
        assert fsm1.state == AgentState.ERROR
        assert executor.get_real_execution_count("file.search") == 1

        # Simulate process restart with new FileCheckpointStore & new AgentStateMachine
        store_restarted = FileCheckpointStore(str(tmp_path))
        latest_cp = store_restarted.get_latest(plan.plan_id)
        assert latest_cp is not None

        fsm2 = AgentStateMachine(checkpoint_store=store_restarted)
        resumed = fsm2.resume_from_checkpoint(latest_cp.checkpoint_id, executor=executor)

        assert resumed.status == PlanStatus.COMPLETED
        assert fsm2.state == AgentState.IDLE
        # Step 1 stayed completed and was NOT re-executed on disk resume
        assert executor.get_real_execution_count("file.search") == 1
        assert resumed.steps[1].result["result"] == pytest.approx(115.0)
        assert any(ev.event_type == "STEP_SKIPPED" for ev in resumed.step_audit_trail)

    @pytest.mark.asyncio
    async def test_live_async_sse_subscriber_receives_pipeline_and_approval_events(self):
        """Verify live asyncio SSE subscribers receive events in real time without polling."""
        sess_res = client.post("/api/v1/sessions", json={"user_id": "day21-sse-live"})
        session_id = UUID(sess_res.json()["session_id"])

        stream = event_service.stream_events(session_id)
        try:
            # Trigger pipeline asynchronously through service directly
            from backend.services.pipeline_service import pipeline_service

            await pipeline_service.process_audio_async(
                session_id=session_id,
                transcript_override="Please calculate 9 + 11",
            )

            received_types = []
            for _ in range(4):
                evt = await asyncio.wait_for(anext(stream), timeout=1.0)
                received_types.append(evt.event_type)

            assert "transcript.final" in received_types
            assert "workflow.plan" in received_types
            assert "workflow.step" in received_types
        finally:
            await stream.aclose()

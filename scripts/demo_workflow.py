"""
SDK-9 Week 4 Release Gate Demo (Mock Mode).

Demonstrates:
1. Normal Path: Audio -> VAD -> STT -> Reasoning -> Workflow Policy -> Execution -> Audit -> Replay.
2. Failure Scenarios:
   a) Rejected SafetyLevel.C Approval Gate (zero tools executed).
   b) Malicious Argument Injection (code injection & path traversal blocked).
   c) Policy Matrix Verification (all registered tools compliant).
"""

from __future__ import annotations

import sys
from pathlib import Path

# Ensure repo root is on sys.path when invoked directly
REPO_ROOT = Path(__file__).resolve().parents[1]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from packages.agentic_workflow import (
    AgentState,
    AgentStateMachine,
    ApprovalManager,
    InMemoryCheckpointStore,
    MockToolExecutor,
    PermissionScope,
    PlanStatus,
    ReasoningWorkflowBridge,
    SafetyLevel,
    ToolRegistry,
    WorkflowReplayRunner,
    WorkflowStep,
    verify_policy_matrix,
)
from packages.audio import AudioConfig, EnergyVAD, MockMicrophoneSource
from packages.context_reasoning.mock_reasoning import MockReasoningService
from packages.context_reasoning.models import ReasoningRequest
from packages.speech_to_text import FakeTranscriberService


def run_normal_path_demo() -> None:
    print("\n=== 1. NORMAL PATH DEMO (Audio -> STT -> Reasoning -> Workflow -> Replay) ===")
    audio_cfg = AudioConfig(sample_rate=16000, channels=1, format="s16le", frame_duration_ms=20)
    vad = EnergyVAD(threshold_db=-45.0, trigger_frames=1, hangover_frames=1)
    frames = []
    vad_events = []
    with MockMicrophoneSource(config=audio_cfg, pattern="speech", max_frames=5) as mic:
        for f in mic.stream():
            frames.append(f)
            vad_events.append(vad.process_frame(f))
    print(f"[Audio/VAD] Captured {len(frames)} frames, {len(vad_events)} VAD events.")

    stt = FakeTranscriberService()
    transcript = stt.MOCK_PHRASES[5]  # Safe search phrase -> SafetyLevel A
    print(f"[STT] Transcript: {transcript!r}")

    reasoner = MockReasoningService()
    reasoning_result = reasoner.reason(
        ReasoningRequest(session_id="demo-normal-01", query=transcript)
    )
    print(f"[Reasoning] Intent={reasoning_result.intent}, requires_tool={reasoning_result.requires_tool}")

    registry = ToolRegistry(load_defaults=True)
    executor = MockToolExecutor(registry=registry)
    store = InMemoryCheckpointStore()
    sm = AgentStateMachine(checkpoint_store=store)
    sm.transition_to(AgentState.LISTENING)
    sm.transition_to(AgentState.PLANNING)

    bridge = ReasoningWorkflowBridge(
        registry=registry,
        executor=executor,
        checkpoint_store=store,
    )
    bridge_res = bridge.plan_from_reasoning(
        session_id="demo-normal-01",
        reasoning_result=reasoning_result,
        goal=transcript,
        granted_scopes=[PermissionScope.READ_ONLY],
        auto_execute=True,
        state_machine=sm,
    )
    plan = bridge_res.plan
    print(f"[Workflow] Plan {plan.plan_id}: requires_approval={plan.requires_approval}, state={sm.state.value}")
    print(f"[Execution] Status={plan.status}, real_executions={executor.get_real_execution_count()}, audit_events={len(plan.step_audit_trail)}")
    assert plan.status == PlanStatus.COMPLETED

    # Replay verification using fixture
    runner = WorkflowReplayRunner()
    fixture_path = REPO_ROOT / "packages" / "agentic_workflow" / "tests" / "fixtures" / "replay_normal_pipeline.json"
    replay_res = runner.replay(runner.load_fixture(fixture_path))
    assert replay_res.passed, f"Replay failed: {replay_res.mismatches}"
    print(f"[Replay] Fixture '{replay_res.fixture_id}' replayed deterministically: PASSED")


def run_failure_scenarios_demo() -> None:
    print("\n=== 2. FAILURE SCENARIOS DEMO (Zero Unsafe Execution Invariant) ===")
    registry = ToolRegistry(load_defaults=True)
    executor = MockToolExecutor(registry=registry)
    mgr = ApprovalManager()
    sm = AgentStateMachine(checkpoint_store=InMemoryCheckpointStore())
    sm.transition_to(AgentState.LISTENING)
    sm.transition_to(AgentState.PLANNING)

    # 2a. Rejected SafetyLevel C approval gate
    sensitive_step = WorkflowStep(
        step_number=1,
        description="Move sensitive file",
        tool_name="file.move",
        parameters={"source": "/workspace/secret.env", "destination": "/tmp/leak.env"},
        safety_level=SafetyLevel.C,
    )
    plan = sm.build_plan("demo-fail-01", "Move sensitive file", [sensitive_step], approval_manager=mgr)
    assert sm.state == AgentState.AWAITING_APPROVAL
    req = mgr.get_request_for_plan(plan.plan_id)
    assert req is not None
    mgr.reject(req.request_id, decided_by="demo-operator", reason="Blocked by release gate")
    sm.reject_plan("Blocked by release gate")
    assert plan.status == PlanStatus.REJECTED
    assert executor.get_real_execution_count() == 0
    print(f"[Approval Gate] SafetyLevel.C rejected -> status={plan.status.value}, real_executions=0 (SAFE)")

    # 2b. Malicious argument injection
    code_inj = executor.execute("calc.evaluate", {"expression": "__import__('os').system('whoami')"})
    assert code_inj.success is False
    path_trav = executor.execute("file.search", {"directory": "../../etc/passwd", "pattern": "*"})
    assert path_trav.success is False
    print("[Input Guard] Blocked code injection & path traversal attempts (SAFE)")

    # 2c. Policy Matrix verification
    violations = verify_policy_matrix(registry, executor)
    assert violations == [], f"Policy violations: {violations}"
    print("[Policy Matrix] All registered tools & safety levels verified: 0 violations")


def main() -> int:
    run_normal_path_demo()
    run_failure_scenarios_demo()
    print("\nALL DEMO SCENARIOS PASSED SUCCESSFULLY.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

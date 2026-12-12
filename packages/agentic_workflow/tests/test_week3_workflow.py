"""
Week 3 Workflow Tests – D15 through D18.

Covers:
  D15–16: checkpoint creation/retrieval (InMemory + File), plan restore,
           resume execution skipping completed steps, failed-step recovery,
           idempotency caching.
  D17–18: step-level audit trail (StepAuditEvent on step_audit_trail),
           no sensitive parameters in audit records, progress events
           (workflow.plan, workflow.step, approval.request, approval.decision).
"""

from __future__ import annotations

import os
import tempfile
import time
from typing import Any, Dict, List

import pytest

from packages.agentic_workflow import (
    AgentStateMachine,
    ApprovalAlreadyDecidedError,
    ApprovalExpiredError,
    ApprovalManager,
    CheckpointNotFoundError,
    CheckpointStore,
    FileCheckpointStore,
    InMemoryCheckpointStore,
    WorkflowCheckpoint,
    WorkflowRecoveryManager,
)
from packages.agentic_workflow.mock_executor import MockToolExecutor
from packages.agentic_workflow.models import (
    AgentState,
    ApprovalStatus,
    PermissionScope,
    PlanStatus,
    SafetyLevel,
    StepAuditEvent,
    WorkflowPlan,
    WorkflowStep,
)
from packages.agentic_workflow.registry import ToolRegistry


# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------


def _make_step(
    step_id: str = "s1",
    tool: str = "file.search",
    safety: SafetyLevel = SafetyLevel.A,
    deps: List[str] | None = None,
    params: Dict[str, Any] | None = None,
) -> WorkflowStep:
    if params is None:
        default_params: Dict[str, Any] = (
            {"expression": "1 + 2"} if tool == "calc.evaluate" else {"pattern": "*.py"}
        )
    else:
        default_params = params
    return WorkflowStep(
        id=step_id,
        step_number=1,
        description=f"Step {step_id}",
        tool_name=tool,
        parameters=default_params,
        safety_level=safety,
        depends_on=deps or [],
    )


def _make_two_step_plan(fsm: AgentStateMachine, session_id: str = "sess-1") -> WorkflowPlan:
    """Build a simple 2-step A-safety plan through the FSM."""
    fsm.transition_to(AgentState.LISTENING)
    fsm.transition_to(AgentState.PLANNING)
    s1 = _make_step("step-a", tool="file.search")
    s2 = _make_step("step-b", tool="calc.evaluate", deps=["step-a"], params={"expression": "2 + 3"})
    s2.step_number = 2
    return fsm.build_plan(session_id=session_id, goal="Two-step test", steps=[s1, s2])


# ---------------------------------------------------------------------------
# D15–D16  Checkpointing – InMemoryCheckpointStore
# ---------------------------------------------------------------------------


class TestInMemoryCheckpointStore:
    def test_save_and_get_roundtrip(self):
        store = InMemoryCheckpointStore()
        fsm = AgentStateMachine(checkpoint_store=store)
        plan = _make_two_step_plan(fsm)

        cp = fsm.create_checkpoint(step_index=0)
        assert cp is not None
        assert cp.plan_id == plan.plan_id

        retrieved = store.get(cp.checkpoint_id)
        assert retrieved is not None
        assert retrieved.checkpoint_id == cp.checkpoint_id

    def test_get_latest_returns_most_recent(self):
        store = InMemoryCheckpointStore()
        fsm = AgentStateMachine(checkpoint_store=store)
        plan = _make_two_step_plan(fsm)

        cp1 = fsm.create_checkpoint(step_index=0)
        time.sleep(0.01)
        cp2 = fsm.create_checkpoint(step_index=1)

        latest = store.get_latest(plan.plan_id)
        assert latest is not None
        assert latest.checkpoint_id == cp2.checkpoint_id

    def test_list_for_plan(self):
        store = InMemoryCheckpointStore()
        fsm = AgentStateMachine(checkpoint_store=store)
        plan = _make_two_step_plan(fsm)

        fsm.create_checkpoint(step_index=0)
        fsm.create_checkpoint(step_index=1)
        all_cps = store.list_for_plan(plan.plan_id)
        # 1 initial checkpoint from build_plan + 2 explicit checkpoints
        assert len(all_cps) == 3

    def test_delete_removes_checkpoint(self):
        store = InMemoryCheckpointStore()
        fsm = AgentStateMachine(checkpoint_store=store)
        _make_two_step_plan(fsm)

        cp = fsm.create_checkpoint(step_index=0)
        assert store.delete(cp.checkpoint_id) is True
        assert store.get(cp.checkpoint_id) is None

    def test_clear_empties_store(self):
        store = InMemoryCheckpointStore()
        fsm = AgentStateMachine(checkpoint_store=store)
        plan = _make_two_step_plan(fsm)

        fsm.create_checkpoint(step_index=0)
        fsm.create_checkpoint(step_index=1)
        store.clear()
        assert store.list_for_plan(plan.plan_id) == []

    def test_get_nonexistent_returns_none(self):
        store = InMemoryCheckpointStore()
        assert store.get("does-not-exist") is None

    def test_delete_nonexistent_returns_false(self):
        store = InMemoryCheckpointStore()
        assert store.delete("missing") is False


# ---------------------------------------------------------------------------
# D15–D16  Checkpointing – FileCheckpointStore
# ---------------------------------------------------------------------------


class TestFileCheckpointStore:
    def test_save_and_get_persist_to_disk(self, tmp_path):
        store = FileCheckpointStore(str(tmp_path))
        fsm = AgentStateMachine(checkpoint_store=store)
        plan = _make_two_step_plan(fsm)

        cp = fsm.create_checkpoint(step_index=0)
        assert cp is not None

        # Create a new store instance pointing at the same directory
        store2 = FileCheckpointStore(str(tmp_path))
        retrieved = store2.get(cp.checkpoint_id)
        assert retrieved is not None
        assert retrieved.plan_id == plan.plan_id

    def test_list_for_plan_returns_sorted_by_time(self, tmp_path):
        store = FileCheckpointStore(str(tmp_path))
        fsm = AgentStateMachine(checkpoint_store=store)
        plan = _make_two_step_plan(fsm)

        time.sleep(0.02)
        cp1 = fsm.create_checkpoint(step_index=0)
        time.sleep(0.05)
        cp2 = fsm.create_checkpoint(step_index=1)

        all_cps = store.list_for_plan(plan.plan_id)
        assert len(all_cps) == 3
        assert all_cps[1].checkpoint_id == cp1.checkpoint_id
        assert all_cps[2].checkpoint_id == cp2.checkpoint_id

    def test_delete_removes_file(self, tmp_path):
        store = FileCheckpointStore(str(tmp_path))
        fsm = AgentStateMachine(checkpoint_store=store)
        _make_two_step_plan(fsm)

        cp = fsm.create_checkpoint(step_index=0)
        cp_file = os.path.join(str(tmp_path), f"{cp.checkpoint_id}.json")
        assert os.path.exists(cp_file)

        store.delete(cp.checkpoint_id)
        assert not os.path.exists(cp_file)


# ---------------------------------------------------------------------------
# D15–D16  WorkflowRecoveryManager
# ---------------------------------------------------------------------------


class TestWorkflowRecoveryManager:
    def test_can_resume_mid_plan(self):
        store = InMemoryCheckpointStore()
        fsm = AgentStateMachine(checkpoint_store=store)
        plan = _make_two_step_plan(fsm)

        cp = fsm.create_checkpoint(step_index=0)
        mgr = WorkflowRecoveryManager(store)
        assert mgr.can_resume(cp) is True

    def test_cannot_resume_completed_plan(self):
        store = InMemoryCheckpointStore()
        fsm = AgentStateMachine(checkpoint_store=store)
        plan = _make_two_step_plan(fsm)

        # Execute all steps to completion
        executor = MockToolExecutor(registry=ToolRegistry())
        fsm.execute_plan(executor=executor)

        # Build a checkpoint that looks "completed"
        mgr = WorkflowRecoveryManager(store)
        cp = mgr.create_checkpoint(
            plan=plan,
            agent_state=AgentState.IDLE,
            step_index=2,
            metadata={"completed": True},
        )
        # Manually mark plan as COMPLETED for the status check
        plan.status = PlanStatus.COMPLETED
        cp2 = mgr.create_checkpoint(plan=plan, agent_state=AgentState.IDLE, step_index=2)
        assert mgr.can_resume(cp2) is False

    def test_restore_plan_resets_failed_steps(self):
        store = InMemoryCheckpointStore()
        mgr = WorkflowRecoveryManager(store)
        fsm = AgentStateMachine(checkpoint_store=store)
        plan = _make_two_step_plan(fsm)

        # Manually mark one step as failed
        plan.steps[1].status = "failed"
        plan.steps[0].status = "completed"

        cp = mgr.create_checkpoint(plan=plan, agent_state=AgentState.EXECUTING)
        restored = mgr.restore_plan(cp, reset_failed_step=True)

        assert restored.steps[0].status == "completed"
        assert restored.steps[1].status == "pending"  # was failed, now reset

    def test_restore_plan_preserves_results(self):
        store = InMemoryCheckpointStore()
        mgr = WorkflowRecoveryManager(store)
        fsm = AgentStateMachine(checkpoint_store=store)
        plan = _make_two_step_plan(fsm)

        plan.steps[0].status = "completed"
        plan.steps[0].result = {"output": "search results"}

        cp = mgr.create_checkpoint(plan=plan, agent_state=AgentState.EXECUTING)
        restored = mgr.restore_plan(cp)
        assert restored.steps[0].result == {"output": "search results"}

    def test_get_uncompleted_step_ids(self):
        store = InMemoryCheckpointStore()
        mgr = WorkflowRecoveryManager(store)
        fsm = AgentStateMachine(checkpoint_store=store)
        plan = _make_two_step_plan(fsm)

        plan.steps[0].status = "completed"
        cp = mgr.create_checkpoint(plan=plan, agent_state=AgentState.EXECUTING)

        uncompleted = mgr.get_uncompleted_step_ids(plan, cp)
        assert "step-b" in uncompleted
        assert "step-a" not in uncompleted


# ---------------------------------------------------------------------------
# D15–D16  Resume Execution Skips Completed Steps
# ---------------------------------------------------------------------------


class TestResumeExecution:
    def test_resume_skips_already_completed_steps(self):
        store = InMemoryCheckpointStore()
        fsm = AgentStateMachine(checkpoint_store=store)
        fsm.transition_to(AgentState.LISTENING)
        fsm.transition_to(AgentState.PLANNING)

        s1 = _make_step("r1", tool="file.search")
        s2 = _make_step("r2", tool="calc.evaluate", deps=["r1"])
        s2.step_number = 2
        fsm.build_plan(session_id="resume-sess", goal="Resume test", steps=[s1, s2])

        # Pre-mark step r1 as completed
        fsm.current_plan.steps[0].status = "completed"
        fsm.current_plan.steps[0].result = {"from": "cache"}

        # Save checkpoint
        mgr = WorkflowRecoveryManager(store)
        cp = mgr.create_checkpoint(
            plan=fsm.current_plan,
            agent_state=AgentState.EXECUTING,
        )

        # Fresh FSM resumes from checkpoint
        executor = MockToolExecutor(registry=ToolRegistry())
        fsm2 = AgentStateMachine(checkpoint_store=store)
        result_plan = fsm2.resume_from_checkpoint(cp, executor=executor)

        # Plan should complete successfully
        assert result_plan.status == PlanStatus.COMPLETED
        # r1 stayed "completed" with original result and was NEVER re-executed
        step_map = {s.id: s for s in result_plan.steps}
        assert step_map["r1"].status == "completed"
        assert step_map["r1"].result == {"from": "cache"}
        assert executor.get_real_execution_count("file.search") == 0
        assert executor.get_real_execution_count("calc.evaluate") == 1
        assert any(
            ev.event_type == "STEP_SKIPPED" and ev.step_id == "r1"
            for ev in result_plan.step_audit_trail
        )

    def test_resume_from_error_state_after_step_failure(self):
        store = InMemoryCheckpointStore()
        fsm = AgentStateMachine(checkpoint_store=store)
        fsm.transition_to(AgentState.LISTENING)
        fsm.transition_to(AgentState.PLANNING)

        s1 = _make_step("ok-1", tool="file.search")
        s2 = _make_step("flaky-2", tool="calc.evaluate", deps=["ok-1"], params={"expression": "6 * 7"})
        s2.step_number = 2
        plan = fsm.build_plan(session_id="err-resume-sess", goal="Recover after failure", steps=[s1, s2])

        executor = MockToolExecutor(registry=ToolRegistry())
        # Force all 3 retry attempts on flaky-2 to fail on first run
        executor.set_fail_first_n_attempts("calc.evaluate", 3)

        failed_plan = fsm.execute_plan(executor=executor)
        assert failed_plan.status == PlanStatus.FAILED
        assert fsm.state == AgentState.ERROR
        assert executor.get_real_execution_count("file.search") == 1

        # Same FSM recovers directly from ERROR using latest checkpoint
        latest_cp = store.get_latest(plan.plan_id)
        assert latest_cp is not None
        recovered_plan = fsm.resume_from_checkpoint(latest_cp.checkpoint_id, executor=executor)

        assert recovered_plan.status == PlanStatus.COMPLETED
        assert fsm.state == AgentState.IDLE
        # file.search still ran only once across original + recovery
        assert executor.get_real_execution_count("file.search") == 1
        assert recovered_plan.steps[1].result["result"] == 42.0

    def test_resume_audit_event_written(self):
        store = InMemoryCheckpointStore()
        mgr = WorkflowRecoveryManager(store)
        fsm = AgentStateMachine(checkpoint_store=store)
        fsm.transition_to(AgentState.LISTENING)
        fsm.transition_to(AgentState.PLANNING)
        s1 = _make_step("x1")
        fsm.build_plan(session_id="audit-sess", goal="Audit resume", steps=[s1])

        cp = mgr.create_checkpoint(
            plan=fsm.current_plan, agent_state=AgentState.EXECUTING
        )
        fsm2 = AgentStateMachine(checkpoint_store=store)
        result_plan = fsm2.resume_from_checkpoint(cp)

        # Audit trail should contain a RESUMED decision entry
        decisions = [e.decision for e in result_plan.audit_trail]
        assert "RESUMED" in decisions


# ---------------------------------------------------------------------------
# D15–D16  Idempotency Caching
# ---------------------------------------------------------------------------


class TestIdempotencyCaching:
    def test_second_call_returns_cached_result(self):
        from packages.agentic_workflow.mock_executor import MockToolExecutor

        executor = MockToolExecutor(registry=ToolRegistry())

        step = _make_step("idem-1", tool="file.search")
        step.idempotency_key = "unique-idem-key-001"

        # First execution populates cache
        res1 = executor.execute_step(step=step)
        assert res1.success is True

        # Reset step status to simulate retry attempt
        step.status = "pending"
        step.result = None

        # Second execution with same idempotency key must return cached result
        res2 = executor.execute_step(step=step)
        assert res2.success is True
        assert res2.output == res1.output
        # Verify tool dispatcher actually executed only once
        assert executor.get_real_execution_count("file.search") == 1

    def test_idempotency_cache_still_enforces_permission_scopes(self):
        executor = MockToolExecutor(registry=ToolRegistry())
        res1 = executor.execute(
            "calc.evaluate",
            {"expression": "3 + 4"},
            granted_scopes=[PermissionScope.READ_ONLY],
            idempotency_key="scoped-idem-01",
        )
        assert res1.success is True

        # Empty scope must be denied even though result is cached
        res_denied = executor.execute(
            "calc.evaluate",
            {"expression": "3 + 4"},
            granted_scopes=[],
            idempotency_key="scoped-idem-01",
        )
        assert res_denied.success is False
        assert "permission" in (res_denied.error or "").lower()

    def test_different_idempotency_keys_execute_independently(self):
        executor = MockToolExecutor(registry=ToolRegistry())

        step_a = _make_step("idem-a", tool="file.search")
        step_a.idempotency_key = "key-aaa"
        step_b = _make_step("idem-b", tool="file.search")
        step_b.idempotency_key = "key-bbb"

        res_a = executor.execute_step(step=step_a)
        res_b = executor.execute_step(step=step_b)

        assert res_a.success is True
        assert res_b.success is True

    def test_clear_idempotency_cache(self):
        executor = MockToolExecutor(registry=ToolRegistry())

        step = _make_step("idem-clear", tool="file.search")
        step.idempotency_key = "clear-me"

        executor.execute_step(step=step)
        executor.clear_idempotency_cache()

        step.status = "pending"
        step.result = None
        # After clearing, re-execution should not raise
        res = executor.execute_step(step=step)
        assert res.success is True

    def test_no_idempotency_key_executes_normally(self):
        executor = MockToolExecutor(registry=ToolRegistry())

        step = _make_step("no-key", tool="file.search")
        # No idempotency_key set
        res = executor.execute_step(step=step)
        assert res.success is True


# ---------------------------------------------------------------------------
# D15–D16  Failed-Step Recovery
# ---------------------------------------------------------------------------


class TestFailedStepRecovery:
    def test_retry_failed_step_succeeds(self):
        fsm = AgentStateMachine()
        fsm.transition_to(AgentState.LISTENING)
        fsm.transition_to(AgentState.PLANNING)

        step = _make_step("fail-step", tool="file.search")
        fsm.build_plan(session_id="retry-sess", goal="Retry test", steps=[step])

        # Manually mark step as failed
        fsm.current_plan.steps[0].status = "failed"
        fsm.current_plan.steps[0].error = "simulated failure"
        fsm.current_plan.status = PlanStatus.FAILED
        fsm.state = AgentState.ERROR
        fsm.error_context = {"error": "simulated"}

        # Retry the failed step
        result = fsm.retry_failed_step(step_id="fail-step")
        assert result.status == PlanStatus.COMPLETED

    def test_retry_nonexistent_step_raises(self):
        fsm = AgentStateMachine()
        fsm.transition_to(AgentState.LISTENING)
        fsm.transition_to(AgentState.PLANNING)
        step = _make_step("only-step")
        fsm.build_plan(session_id="x", goal="x", steps=[step])

        with pytest.raises(ValueError, match="not found"):
            fsm.retry_failed_step(step_id="ghost-step")

    def test_retry_with_new_parameters_updates_step(self):
        fsm = AgentStateMachine()
        fsm.transition_to(AgentState.LISTENING)
        fsm.transition_to(AgentState.PLANNING)
        step = _make_step("param-step", tool="file.search", params={"query": "old"})
        fsm.build_plan(session_id="param-sess", goal="Param test", steps=[step])

        fsm.current_plan.steps[0].status = "failed"
        fsm.current_plan.steps[0].error = "old error"
        fsm.current_plan.status = PlanStatus.FAILED
        fsm.state = AgentState.ERROR
        fsm.error_context = {}

        result = fsm.retry_failed_step(
            step_id="param-step", new_parameters={"query": "new"}
        )
        assert result.status == PlanStatus.COMPLETED


# ---------------------------------------------------------------------------
# D17–D18  Step-Level Audit Trail (StepAuditEvent)
# ---------------------------------------------------------------------------


class TestStepLevelAuditTrail:
    def test_step_audit_trail_populated_after_execution(self):
        fsm = AgentStateMachine()
        fsm.transition_to(AgentState.LISTENING)
        fsm.transition_to(AgentState.PLANNING)
        step = _make_step("audit-s1", tool="file.search")
        plan = fsm.build_plan(session_id="audit-sess", goal="Audit test", steps=[step])

        executor = MockToolExecutor(registry=ToolRegistry())
        result = fsm.execute_plan(executor=executor)

        # Must have at least STEP_STARTED and STEP_COMPLETED
        step_events = result.step_audit_trail
        assert len(step_events) >= 2
        event_types = [e.event_type for e in step_events]
        assert "STEP_STARTED" in event_types
        assert "STEP_COMPLETED" in event_types

    def test_step_audit_events_have_no_sensitive_parameters(self):
        """StepAuditEvent must NOT expose tool parameter values."""
        fsm = AgentStateMachine()
        fsm.transition_to(AgentState.LISTENING)
        fsm.transition_to(AgentState.PLANNING)
        step = _make_step(
            "sensitive-step",
            tool="file.search",
            params={"query": "secret_password_123", "api_key": "sk-secretkey"},
        )
        plan = fsm.build_plan(
            session_id="sensitivity-sess", goal="Sensitivity check", steps=[step]
        )

        executor = MockToolExecutor(registry=ToolRegistry())
        result = fsm.execute_plan(executor=executor)

        allowed_fields = {
            "step_id", "plan_id", "tool_name", "event_type",
            "status", "reason", "duration_ms", "idempotency_key",
            "step_index", "timestamp",
        }
        for event in result.step_audit_trail:
            event_dict = event.model_dump(mode="json")
            for key in event_dict:
                assert key in allowed_fields, f"Unexpected field '{key}' in StepAuditEvent"
            # Verify no raw parameter values leak
            event_str = str(event_dict)
            assert "secret_password_123" not in event_str
            assert "sk-secretkey" not in event_str

    def test_step_audit_events_reference_correct_step_id(self):
        fsm = AgentStateMachine()
        fsm.transition_to(AgentState.LISTENING)
        fsm.transition_to(AgentState.PLANNING)
        step = _make_step("ref-step", tool="file.search")
        plan = fsm.build_plan(session_id="ref-sess", goal="Ref test", steps=[step])

        executor = MockToolExecutor(registry=ToolRegistry())
        result = fsm.execute_plan(executor=executor)

        for event in result.step_audit_trail:
            assert event.step_id == "ref-step"
            assert event.plan_id == plan.plan_id

    def test_failed_step_generates_step_failed_event(self):
        """A tool execution failure must generate a STEP_FAILED audit event."""
        from packages.agentic_workflow.mock_executor import MockToolExecutor

        executor = MockToolExecutor(registry=ToolRegistry())
        # Force the executor to fail by cancelling it at the right moment
        # Instead, we simulate by using an unregistered tool name
        fsm = AgentStateMachine()
        fsm.transition_to(AgentState.LISTENING)
        fsm.transition_to(AgentState.PLANNING)
        # Use a tool that is not registered — executor will report failure
        bad_step = _make_step("bad-s1", tool="nonexistent.tool")
        fsm.build_plan(session_id="fail-audit-sess", goal="Fail audit", steps=[bad_step])

        result = fsm.execute_plan(executor=executor)

        event_types = [e.event_type for e in result.step_audit_trail]
        assert "STEP_FAILED" in event_types


# ---------------------------------------------------------------------------
# D17–D18  Progress Events (workflow.plan / workflow.step / approval.*)
# ---------------------------------------------------------------------------


class TestProgressEvents:
    def _collect_events(self) -> tuple[list, AgentStateMachine]:
        emitted: list[tuple[str, dict]] = []

        def on_event(event_type: str, payload: dict) -> None:
            emitted.append((event_type, payload))

        fsm = AgentStateMachine(on_event=on_event)
        return emitted, fsm

    def test_workflow_plan_event_emitted_on_build(self):
        emitted, fsm = self._collect_events()
        fsm.transition_to(AgentState.LISTENING)
        fsm.transition_to(AgentState.PLANNING)
        step = _make_step("ev-s1")
        fsm.build_plan(session_id="ev-sess", goal="Event test", steps=[step])

        plan_events = [e for e in emitted if e[0] == "workflow.plan"]
        assert len(plan_events) >= 1
        assert plan_events[0][1]["goal"] == "Event test"

    def test_workflow_step_events_emitted_during_execution(self):
        emitted, fsm = self._collect_events()
        fsm.transition_to(AgentState.LISTENING)
        fsm.transition_to(AgentState.PLANNING)
        step = _make_step("ev-exec-s1")
        fsm.build_plan(session_id="exec-ev-sess", goal="Exec event test", steps=[step])

        executor = MockToolExecutor(registry=ToolRegistry())
        fsm.execute_plan(executor=executor)

        step_events = [e for e in emitted if e[0] == "workflow.step"]
        assert len(step_events) >= 2  # running + completed

    def test_approval_request_event_emitted_for_high_safety_plan(self):
        emitted, fsm = self._collect_events()
        fsm.transition_to(AgentState.LISTENING)
        fsm.transition_to(AgentState.PLANNING)
        step = _make_step("high-s1", safety=SafetyLevel.C)
        fsm.build_plan(session_id="approval-ev-sess", goal="Approval event", steps=[step])

        approval_events = [e for e in emitted if e[0] == "approval.request"]
        assert len(approval_events) == 1
        assert approval_events[0][1]["safety_level"] == "C"

    def test_approval_decision_event_emitted_on_approval(self):
        emitted, fsm = self._collect_events()
        fsm.transition_to(AgentState.LISTENING)
        fsm.transition_to(AgentState.PLANNING)
        step = _make_step("appr-decision-s1", safety=SafetyLevel.C)
        fsm.build_plan(session_id="d-sess", goal="Decision event", steps=[step])

        fsm.approve_plan()

        decision_events = [e for e in emitted if e[0] == "approval.decision"]
        assert len(decision_events) == 1
        assert decision_events[0][1]["decision"] == "APPROVED"

    def test_approval_decision_event_emitted_on_rejection(self):
        emitted, fsm = self._collect_events()
        fsm.transition_to(AgentState.LISTENING)
        fsm.transition_to(AgentState.PLANNING)
        step = _make_step("reject-ev-s1", safety=SafetyLevel.D)
        fsm.build_plan(session_id="rej-sess", goal="Rejection event", steps=[step])

        fsm.reject_plan(reason="Unsafe")

        decision_events = [e for e in emitted if e[0] == "approval.decision"]
        assert len(decision_events) == 1
        assert decision_events[0][1]["decision"] == "REJECTED"

    def test_on_event_callback_exception_does_not_crash_fsm(self):
        """A crashing event listener must not propagate into the FSM."""
        def bad_listener(event_type, payload):
            raise RuntimeError("Listener explosion")

        fsm = AgentStateMachine(on_event=bad_listener)
        fsm.transition_to(AgentState.LISTENING)
        fsm.transition_to(AgentState.PLANNING)
        step = _make_step("safe-s1")
        # Must not raise
        fsm.build_plan(session_id="safe-sess", goal="Safe event", steps=[step])

    def test_checkpoint_created_after_each_step_with_store(self):
        store = InMemoryCheckpointStore()
        fsm = AgentStateMachine(checkpoint_store=store)
        fsm.transition_to(AgentState.LISTENING)
        fsm.transition_to(AgentState.PLANNING)
        s1 = _make_step("ck-s1")
        s2 = _make_step("ck-s2", tool="calc.evaluate", deps=["ck-s1"])
        s2.step_number = 2
        plan = fsm.build_plan(session_id="ck-sess", goal="Checkpoint steps", steps=[s1, s2])

        executor = MockToolExecutor(registry=ToolRegistry())
        fsm.execute_plan(executor=executor)

        # At minimum one checkpoint per step + one on completion
        all_cps = store.list_for_plan(plan.plan_id)
        assert len(all_cps) >= 2


# ---------------------------------------------------------------------------
# D19–D20  Duplicate and Expired Approval Guards
# ---------------------------------------------------------------------------


class TestDuplicateAndExpiredApprovals:
    def test_duplicate_approve_raises_already_decided_error(self):
        mgr = ApprovalManager()
        req = mgr.create_request("plan-dup-1", "sess-1", SafetyLevel.C, step_id="s1")

        first = mgr.approve(req.request_id, decided_by="op1", reason="Initial approve")
        assert first.status == ApprovalStatus.APPROVED

        with pytest.raises(ApprovalAlreadyDecidedError) as exc_info:
            mgr.approve(req.request_id, decided_by="op2", reason="Second approve")
        assert exc_info.value.current_status == "APPROVED"
        # Audit trail must contain only the first decision
        assert len(mgr.get_audit_trail()) == 1

    def test_duplicate_reject_raises_already_decided_error(self):
        mgr = ApprovalManager()
        req = mgr.create_request("plan-dup-2", "sess-1", SafetyLevel.D, step_id="s1")

        first = mgr.reject(req.request_id, decided_by="op1", reason="Denied once")
        assert first.status == ApprovalStatus.REJECTED

        with pytest.raises(ApprovalAlreadyDecidedError) as exc_info:
            mgr.reject(req.request_id, decided_by="op2", reason="Denied twice")
        assert exc_info.value.current_status == "REJECTED"
        assert len(mgr.get_audit_trail()) == 1

    def test_reject_after_approve_raises_already_decided_error(self):
        mgr = ApprovalManager()
        req = mgr.create_request("plan-dup-3", "sess-1", SafetyLevel.C)
        mgr.approve(req.request_id)

        with pytest.raises(ApprovalAlreadyDecidedError):
            mgr.reject(req.request_id, reason="Late rejection")
        assert len(mgr.get_audit_trail()) == 1

    def test_reject_after_ttl_expiry_raises_expired_error(self):
        mgr = ApprovalManager(default_ttl_seconds=0.01)
        req = mgr.create_request("plan-exp-1", "sess-1", SafetyLevel.D, ttl_seconds=0.01)
        time.sleep(0.03)

        with pytest.raises(ApprovalExpiredError):
            mgr.reject(req.request_id, reason="Too late")

        trail = mgr.get_audit_trail()
        assert len(trail) == 1
        assert trail[0].decision == "EXPIRED"

    def test_build_plan_with_approval_manager_emits_real_request_id(self):
        emitted: list[tuple[str, dict]] = []
        mgr = ApprovalManager(default_ttl_seconds=120.0)
        fsm = AgentStateMachine(on_event=lambda et, p: emitted.append((et, p)))
        fsm.transition_to(AgentState.LISTENING)
        fsm.transition_to(AgentState.PLANNING)

        step = _make_step(
            "mv-1",
            tool="file.move",
            safety=SafetyLevel.C,
            params={"source": "a.txt", "destination": "b.txt"},
        )
        plan = fsm.build_plan(
            session_id="sess-real-req",
            goal="Move file",
            steps=[step],
            approval_manager=mgr,
            approval_ttl_seconds=120.0,
        )

        stored_req = mgr.get_request_for_plan(plan.plan_id)
        assert stored_req is not None
        approval_events = [p for et, p in emitted if et == "approval.request"]
        assert len(approval_events) == 1
        assert approval_events[0]["request_id"] == stored_req.request_id
        assert approval_events[0]["tool_name"] == "file.move"
        assert approval_events[0]["step_id"] == "mv-1"

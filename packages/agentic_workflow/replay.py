"""
Deterministic Replay Runner for the Agentic Workflow Engine.

Replays recorded workflow scenarios from JSON fixtures using the existing
:class:`WorkflowPlan`, :class:`WorkflowStep`, :class:`AgentStateMachine`,
:class:`MockToolExecutor`, and :class:`ApprovalManager` schemas without
duplicating data models.
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, List, Optional, Union

from packages.agentic_workflow.approval import ApprovalManager
from packages.agentic_workflow.checkpoint import InMemoryCheckpointStore
from packages.agentic_workflow.mock_executor import MockToolExecutor
from packages.agentic_workflow.models import (
    AgentState,
    PermissionScope,
    PlanStatus,
    WorkflowPlan,
    WorkflowStep,
)
from packages.agentic_workflow.registry import ToolRegistry
from packages.agentic_workflow.state_machine import AgentStateMachine
from packages.agentic_workflow.validator import PlanValidator


@dataclass
class ReplayVerificationResult:
    """Outcome of replaying a deterministic workflow fixture."""

    fixture_id: str
    passed: bool
    final_state: AgentState
    plan_status: str
    real_execution_count: int
    step_statuses: Dict[str, str] = field(default_factory=dict)
    step_outputs: Dict[str, Any] = field(default_factory=dict)
    mismatches: List[str] = field(default_factory=list)


class WorkflowReplayRunner:
    """Replays deterministic JSON workflow fixtures and verifies invariants."""

    @staticmethod
    def load_fixture(path: Union[str, Path]) -> Dict[str, Any]:
        """Load a JSON replay fixture from *path*."""
        return json.loads(Path(path).read_text(encoding="utf-8"))

    @staticmethod
    def record_plan_as_fixture(
        fixture_id: str,
        description: str,
        plan: WorkflowPlan,
        final_state: AgentState,
        real_execution_count: int,
        scenario_type: str = "normal",
        approval_decision: Optional[Dict[str, Any]] = None,
        simulated_failures: Optional[Dict[str, int]] = None,
    ) -> Dict[str, Any]:
        """Serialize an executed :class:`WorkflowPlan` into a deterministic replay fixture."""
        clean_steps = [
            {
                "id": s.id,
                "step_number": s.step_number,
                "description": s.description,
                "tool_name": s.tool_name,
                "parameters": dict(s.parameters),
                "safety_level": s.safety_level.value,
                "depends_on": list(s.depends_on),
                "timeout_seconds": s.timeout_seconds,
                "is_idempotent": s.is_idempotent,
            }
            for s in plan.steps
        ]
        status_str = (
            plan.status.value if isinstance(plan.status, PlanStatus) else str(plan.status)
        )
        return {
            "fixture_id": fixture_id,
            "description": description,
            "scenario_type": scenario_type,
            "session_id": plan.session_id,
            "goal": plan.goal,
            "steps": clean_steps,
            "approval_decision": approval_decision,
            "simulated_failures": simulated_failures or {},
            "expected": {
                "final_state": final_state.value,
                "plan_status": status_str,
                "real_execution_count": real_execution_count,
                "step_statuses": {s.id: s.status for s in plan.steps},
                "step_outputs": {s.id: s.result for s in plan.steps if s.result is not None},
                "audit_decisions": [e.decision for e in plan.audit_trail],
            },
        }

    def replay(self, fixture: Dict[str, Any]) -> ReplayVerificationResult:
        """Deterministically replay *fixture* and compare outcomes against expectations."""
        fixture_id = fixture["fixture_id"]
        registry = ToolRegistry(load_defaults=True)
        executor = MockToolExecutor(registry=registry)
        approval_manager = ApprovalManager()
        checkpoint_store = InMemoryCheckpointStore()
        sm = AgentStateMachine(
            checkpoint_store=checkpoint_store,
        )

        for tool_name, fail_count in fixture.get("simulated_failures", {}).items():
            executor.set_fail_first_n_attempts(tool_name, int(fail_count))

        granted_scopes = [
            PermissionScope(s)
            for s in fixture.get(
                "granted_scopes",
                [PermissionScope.READ_ONLY.value, PermissionScope.WORKSPACE_WRITE.value],
            )
        ]

        steps = [WorkflowStep.model_validate(s) for s in fixture["steps"]]

        sm.transition_to(AgentState.LISTENING)
        sm.transition_to(AgentState.PLANNING)
        plan = sm.build_plan(
            session_id=fixture["session_id"],
            goal=fixture["goal"],
            steps=steps,
            approval_manager=approval_manager,
        )

        decision_cfg = fixture.get("approval_decision")
        if plan.requires_approval and decision_cfg:
            action = decision_cfg.get("action")
            req = approval_manager.get_request_for_plan(plan.plan_id)
            if action == "approve":
                if req:
                    approval_manager.approve(
                        req.request_id,
                        decided_by=decision_cfg.get("decided_by", "replay-operator"),
                        reason=decision_cfg.get("reason", "Approved in replay"),
                    )
                sm.approve_plan()
            elif action == "reject":
                if req:
                    approval_manager.reject(
                        req.request_id,
                        decided_by=decision_cfg.get("decided_by", "replay-operator"),
                        reason=decision_cfg.get("reason", "Rejected in replay"),
                    )
                sm.reject_plan(
                    reason=decision_cfg.get("reason", "Rejected in replay"),
                )
            elif action == "expire":
                if req:
                    req.expires_at = 0.0
                    approval_manager.check_expiration(req.request_id)
                plan.status = PlanStatus.EXPIRED
                sm.transition_to(AgentState.ERROR)

        if sm.state == AgentState.EXECUTING:
            sm.execute_plan(executor, granted_scopes=granted_scopes)
            if sm.state == AgentState.RESPONDING:
                sm.transition_to(AgentState.IDLE)
            elif sm.state == AgentState.VERIFYING:
                sm.transition_to(AgentState.RESPONDING)
                sm.transition_to(AgentState.IDLE)

        expected = fixture["expected"]
        mismatches: List[str] = []

        actual_status = (
            plan.status.value if isinstance(plan.status, PlanStatus) else str(plan.status)
        )
        actual_exec_count = executor.get_real_execution_count()
        actual_step_statuses = {s.id: s.status for s in plan.steps}
        actual_step_outputs = {
            s.id: s.result for s in plan.steps if s.result is not None
        }
        actual_decisions = [e.decision for e in plan.audit_trail]

        if sm.state.value != expected["final_state"]:
            mismatches.append(
                f"final_state: expected {expected['final_state']}, got {sm.state.value}"
            )
        if actual_status != expected["plan_status"]:
            mismatches.append(
                f"plan_status: expected {expected['plan_status']}, got {actual_status}"
            )
        if actual_exec_count != expected["real_execution_count"]:
            mismatches.append(
                f"real_execution_count: expected {expected['real_execution_count']}, got {actual_exec_count}"
            )
        if actual_step_statuses != expected["step_statuses"]:
            mismatches.append(
                f"step_statuses: expected {expected['step_statuses']}, got {actual_step_statuses}"
            )
        for sid, exp_out in expected.get("step_outputs", {}).items():
            if actual_step_outputs.get(sid) != exp_out:
                mismatches.append(
                    f"step_output[{sid}]: expected {exp_out}, got {actual_step_outputs.get(sid)}"
                )
        if "audit_decisions" in expected and actual_decisions != expected["audit_decisions"]:
            mismatches.append(
                f"audit_decisions: expected {expected['audit_decisions']}, got {actual_decisions}"
            )

        return ReplayVerificationResult(
            fixture_id=fixture_id,
            passed=len(mismatches) == 0,
            final_state=sm.state,
            plan_status=actual_status,
            real_execution_count=actual_exec_count,
            step_statuses=actual_step_statuses,
            step_outputs=actual_step_outputs,
            mismatches=mismatches,
        )

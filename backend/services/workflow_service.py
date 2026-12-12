"""
Backend Workflow & Approval State Service.

Maintains server-side WorkflowPlans, AgentStateMachines, Checkpoints,
and ApprovalManager instances across sessions, emitting standardized events
for SSE streaming to the frontend UI.
"""

from __future__ import annotations

from typing import Any, Dict, List, Optional, Tuple
from uuid import UUID

from packages.agentic_workflow import (
    AgentState,
    AgentStateMachine,
    ApprovalAlreadyDecidedError,
    ApprovalExpiredError,
    ApprovalManager,
    ApprovalNotFoundError,
    ApprovalRequest,
    ApprovalStatus,
    AuditEvent,
    InMemoryCheckpointStore,
    MockToolExecutor,
    PermissionScope,
    PlanStatus,
    ReasoningBridgeResult,
    ReasoningWorkflowBridge,
    ToolRegistry,
    WorkflowPlan,
)


PRODUCER_WORKFLOW = "agentic_workflow"
PRODUCER_APPROVAL = "approval_manager"


class WorkflowNotFoundError(Exception):
    """Raised when a workflow plan ID cannot be found."""


class WorkflowService:
    """Coordinates workflow lifecycle, checkpoints, recovery, and human approvals."""

    def __init__(self, default_ttl_seconds: float = 300.0) -> None:
        self.approval_manager = ApprovalManager(default_ttl_seconds=default_ttl_seconds)
        self.checkpoint_store = InMemoryCheckpointStore()
        self.tool_registry = ToolRegistry(load_defaults=True)
        self.executor = MockToolExecutor(registry=self.tool_registry)
        self.plans: Dict[str, WorkflowPlan] = {}
        self.machines: Dict[str, AgentStateMachine] = {}
        self.session_plans: Dict[str, List[str]] = {}

    @staticmethod
    def _producer_for_event(event_type: str) -> str:
        if event_type.startswith("approval."):
            return PRODUCER_APPROVAL
        return PRODUCER_WORKFLOW

    def run_reasoning_workflow(
        self,
        session_id: UUID,
        reasoning_result: Any,
        goal: Optional[str] = None,
        granted_scopes: Optional[set[PermissionScope]] = None,
        ttl_seconds: Optional[float] = None,
    ) -> Tuple[ReasoningBridgeResult, List[Tuple[str, str, Dict[str, Any]]]]:
        """Translate a reasoning decision into a tracked workflow and collect events."""
        collected: List[Tuple[str, str, Dict[str, Any]]] = []

        def on_event(event_type: str, payload: Dict[str, Any]) -> None:
            collected.append((event_type, self._producer_for_event(event_type), payload))

        fsm = AgentStateMachine(
            checkpoint_store=self.checkpoint_store,
            on_event=on_event,
        )
        bridge = ReasoningWorkflowBridge(
            registry=self.tool_registry,
            approval_manager=self.approval_manager,
            checkpoint_store=self.checkpoint_store,
            executor=self.executor,
            on_event=on_event,
            default_ttl_seconds=self.approval_manager.default_ttl_seconds,
        )

        result = bridge.plan_from_reasoning(
            session_id=str(session_id),
            reasoning_result=reasoning_result,
            goal=goal,
            granted_scopes=granted_scopes,
            auto_execute=True,
            strict_scope_gate=False,
            ttl_seconds=ttl_seconds,
            state_machine=fsm,
        )

        if result.plan is not None:
            self.plans[result.plan.plan_id] = result.plan
            self.machines[result.plan.plan_id] = fsm
            self.session_plans.setdefault(str(session_id), []).append(result.plan.plan_id)

        return result, collected

    def get_plan(self, plan_id: str) -> WorkflowPlan:
        plan = self.plans.get(plan_id)
        if plan is None:
            raise WorkflowNotFoundError(f"Workflow plan '{plan_id}' not found.")
        return plan

    def _sync_expired_plan_state(
        self,
        req: ApprovalRequest,
        events_out: List[Tuple[str, str, Dict[str, Any]]],
    ) -> None:
        """Update associated plan and emit expiration events when a request expires."""
        plan = self.plans.get(req.plan_id)
        fsm = self.machines.get(req.plan_id)
        if plan is not None and plan.status not in (
            PlanStatus.EXPIRED,
            PlanStatus.REJECTED,
            PlanStatus.COMPLETED,
        ):
            plan.status = PlanStatus.EXPIRED
            for step in plan.steps:
                if step.status == "pending":
                    step.status = "cancelled"
            plan.audit_trail.append(
                AuditEvent(
                    step_id=req.step_id,
                    decision="EXPIRED",
                    reason=req.reason or "Approval TTL expired",
                    request_id=req.request_id,
                    plan_id=plan.plan_id,
                )
            )
            if fsm is not None and fsm.state == AgentState.AWAITING_APPROVAL:
                fsm.handle_error("Approval request expired before decision.")
                fsm.reset()
            events_out.append((
                "approval.decision",
                PRODUCER_APPROVAL,
                {
                    "request_id": req.request_id,
                    "plan_id": req.plan_id,
                    "session_id": req.session_id,
                    "decision": "EXPIRED",
                    "reason": req.reason or "TTL expired",
                    "decided_at": req.decided_at,
                },
            ))
            events_out.append((
                "workflow.plan",
                PRODUCER_WORKFLOW,
                {
                    "plan_id": plan.plan_id,
                    "session_id": plan.session_id,
                    "status": "EXPIRED",
                },
            ))

    def get_approval_request(
        self, request_id: str
    ) -> Tuple[ApprovalRequest, List[Tuple[str, str, Dict[str, Any]]]]:
        """Retrieve an approval request, evaluating TTL expiry safely."""
        events: List[Tuple[str, str, Dict[str, Any]]] = []
        req = self.approval_manager.get_request(request_id)
        if req.status == ApprovalStatus.EXPIRED:
            self._sync_expired_plan_state(req, events)
        return req, events

    def list_session_approvals(
        self, session_id: UUID
    ) -> Tuple[List[ApprovalRequest], List[Tuple[str, str, Dict[str, Any]]]]:
        """List all approval requests tied to *session_id*, checking TTL expirations."""
        events: List[Tuple[str, str, Dict[str, Any]]] = []
        results: List[ApprovalRequest] = []
        plan_ids = self.session_plans.get(str(session_id), [])
        for pid in plan_ids:
            req = self.approval_manager.get_request_for_plan(pid)
            if req is not None:
                if req.status == ApprovalStatus.EXPIRED:
                    self._sync_expired_plan_state(req, events)
                results.append(req)
        return results, events

    def decide_approval(
        self,
        request_id: str,
        decision: str,
        decided_by: str = "operator",
        reason: Optional[str] = None,
        execute_on_approve: bool = True,
    ) -> Tuple[Dict[str, Any], List[Tuple[str, str, Dict[str, Any]]]]:
        """Record an operator decision (APPROVED / REJECTED) and enforce workflow policy.

        Raises:
            ApprovalNotFoundError: Unknown request_id.
            ApprovalAlreadyDecidedError: Request already approved or rejected (409).
            ApprovalExpiredError: Request expired before decision (410).
        """
        events: List[Tuple[str, str, Dict[str, Any]]] = []

        # Evaluate request existence & TTL first
        current = self.approval_manager.get_request(request_id)
        if current.status == ApprovalStatus.EXPIRED:
            self._sync_expired_plan_state(current, events)
            # Attach events on exception so API can emit EXPIRED events to SSE before returning 410
            err = ApprovalExpiredError(request_id)
            setattr(err, "pending_events", events)
            setattr(err, "session_id", current.session_id)
            raise err

        if current.status in (ApprovalStatus.APPROVED, ApprovalStatus.REJECTED):
            raise ApprovalAlreadyDecidedError(request_id, current.status)

        plan = self.plans.get(current.plan_id)
        fsm = self.machines.get(current.plan_id)

        # Attach temporary collector onto FSM if present; deduplicate approval.decision
        orig_callback = fsm.on_event if fsm is not None else None
        if fsm is not None:
            def collector(et: str, payload: Dict[str, Any]) -> None:
                if et != "approval.decision":
                    events.append((et, self._producer_for_event(et), payload))
                if orig_callback is not None:
                    orig_callback(et, payload)
            fsm.on_event = collector

        try:
            if decision == "REJECTED":
                updated_req = self.approval_manager.reject(
                    request_id=request_id,
                    decided_by=decided_by,
                    reason=reason or "Rejected by operator",
                )
                events.append((
                    "approval.decision",
                    PRODUCER_APPROVAL,
                    {
                        "request_id": updated_req.request_id,
                        "plan_id": updated_req.plan_id,
                        "session_id": updated_req.session_id,
                        "decision": "REJECTED",
                        "decided_by": updated_req.decided_by,
                        "reason": updated_req.reason,
                        "decided_at": updated_req.decided_at,
                    },
                ))
                if fsm is not None and fsm.state == AgentState.AWAITING_APPROVAL:
                    rejected_plan = fsm.reject_plan(
                        reason=updated_req.reason or "Rejected by operator"
                    )
                    self.plans[rejected_plan.plan_id] = rejected_plan
                elif plan is not None:
                    plan.status = PlanStatus.REJECTED
                    plan.rejected_at = updated_req.decided_at
                    plan.rejection_reason = updated_req.reason
                    events.append((
                        "workflow.plan",
                        PRODUCER_WORKFLOW,
                        {
                            "plan_id": plan.plan_id,
                            "session_id": plan.session_id,
                            "status": "REJECTED",
                        },
                    ))

                return {
                    "approval": updated_req.model_dump(mode="json"),
                    "workflow": self.plans[updated_req.plan_id].model_dump(mode="json")
                    if updated_req.plan_id in self.plans
                    else None,
                    "executed": False,
                }, events

            # decision == "APPROVED"
            updated_req = self.approval_manager.approve(
                request_id=request_id,
                decided_by=decided_by,
                reason=reason,
            )
            events.append((
                "approval.decision",
                PRODUCER_APPROVAL,
                {
                    "request_id": updated_req.request_id,
                    "plan_id": updated_req.plan_id,
                    "session_id": updated_req.session_id,
                    "decision": "APPROVED",
                    "decided_by": updated_req.decided_by,
                    "reason": updated_req.reason,
                    "decided_at": updated_req.decided_at,
                },
            ))

            executed = False
            if fsm is not None and fsm.state == AgentState.AWAITING_APPROVAL:
                fsm.approve_plan()
                if execute_on_approve:
                    granted = {
                        PermissionScope.READ_ONLY,
                        PermissionScope.WORKSPACE_WRITE,
                        PermissionScope.SYSTEM_EXEC,
                    }
                    executed_plan = fsm.execute_plan(
                        executor=self.executor,
                        granted_scopes=granted,
                        approval_manager=self.approval_manager,
                    )
                    self.plans[executed_plan.plan_id] = executed_plan
                    executed = True
            elif plan is not None:
                plan.approved_at = updated_req.decided_at
                plan.status = PlanStatus.APPROVED

            return {
                "approval": updated_req.model_dump(mode="json"),
                "workflow": self.plans[updated_req.plan_id].model_dump(mode="json")
                if updated_req.plan_id in self.plans
                else None,
                "executed": executed,
            }, events
        finally:
            if fsm is not None:
                fsm.on_event = orig_callback

    def resume_plan(
        self, plan_id: str
    ) -> Tuple[WorkflowPlan, List[Tuple[str, str, Dict[str, Any]]]]:
        """Resume an interrupted or failed workflow from its latest checkpoint."""
        plan = self.get_plan(plan_id)
        cp = self.checkpoint_store.get_latest(plan_id)
        if cp is None:
            raise ValueError(f"No checkpoint found for plan '{plan_id}'.")

        events: List[Tuple[str, str, Dict[str, Any]]] = []
        fsm = self.machines.get(plan_id) or AgentStateMachine(
            checkpoint_store=self.checkpoint_store
        )
        orig = fsm.on_event
        fsm.on_event = lambda et, p: events.append((et, self._producer_for_event(et), p))
        try:
            granted = {PermissionScope.READ_ONLY, PermissionScope.WORKSPACE_WRITE}
            resumed = fsm.resume_from_checkpoint(
                cp,
                executor=self.executor,
                granted_scopes=granted,
                approval_manager=self.approval_manager,
            )
            self.plans[plan_id] = resumed
            self.machines[plan_id] = fsm
            return resumed, events
        finally:
            fsm.on_event = orig

    def retry_step(
        self,
        plan_id: str,
        step_id: str,
        new_parameters: Optional[Dict[str, Any]] = None,
    ) -> Tuple[WorkflowPlan, List[Tuple[str, str, Dict[str, Any]]]]:
        """Retry a failed step on an existing workflow plan."""
        self.get_plan(plan_id)
        fsm = self.machines.get(plan_id)
        if fsm is None:
            raise WorkflowNotFoundError(f"No state machine registered for plan '{plan_id}'.")

        events: List[Tuple[str, str, Dict[str, Any]]] = []
        orig = fsm.on_event
        fsm.on_event = lambda et, p: events.append((et, self._producer_for_event(et), p))
        try:
            granted = {PermissionScope.READ_ONLY, PermissionScope.WORKSPACE_WRITE}
            retried = fsm.retry_failed_step(
                step_id=step_id,
                new_parameters=new_parameters,
                executor=self.executor,
                granted_scopes=granted,
                approval_manager=self.approval_manager,
            )
            self.plans[plan_id] = retried
            return retried, events
        finally:
            fsm.on_event = orig

    def get_audit_summary(self, plan_id: str) -> Dict[str, Any]:
        """Return safe decision audit trail, step audit trail, and checkpoints (no secrets)."""
        plan = self.get_plan(plan_id)
        manager_events = [
            ev.model_dump(mode="json")
            for ev in self.approval_manager.get_audit_trail()
            if ev.plan_id == plan_id
        ]
        checkpoints = [
            {
                "checkpoint_id": cp.checkpoint_id,
                "step_index": cp.step_index,
                "completed_step_ids": cp.completed_step_ids,
                "plan_status": cp.plan_status.value
                if hasattr(cp.plan_status, "value")
                else str(cp.plan_status),
                "agent_state": cp.agent_state.value
                if hasattr(cp.agent_state, "value")
                else str(cp.agent_state),
                "created_at": cp.created_at,
                "metadata": cp.metadata,
            }
            for cp in self.checkpoint_store.list_for_plan(plan_id)
        ]
        return {
            "plan_id": plan.plan_id,
            "session_id": plan.session_id,
            "status": plan.status.value if hasattr(plan.status, "value") else str(plan.status),
            "decision_audit_trail": [
                e.model_dump(mode="json") for e in plan.audit_trail
            ] + [
                ev for ev in manager_events
                if not any(
                    existing.get("request_id") == ev.get("request_id")
                    and existing.get("decision") == ev.get("decision")
                    for existing in [e.model_dump(mode="json") for e in plan.audit_trail]
                )
            ],
            "step_audit_trail": [e.model_dump(mode="json") for e in plan.step_audit_trail],
            "checkpoints": checkpoints,
        }


workflow_service = WorkflowService()

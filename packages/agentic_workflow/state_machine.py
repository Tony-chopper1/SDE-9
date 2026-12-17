"""
Finite state machine for the Agentic Workflow module.

Manages the full lifecycle of an agent session: state transitions with
validation, plan construction with safety classification, human-approval
gating, DAG topological execution, structured error handling, and safe audit trails.
"""

from __future__ import annotations

import time
import uuid
from typing import Any, Callable, Collection, Dict, List, Optional, Tuple, Union

from packages.agentic_workflow.models import (
    ActionPlan,
    AgentState,
    AuditEvent,
    ClarificationRequest,
    PermissionScope,
    PlanStatus,
    SafetyLevel,
    StepAuditEvent,
    WorkflowCheckpoint,
    WorkflowPlan,
    WorkflowStep,
    highest_safety_level,
)
from packages.agentic_workflow.validator import PlanValidator


# ---------------------------------------------------------------------------
# Transition Table
# ---------------------------------------------------------------------------

_VALID_TRANSITIONS: Dict[AgentState, List[AgentState]] = {
    AgentState.IDLE: [AgentState.LISTENING, AgentState.ERROR],
    AgentState.LISTENING: [AgentState.PLANNING, AgentState.IDLE, AgentState.ERROR],
    AgentState.PLANNING: [
        AgentState.AWAITING_CLARIFICATION,
        AgentState.AWAITING_APPROVAL,
        AgentState.EXECUTING,
        AgentState.ERROR,
    ],
    AgentState.AWAITING_CLARIFICATION: [
        AgentState.PLANNING,
        AgentState.AWAITING_APPROVAL,
        AgentState.EXECUTING,
        AgentState.IDLE,
        AgentState.ERROR,
    ],
    AgentState.AWAITING_APPROVAL: [
        AgentState.EXECUTING,
        AgentState.IDLE,
        AgentState.ERROR,
    ],
    AgentState.EXECUTING: [AgentState.VERIFYING, AgentState.ERROR],
    AgentState.VERIFYING: [AgentState.RESPONDING, AgentState.ERROR],
    AgentState.RESPONDING: [AgentState.IDLE, AgentState.ERROR],
    AgentState.ERROR: [AgentState.IDLE],
}


class InvalidTransitionError(Exception):
    """Raised when a state transition is not permitted by the FSM rules."""


# ---------------------------------------------------------------------------
# State Transition Record
# ---------------------------------------------------------------------------


class StateTransitionRecord:
    """Immutable record of a single FSM state transition.

    Attributes:
        from_state: The originating state.
        to_state: The destination state.
        timestamp: Unix epoch seconds when the transition occurred.
        metadata: Optional contextual data associated with the transition.
    """

    __slots__ = ("from_state", "to_state", "timestamp", "metadata")

    def __init__(
        self,
        from_state: AgentState,
        to_state: AgentState,
        timestamp: float,
        metadata: Optional[Dict] = None,
    ) -> None:
        self.from_state = from_state
        self.to_state = to_state
        self.timestamp = timestamp
        self.metadata = metadata or {}

    def __repr__(self) -> str:  # pragma: no cover
        return (
            f"StateTransitionRecord({self.from_state!r} → {self.to_state!r} "
            f"@ {self.timestamp})"
        )


# ---------------------------------------------------------------------------
# Agent State Machine
# ---------------------------------------------------------------------------


class AgentStateMachine:
    """Finite state machine governing multi-step agentic decision loops.

    Features:
        * Enforces valid state transitions with comprehensive history tracking.
        * Integrates :class:`PlanValidator` for DAG cycle and dependency validation.
        * Enforces approval gate rules for sensitive / destructive plans.
        * Executes plans in DAG topological order via :meth:`execute_plan`.
        * Provides robust error recovery paths via :meth:`handle_error` and :meth:`reset`.
        * Records safe audit events for approval decisions.
    """

    def __init__(
        self,
        checkpoint_store: Optional[Any] = None,
        on_event: Optional[Callable[[str, Dict[str, Any]], None]] = None,
    ) -> None:
        self.state: AgentState = AgentState.IDLE
        self.current_plan: Optional[WorkflowPlan] = None
        self.error_context: Optional[Dict] = None
        self.transition_history: List[StateTransitionRecord] = []
        self.checkpoint_store = checkpoint_store
        self.on_event = on_event

    def _emit_event(self, event_type: str, payload: Dict[str, Any]) -> None:
        """Safely emit an observable progress event to listeners."""
        if self.on_event is not None:
            try:
                self.on_event(event_type, payload)
            except Exception:
                pass

    def create_checkpoint(
        self,
        step_index: int = 0,
        metadata: Optional[Dict[str, Any]] = None,
    ) -> Optional[WorkflowCheckpoint]:
        """Save a snapshot of the active plan state to the configured checkpoint store."""
        if self.current_plan is None or self.checkpoint_store is None:
            return None
        from packages.agentic_workflow.checkpoint import WorkflowRecoveryManager

        mgr = WorkflowRecoveryManager(self.checkpoint_store)
        return mgr.create_checkpoint(
            plan=self.current_plan,
            agent_state=self.state,
            step_index=step_index,
            metadata=metadata,
        )

    # ------------------------------------------------------------------
    # Core Transition Primitives
    # ------------------------------------------------------------------

    def transition_to(self, new_state: AgentState, metadata: Optional[Dict] = None) -> None:
        """Attempt a validated transition to *new_state*.

        Raises:
            InvalidTransitionError: If the transition is not allowed from the current state.
        """
        allowed = _VALID_TRANSITIONS.get(self.state, [])
        if new_state not in allowed:
            raise InvalidTransitionError(
                f"Transition {self.state!r} → {new_state!r} is not permitted. "
                f"Allowed targets: {[s.value for s in allowed]}"
            )
        record = StateTransitionRecord(
            from_state=self.state,
            to_state=new_state,
            timestamp=time.time(),
            metadata=metadata,
        )
        self.transition_history.append(record)
        self.state = new_state

    def can_transition_to(self, target: AgentState) -> bool:
        """Return ``True`` if transitioning to *target* is currently valid."""
        return target in _VALID_TRANSITIONS.get(self.state, [])

    # ------------------------------------------------------------------
    # Plan Construction & Validation
    # ------------------------------------------------------------------

    def build_plan(
        self,
        session_id: str,
        goal: str,
        steps: List[WorkflowStep],
        validate: bool = True,
        approval_manager: Optional[Any] = None,
        approval_ttl_seconds: Optional[float] = None,
        clarification_request: Optional[ClarificationRequest] = None,
    ) -> WorkflowPlan:
        """Construct a :class:`WorkflowPlan` and apply the safety gate.

        If *validate* is True, runs :class:`PlanValidator` to check for
        missing dependencies and circular dependency cycles.

        Args:
            session_id: Session identifier.
            goal: Natural-language objective.
            steps: List of workflow steps.
            validate: Whether to validate DAG dependencies (default: True).
            approval_manager: Optional :class:`ApprovalManager` to register an
                :class:`ApprovalRequest` when human approval is required.
            approval_ttl_seconds: Optional TTL for generated approval requests.

        Returns:
            Constructed and validated :class:`WorkflowPlan`.

        Raises:
            InvalidTransitionError: If not in PLANNING state.
            MissingDependencyError: If a step depends on an unlisted step ID.
            CircularDependencyError: If steps contain cyclic dependencies.
        """
        if self.state != AgentState.PLANNING:
            raise InvalidTransitionError(
                f"build_plan() requires state PLANNING; current state is {self.state!r}."
            )

        if validate and steps:
            PlanValidator.validate(steps)

        safety_levels = [step.safety_level for step in steps] if steps else [SafetyLevel.A]
        overall = highest_safety_level(safety_levels)
        needs_approval = overall in (SafetyLevel.C, SafetyLevel.D)
        needs_clarification = clarification_request is not None

        if needs_clarification:
            initial_status = PlanStatus.AWAITING_CLARIFICATION
        elif needs_approval:
            initial_status = PlanStatus.AWAITING_APPROVAL
        else:
            initial_status = PlanStatus.PLANNING

        plan = WorkflowPlan(
            plan_id=str(uuid.uuid4()),
            session_id=session_id,
            goal=goal,
            steps=list(steps),
            overall_safety_level=overall,
            requires_approval=needs_approval,
            requires_clarification=needs_clarification,
            clarification_request=clarification_request,
            status=initial_status,
        )
        if clarification_request is not None:
            clarification_request.plan_id = plan.plan_id
        self.current_plan = plan

        if needs_clarification:
            self.transition_to(
                AgentState.AWAITING_CLARIFICATION,
                metadata={"plan_id": plan.plan_id, "clarification_id": clarification_request.clarification_id},
            )
        elif needs_approval:
            self.transition_to(
                AgentState.AWAITING_APPROVAL,
                metadata={"plan_id": plan.plan_id, "overall_safety_level": overall.value},
            )
        else:
            self.transition_to(
                AgentState.EXECUTING,
                metadata={"plan_id": plan.plan_id, "overall_safety_level": overall.value},
            )

        if self.checkpoint_store is not None:
            self.create_checkpoint(step_index=0, metadata={"phase": "plan_created"})

        self._emit_event("workflow.plan", {
            "plan_id": plan.plan_id,
            "session_id": plan.session_id,
            "goal": plan.goal,
            "steps": [s.model_dump(mode="json") for s in plan.steps],
            "current_step_index": plan.current_step_index,
            "overall_safety_level": plan.overall_safety_level.value,
            "requires_approval": plan.requires_approval,
            "requires_clarification": plan.requires_clarification,
            "status": plan.status.value if hasattr(plan.status, "value") else str(plan.status),
            "created_at": plan.created_at,
        })
        if needs_clarification and clarification_request is not None:
            self._emit_event("workflow.clarification", {
                "clarification_id": clarification_request.clarification_id,
                "plan_id": plan.plan_id,
                "session_id": plan.session_id,
                "question": clarification_request.question,
                "ambiguous_target": clarification_request.ambiguous_target,
                "options": [o.model_dump(mode="json") for o in clarification_request.options],
            })
            return plan

        if plan.requires_approval:
            self._register_and_emit_approval_request(
                plan=plan,
                approval_manager=approval_manager,
                approval_ttl_seconds=approval_ttl_seconds,
            )

        return plan

    def _register_and_emit_approval_request(
        self,
        plan: WorkflowPlan,
        approval_manager: Optional[Any] = None,
        approval_ttl_seconds: Optional[float] = None,
    ) -> None:
        """Create and emit an approval.request event for a Level C/D plan."""
        sensitive_step = next(
            (s for s in plan.steps if s.safety_level in (SafetyLevel.C, SafetyLevel.D)),
            plan.steps[0] if plan.steps else None,
        )
        req_id = f"req-{plan.plan_id[:8]}"
        expires_at = None
        created_at = time.time()
        if approval_manager is not None:
            req = approval_manager.create_request(
                plan_id=plan.plan_id,
                session_id=plan.session_id,
                safety_level=plan.overall_safety_level,
                ttl_seconds=approval_ttl_seconds,
                step_id=sensitive_step.id if sensitive_step else None,
            )
            req_id = req.request_id
            expires_at = req.expires_at
            created_at = req.created_at

        self._emit_event("approval.request", {
            "request_id": req_id,
            "plan_id": plan.plan_id,
            "session_id": plan.session_id,
            "safety_level": plan.overall_safety_level.value,
            "status": "PENDING",
            "created_at": created_at,
            "expires_at": expires_at,
            "step_id": sensitive_step.id if sensitive_step else None,
            "step_number": sensitive_step.step_number if sensitive_step else None,
            "tool_name": sensitive_step.tool_name if sensitive_step else None,
            "description": sensitive_step.description if sensitive_step else plan.goal,
            "action": sensitive_step.description if sensitive_step else plan.goal,
            "parameters": dict(sensitive_step.parameters) if sensitive_step else {},
        })

    def resolve_clarification(
        self,
        option_id: str,
        approval_manager: Optional[Any] = None,
        approval_ttl_seconds: Optional[float] = None,
    ) -> WorkflowPlan:
        """Resolve an active clarification prompt and advance to AWAITING_APPROVAL or EXECUTING."""
        if self.state != AgentState.AWAITING_CLARIFICATION:
            raise InvalidTransitionError(
                f"resolve_clarification() requires AWAITING_CLARIFICATION; current state is {self.state!r}."
            )
        if self.current_plan is None or self.current_plan.clarification_request is None:
            raise RuntimeError("No active clarification request on current_plan.")

        clar = self.current_plan.clarification_request
        matched = next((o for o in clar.options if o.option_id == option_id), None)
        if matched is None:
            raise ValueError(f"Unknown clarification option_id '{option_id}'.")

        now = time.time()
        clar.selected_option_id = option_id
        clar.resolved = True
        clar.resolved_at = now
        self.current_plan.requires_clarification = False

        # Apply target_mode / metadata onto matching steps
        if matched.target_mode:
            for step in self.current_plan.steps:
                if step.tool_name in ("desktop.focus_app", "desktop.launch_app"):
                    step.parameters["target_mode"] = matched.target_mode
                    if matched.target_mode == "new_instance" and step.tool_name == "desktop.launch_app":
                        step.parameters["new_instance"] = True
        for k, v in matched.metadata.items():
            if self.current_plan.steps:
                self.current_plan.steps[0].parameters[k] = v

        self.current_plan.audit_trail.append(
            AuditEvent(
                step_id=None,
                plan_id=self.current_plan.plan_id,
                decision="CLARIFICATION_RESOLVED",
                reason=f"Selected option '{option_id}'",
                timestamp=now,
            )
        )

        if self.current_plan.requires_approval:
            self.current_plan.status = PlanStatus.AWAITING_APPROVAL
            self.transition_to(
                AgentState.AWAITING_APPROVAL,
                metadata={"plan_id": self.current_plan.plan_id, "clarification_option": option_id},
            )
            self._register_and_emit_approval_request(
                plan=self.current_plan,
                approval_manager=approval_manager,
                approval_ttl_seconds=approval_ttl_seconds,
            )
        else:
            self.current_plan.status = PlanStatus.EXECUTING
            self.transition_to(
                AgentState.EXECUTING,
                metadata={"plan_id": self.current_plan.plan_id, "clarification_option": option_id},
            )

        if self.checkpoint_store is not None:
            self.create_checkpoint(step_index=0, metadata={"phase": "clarification_resolved"})

        return self.current_plan

    # ------------------------------------------------------------------
    # Approval Handling
    # ------------------------------------------------------------------

    def approve_plan(self) -> WorkflowPlan:
        """Approve the pending plan and transition to ``EXECUTING``."""
        if self.state != AgentState.AWAITING_APPROVAL:
            raise InvalidTransitionError(
                f"approve_plan() requires state AWAITING_APPROVAL; current state is {self.state!r}."
            )
        if self.current_plan is None:
            raise RuntimeError("No current plan exists to approve.")

        now = time.time()
        self.current_plan.approved_at = now
        self.current_plan.status = PlanStatus.APPROVED
        self.current_plan.execution_logs.append(
            f"[{now}] Plan approved; transitioning to EXECUTING."
        )

        # Record audit event on the plan
        event = AuditEvent(
            step_id=None,
            decision="APPROVED",
            reason="Plan approved by operator",
            timestamp=now,
            plan_id=self.current_plan.plan_id,
        )
        self.current_plan.audit_trail.append(event)

        self.transition_to(
            AgentState.EXECUTING,
            metadata={"plan_id": self.current_plan.plan_id, "action": "approved"},
        )
        if self.checkpoint_store is not None:
            self.create_checkpoint(step_index=0, metadata={"phase": "approved"})
        self._emit_event("approval.decision", {
            "plan_id": self.current_plan.plan_id,
            "decision": "APPROVED",
            "decided_at": self.current_plan.approved_at,
        })
        self._emit_event("workflow.plan", {
            "plan_id": self.current_plan.plan_id,
            "status": "APPROVED",
        })
        return self.current_plan

    def reject_plan(self, reason: str) -> WorkflowPlan:
        """Reject the pending plan, mark steps as rejected, and return to ``IDLE``."""
        if self.state != AgentState.AWAITING_APPROVAL:
            raise InvalidTransitionError(
                f"reject_plan() requires state AWAITING_APPROVAL; current state is {self.state!r}."
            )
        if self.current_plan is None:
            raise RuntimeError("No current plan exists to reject.")

        now = time.time()
        self.current_plan.rejected_at = now
        self.current_plan.rejection_reason = reason
        self.current_plan.status = PlanStatus.REJECTED
        self.current_plan.execution_logs.append(f"[{now}] Plan rejected: {reason}")

        # Record safe audit event on the plan
        event = AuditEvent(
            step_id=None,
            decision="REJECTED",
            reason=reason,
            timestamp=now,
            plan_id=self.current_plan.plan_id,
        )
        self.current_plan.audit_trail.append(event)

        for step in self.current_plan.steps:
            if step.status == "pending":
                step.status = "rejected"

        self.transition_to(
            AgentState.IDLE,
            metadata={
                "plan_id": self.current_plan.plan_id,
                "action": "rejected",
                "reason": reason,
            },
        )
        rejected_plan = self.current_plan
        self._emit_event("approval.decision", {
            "plan_id": rejected_plan.plan_id,
            "decision": "REJECTED",
            "reason": reason,
            "decided_at": rejected_plan.rejected_at,
        })
        self._emit_event("workflow.plan", {
            "plan_id": rejected_plan.plan_id,
            "status": "REJECTED",
        })
        self.current_plan = None
        return rejected_plan

    # ------------------------------------------------------------------
    # Plan Execution in Topological DAG Order
    # ------------------------------------------------------------------

    def execute_plan(
        self,
        executor: Optional[Any] = None,
        granted_scopes: Optional[Collection[PermissionScope]] = None,
        approval_manager: Optional[Any] = None,
    ) -> WorkflowPlan:
        """Execute the active plan's steps in prerequisite DAG topological order.

        Transitions:
            EXECUTING → VERIFYING → RESPONDING → IDLE (on success)
            EXECUTING → ERROR (on step failure, cancellation, or approval block)

        Args:
            executor: Instance of :class:`MockToolExecutor`. Created if None.
            granted_scopes: Scopes granted to caller for tool permission checking.
            approval_manager: Optional :class:`ApprovalManager` to verify approval gate.

        Returns:
            The executed :class:`WorkflowPlan`.

        Raises:
            RuntimeError: If there is no current plan.
            PermissionError: If execution is blocked by the approval gate.
        """
        if self.current_plan is None:
            raise RuntimeError("No active plan to execute.")

        if self.state != AgentState.EXECUTING:
            raise InvalidTransitionError(
                f"execute_plan() requires state EXECUTING; current state is {self.state!r}."
            )

        # Non-negotiable Approval Safety Check
        if approval_manager is not None:
            if not approval_manager.is_execution_permitted(self.current_plan):
                # Record a safe audit event (no sensitive arguments)
                import time as _time
                req = approval_manager.get_request_for_plan(self.current_plan.plan_id)
                decision = "EXPIRED"
                audit_reason = "Execution blocked by approval gate: approval missing, rejected, or expired."
                if req is not None:
                    decision = req.status.value.upper()
                    if req.reason:
                        audit_reason = req.reason
                audit_event = AuditEvent(
                    step_id=self.current_plan.plan_id,
                    decision=decision,
                    reason=audit_reason,
                    timestamp=_time.time(),
                    plan_id=self.current_plan.plan_id,
                )
                self.current_plan.audit_trail.append(audit_event)
                self.handle_error("Execution blocked: Plan approval is missing, rejected, or expired.")
                raise PermissionError("Plan execution is not permitted by approval gate.")
        else:
            if self.current_plan.requires_approval and self.current_plan.approved_at is None:
                self.handle_error("Execution blocked: Plan requires approval.")
                raise PermissionError("Plan requires approval before execution.")
            if self.current_plan.rejected_at is not None:
                self.handle_error("Execution blocked: Plan has been rejected.")
                raise PermissionError("Plan was rejected.")

        from packages.agentic_workflow.mock_executor import MockToolExecutor
        from packages.agentic_workflow.registry import ToolRegistry

        exec_instance = executor or MockToolExecutor(registry=ToolRegistry())

        if exec_instance.is_cancelled:
            self.current_plan.status = PlanStatus.CANCELLED
            self.handle_error("Execution cancelled before starting.")
            return self.current_plan

        # Compute DAG topological order
        ordered_ids = PlanValidator.get_topological_order(self.current_plan)
        step_map = {s.id: s for s in self.current_plan.steps}

        self.current_plan.status = PlanStatus.EXECUTING
        self._emit_event("workflow.plan", {
            "plan_id": self.current_plan.plan_id,
            "status": "EXECUTING",
            "current_step_index": self.current_plan.current_step_index,
        })

        for idx, step_id in enumerate(ordered_ids):
            if exec_instance.is_cancelled:
                self.current_plan.status = PlanStatus.CANCELLED
                self.handle_error("Execution cancelled during plan steps.")
                self._emit_event("workflow.plan", {
                    "plan_id": self.current_plan.plan_id,
                    "status": "CANCELLED",
                })
                return self.current_plan

            step = step_map[step_id]
            self.current_plan.current_step_index = idx

            # If already completed (e.g. from restored checkpoint), skip re-execution!
            if step.status == "completed":
                self.current_plan.step_audit_trail.append(
                    StepAuditEvent(
                        step_id=step.id,
                        plan_id=self.current_plan.plan_id,
                        tool_name=step.tool_name,
                        event_type="STEP_SKIPPED",
                        status="completed",
                        idempotency_key=getattr(step, "idempotency_key", None),
                        reason="Step already completed in checkpoint; skipped re-execution",
                        timestamp=time.time(),
                        step_index=idx,
                    )
                )
                continue

            # Emit step running progress event and start step audit record
            self._emit_event("workflow.step", {
                "plan_id": self.current_plan.plan_id,
                "step_id": step.id,
                "status": "running",
                "step_number": step.step_number,
                "tool_name": step.tool_name,
            })
            self.current_plan.step_audit_trail.append(
                StepAuditEvent(
                    step_id=step.id,
                    plan_id=self.current_plan.plan_id,
                    tool_name=step.tool_name,
                    event_type="STEP_STARTED",
                    status="running",
                    timestamp=time.time(),
                    step_index=idx,
                )
            )

            res = exec_instance.execute_step(
                step=step,
                granted_scopes=granted_scopes,
            )

            # Record step completion / failure in step audit trail
            self.current_plan.step_audit_trail.append(
                StepAuditEvent(
                    step_id=step.id,
                    plan_id=self.current_plan.plan_id,
                    tool_name=step.tool_name,
                    event_type="STEP_COMPLETED" if res.success else "STEP_FAILED",
                    status=step.status,
                    duration_ms=res.duration_ms,
                    idempotency_key=getattr(step, "idempotency_key", None),
                    reason=res.error if not res.success else None,
                    timestamp=time.time(),
                    step_index=idx,
                )
            )

            self._emit_event("workflow.step", {
                "plan_id": self.current_plan.plan_id,
                "step_id": step.id,
                "status": step.status,
                "step_number": step.step_number,
                "tool_name": step.tool_name,
                "result": step.result,
                "error": step.error,
            })

            # Checkpoint after step completion if store configured
            if self.checkpoint_store is not None:
                self.create_checkpoint(step_index=idx)

            if not res.success:
                self.current_plan.status = PlanStatus.FAILED
                if self.checkpoint_store is not None:
                    self.create_checkpoint(step_index=idx, metadata={"failed_step": step.id})
                self.handle_error(
                    f"Execution failed at step '{step.id}' ({step.tool_name}): {res.error}"
                )
                self._emit_event("workflow.plan", {
                    "plan_id": self.current_plan.plan_id,
                    "status": "FAILED",
                    "error": res.error,
                })
                return self.current_plan

        # All steps succeeded: advance through verification and response to IDLE
        self.transition_to(AgentState.VERIFYING)
        self.transition_to(AgentState.RESPONDING)
        self.transition_to(AgentState.IDLE)

        self.current_plan.status = PlanStatus.COMPLETED
        if self.checkpoint_store is not None:
            self.create_checkpoint(step_index=len(ordered_ids), metadata={"completed": True})

        self._emit_event("workflow.plan", {
            "plan_id": self.current_plan.plan_id,
            "status": "COMPLETED",
        })
        return self.current_plan

    def resume_from_checkpoint(
        self,
        checkpoint_or_id: Union[str, WorkflowCheckpoint],
        executor: Optional[Any] = None,
        granted_scopes: Optional[Collection[PermissionScope]] = None,
        approval_manager: Optional[Any] = None,
    ) -> WorkflowPlan:
        """Resume execution of a workflow from a saved checkpoint, skipping completed steps."""
        from packages.agentic_workflow.checkpoint import WorkflowRecoveryManager

        recovery = WorkflowRecoveryManager(self.checkpoint_store)
        if isinstance(checkpoint_or_id, str):
            cp = recovery.store.get(checkpoint_or_id)
            if cp is None:
                raise ValueError(f"Checkpoint '{checkpoint_or_id}' not found.")
        else:
            cp = checkpoint_or_id

        if not recovery.can_resume(cp):
            raise RuntimeError(
                f"Checkpoint '{cp.checkpoint_id}' cannot be resumed (status={cp.plan_status})."
            )

        # Restore plan from checkpoint snapshot
        restored_plan = recovery.restore_plan(cp, reset_failed_step=True)

        # Reset FSM if recovering from ERROR before restoring current_plan
        if self.state == AgentState.ERROR:
            self.reset()

        self.current_plan = restored_plan

        # Record resume audit event
        self.current_plan.audit_trail.append(
            AuditEvent(
                step_id=None,
                plan_id=restored_plan.plan_id,
                decision="RESUMED",
                reason=f"Resumed from checkpoint '{cp.checkpoint_id}'",
                timestamp=time.time(),
            )
        )

        # Transition state appropriately to EXECUTING or AWAITING_APPROVAL
        if self.state == AgentState.IDLE:
            self.transition_to(AgentState.LISTENING)
            self.transition_to(AgentState.PLANNING)
            if restored_plan.requires_approval and restored_plan.approved_at is None:
                self.transition_to(AgentState.AWAITING_APPROVAL)
                self._emit_event("workflow.plan", {
                    "plan_id": restored_plan.plan_id,
                    "session_id": restored_plan.session_id,
                    "status": "AWAITING_APPROVAL",
                    "resumed_from_checkpoint": cp.checkpoint_id,
                })
                return restored_plan
            self.transition_to(AgentState.EXECUTING)
        elif self.state == AgentState.PLANNING:
            if restored_plan.requires_approval and restored_plan.approved_at is None:
                self.transition_to(AgentState.AWAITING_APPROVAL)
                return restored_plan
            self.transition_to(AgentState.EXECUTING)
        elif self.state == AgentState.AWAITING_APPROVAL:
            if restored_plan.requires_approval and restored_plan.approved_at is None:
                return restored_plan
            self.transition_to(AgentState.EXECUTING)

        self._emit_event("workflow.plan", {
            "plan_id": restored_plan.plan_id,
            "session_id": restored_plan.session_id,
            "status": "EXECUTING",
            "resumed_from_checkpoint": cp.checkpoint_id,
        })

        return self.execute_plan(
            executor=executor,
            granted_scopes=granted_scopes,
            approval_manager=approval_manager,
        )

    def retry_failed_step(
        self,
        step_id: str,
        new_parameters: Optional[Dict[str, Any]] = None,
        executor: Optional[Any] = None,
        granted_scopes: Optional[Collection[PermissionScope]] = None,
        approval_manager: Optional[Any] = None,
    ) -> WorkflowPlan:
        """Retry a failed step with optional updated parameters and resume plan execution."""
        if self.current_plan is None:
            raise RuntimeError("No active plan to retry.")

        plan_to_retry = self.current_plan
        target_step = next((s for s in plan_to_retry.steps if s.id == step_id), None)
        if target_step is None:
            raise ValueError(f"Step '{step_id}' not found in active plan.")

        target_step.status = "pending"
        target_step.error = None
        target_step.retry_count += 1
        if new_parameters is not None:
            target_step.parameters.update(new_parameters)
            target_step.idempotency_key = None

        plan_to_retry.step_audit_trail.append(
            StepAuditEvent(
                step_id=step_id,
                plan_id=plan_to_retry.plan_id,
                tool_name=target_step.tool_name,
                event_type="STEP_RETRIED",
                status="pending",
                reason="Step retry triggered by operator or recovery policy",
                timestamp=time.time(),
            )
        )

        self._emit_event("workflow.step", {
            "plan_id": plan_to_retry.plan_id,
            "step_id": target_step.id,
            "status": "pending",
            "step_number": target_step.step_number,
            "tool_name": target_step.tool_name,
            "retry_count": target_step.retry_count,
        })

        if self.state == AgentState.ERROR:
            self.reset()
            self.current_plan = plan_to_retry
            self.transition_to(AgentState.LISTENING)
            self.transition_to(AgentState.PLANNING)
            self.transition_to(AgentState.EXECUTING)
        elif self.state != AgentState.EXECUTING and self.can_transition_to(AgentState.EXECUTING):
            self.transition_to(AgentState.EXECUTING)

        return self.execute_plan(
            executor=executor,
            granted_scopes=granted_scopes,
            approval_manager=approval_manager,
        )

    # ------------------------------------------------------------------
    # Error Handling & Recovery
    # ------------------------------------------------------------------

    def handle_error(self, error_message: str) -> Dict:
        """Transition to ``ERROR`` and capture recovery metadata."""
        previous_state = self.state
        recovery_metadata: Dict = {
            "error_message": error_message,
            "previous_state": previous_state.value,
            "timestamp": time.time(),
            "plan_id": self.current_plan.plan_id if self.current_plan else None,
        }
        self.error_context = recovery_metadata
        self.transition_to(AgentState.ERROR, metadata=recovery_metadata)
        return recovery_metadata

    def reset(self) -> None:
        """Recover from ``ERROR`` state and return the machine to ``IDLE``."""
        if self.state != AgentState.ERROR:
            raise InvalidTransitionError(
                f"reset() can only be called from ERROR state; current state is {self.state!r}."
            )
        self.transition_to(AgentState.IDLE, metadata={"action": "reset_after_error"})
        self.current_plan = None
        self.error_context = None

    # ------------------------------------------------------------------
    # Inspection Helpers
    # ------------------------------------------------------------------

    def get_transition_history(self) -> List[Tuple[str, str, float]]:
        """Return the transition history as a list of ``(from, to, timestamp)`` tuples."""
        return [
            (r.from_state.value, r.to_state.value, r.timestamp)
            for r in self.transition_history
        ]

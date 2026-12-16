"""
Reasoning-to-Workflow Bridge for the Agentic Workflow module.

Connects structured reasoning proposals (e.g. ``ReasoningResult`` from
``packages.context_reasoning``) to the workflow policy gate, FSM lifecycle,
checkpoint store, approval manager, and harmless tool executor.
"""

from __future__ import annotations

import math
import uuid
from typing import Any, Callable, Collection, Dict, List, Optional

from pydantic import BaseModel, Field

from packages.agentic_workflow.approval import ApprovalManager
from packages.agentic_workflow.checkpoint import CheckpointStore
from packages.agentic_workflow.mock_executor import MockToolExecutor
from packages.agentic_workflow.models import (
    ActionCategory,
    AgentState,
    ApprovalRequest,
    ClarificationOption,
    ClarificationRequest,
    PermissionScope,
    PlanStatus,
    SafetyLevel,
    WorkflowPlan,
    WorkflowStep,
    highest_safety_level,
)
from packages.agentic_workflow.policy import POLICY_MATRIX, requires_human_approval
from packages.agentic_workflow.registry import ToolParameterError, ToolRegistry
from packages.agentic_workflow.state_machine import AgentStateMachine
from packages.agentic_workflow.validator import PlanValidator, PolicyViolationError


class ReasoningBridgeResult(BaseModel):
    """Outcome of translating and scheduling a reasoning proposal as a workflow."""

    session_id: str
    intent: str
    requires_tool: bool = False
    direct_response: Optional[str] = None
    tool_name: Optional[str] = None
    permission_granted: bool = False
    approval_required: bool = False
    clarification_required: bool = False
    plan_created: bool = False
    executed: bool = False
    status: str = "not_required"
    plan: Optional[WorkflowPlan] = None
    approval_request: Optional[ApprovalRequest] = None
    clarification_request: Optional[ClarificationRequest] = None
    error: Optional[str] = None
    steps_summary: List[Dict[str, Any]] = Field(default_factory=list)


class ReasoningWorkflowBridge:
    """Translates reasoning decisions into validated, policy-gated workflow plans.

    Responsibilities:
        1. Verify whether the reasoning proposal requires tool execution and
           meets the minimum confidence threshold.
        2. Check ``ToolRegistry`` allow-listing, parameter schemas, and scopes.
        3. Classify action safety levels (A/B auto-proceed vs C/D approval gate).
        4. Build the DAG-validated ``WorkflowPlan`` through ``AgentStateMachine``.
        5. Register an ``ApprovalRequest`` for Level C/D actions without executing
           any tools, or execute safe Level A/B steps with idempotency keys.
    """

    def __init__(
        self,
        registry: Optional[ToolRegistry] = None,
        approval_manager: Optional[ApprovalManager] = None,
        checkpoint_store: Optional[CheckpointStore] = None,
        executor: Optional[MockToolExecutor] = None,
        on_event: Optional[Callable[[str, Dict[str, Any]], None]] = None,
        min_confidence: float = 0.5,
        default_ttl_seconds: float = 300.0,
    ) -> None:
        self.registry = registry or ToolRegistry(load_defaults=True)
        self.approval_manager = approval_manager or ApprovalManager(
            default_ttl_seconds=default_ttl_seconds
        )
        self.checkpoint_store = checkpoint_store
        self.executor = executor or MockToolExecutor(registry=self.registry)
        self.on_event = on_event
        self.min_confidence = min_confidence
        self.default_ttl_seconds = default_ttl_seconds

    def plan_from_reasoning(
        self,
        session_id: str,
        reasoning_result: Any,
        goal: Optional[str] = None,
        granted_scopes: Optional[Collection[PermissionScope]] = None,
        auto_execute: bool = True,
        strict_scope_gate: bool = False,
        ttl_seconds: Optional[float] = None,
        state_machine: Optional[AgentStateMachine] = None,
    ) -> ReasoningBridgeResult:
        """Translate a ``ReasoningResult`` object into a policy-evaluated workflow.

        Args:
            session_id: Active session identifier.
            reasoning_result: Decision object from reasoning (duck-typed for
                ``intent``, ``requires_tool``, ``planned_tool_name``,
                ``tool_parameters``, ``direct_response``, ``confidence``).
            goal: Optional human-readable workflow goal.
            granted_scopes: Caller permission scopes (defaults to ``{READ_ONLY}``).
            auto_execute: Whether to execute auto-approved A/B plans immediately.
            strict_scope_gate: If ``True``, blocks even approval-gated plan
                creation when caller lacks elevated scopes upfront; if ``False``,
                Level C/D actions are queued into ``AWAITING_APPROVAL`` so human
                sign-off can grant execution scope.
            ttl_seconds: Optional approval TTL override in seconds.
            state_machine: Optional existing :class:`AgentStateMachine`.

        Returns:
            A :class:`ReasoningBridgeResult` summarizing workflow & approval state.
        """
        intent = str(getattr(reasoning_result, "intent", "UNKNOWN") or "UNKNOWN")
        requires_tool = bool(getattr(reasoning_result, "requires_tool", False))
        raw_tool_name = getattr(reasoning_result, "planned_tool_name", None)
        raw_tool_params = getattr(reasoning_result, "tool_parameters", None)
        direct_response = getattr(reasoning_result, "direct_response", None)
        raw_confidence = getattr(reasoning_result, "confidence", 1.0)

        try:
            confidence = float(1.0 if raw_confidence is None else raw_confidence)
        except (TypeError, ValueError):
            return ReasoningBridgeResult(
                session_id=session_id,
                intent=intent,
                requires_tool=requires_tool,
                direct_response=direct_response,
                tool_name=raw_tool_name if isinstance(raw_tool_name, str) else None,
                status="invalid_parameters",
                error="Malformed reasoning confidence value.",
            )

        if math.isnan(confidence) or math.isinf(confidence):
            return ReasoningBridgeResult(
                session_id=session_id,
                intent=intent,
                requires_tool=requires_tool,
                direct_response=direct_response,
                tool_name=raw_tool_name if isinstance(raw_tool_name, str) else None,
                status="invalid_parameters",
                error="Invalid non-finite reasoning confidence value.",
            )

        if not requires_tool or not raw_tool_name:
            return ReasoningBridgeResult(
                session_id=session_id,
                intent=intent,
                requires_tool=False,
                direct_response=direct_response,
                status="not_required",
            )

        if not isinstance(raw_tool_name, str) or not raw_tool_name.strip():
            return ReasoningBridgeResult(
                session_id=session_id,
                intent=intent,
                requires_tool=True,
                direct_response=direct_response,
                status="invalid_parameters",
                error="Malformed planned_tool_name; expected a non-empty string.",
            )
        tool_name = raw_tool_name.strip()

        if confidence < self.min_confidence:
            return ReasoningBridgeResult(
                session_id=session_id,
                intent=intent,
                requires_tool=True,
                direct_response=direct_response,
                tool_name=tool_name,
                status="low_confidence",
                error=(
                    f"Reasoning confidence {confidence:.2f} is below policy threshold "
                    f"{self.min_confidence:.2f}."
                ),
            )

        if not self.registry.is_registered(tool_name):
            return ReasoningBridgeResult(
                session_id=session_id,
                intent=intent,
                requires_tool=True,
                direct_response=direct_response,
                tool_name=tool_name,
                permission_granted=False,
                status="tool_not_registered",
                error=f"Tool '{tool_name}' is not registered in the allow-list.",
            )

        spec = self.registry.get_spec(tool_name)
        policy_entry = POLICY_MATRIX.get(tool_name)
        safety_level = (
            highest_safety_level([spec.safety_level, policy_entry.safety_level])
            if policy_entry is not None
            else spec.safety_level
        )
        requires_human = requires_human_approval(safety_level)

        scopes = set(granted_scopes) if granted_scopes is not None else {PermissionScope.READ_ONLY}
        has_scope = self.registry.check_permission(tool_name, scopes)

        # Low-risk actions without caller permission OR strict mode blocks upfront
        if not has_scope and (strict_scope_gate or not requires_human):
            return ReasoningBridgeResult(
                session_id=session_id,
                intent=intent,
                requires_tool=True,
                direct_response=direct_response,
                tool_name=tool_name,
                permission_granted=False,
                approval_required=requires_human,
                status="permission_denied",
                error=(
                    f"Permission denied for tool '{tool_name}'; required scope "
                    f"'{spec.permission_scope.value}'."
                ),
            )

        # Normalize and strictly validate LLM tool_parameters before WorkflowPlan creation
        try:
            normalized_params = self.registry.normalize_and_validate_parameters(
                tool_name=tool_name,
                raw_parameters=raw_tool_params,
                strip_extra=True,
            )
        except ToolParameterError as exc:
            return ReasoningBridgeResult(
                session_id=session_id,
                intent=intent,
                requires_tool=True,
                direct_response=direct_response,
                tool_name=tool_name,
                permission_granted=has_scope,
                approval_required=requires_human,
                plan_created=False,
                executed=False,
                status="invalid_parameters",
                error=str(exc),
            )

        step = WorkflowStep(
            id=f"step-{uuid.uuid4().hex[:8]}",
            step_number=1,
            description=f"{intent}: invoke {tool_name}",
            tool_name=tool_name,
            parameters=normalized_params,
            safety_level=safety_level,
            is_idempotent=spec.is_idempotent,
            action_category=(
                policy_entry.action_category
                if policy_entry is not None
                else ActionCategory.GENERAL
            ),
        )
        if spec.is_idempotent:
            step.idempotency_key = MockToolExecutor.compute_idempotency_key(
                tool_name=tool_name,
                parameters=normalized_params,
                step_id=step.id,
            )

        clarification_req: Optional[ClarificationRequest] = None
        needs_clarification = bool(
            getattr(reasoning_result, "needs_clarification", False)
            or intent == "AMBIGUOUS_TARGET"
        )
        if needs_clarification:
            raw_opts = getattr(reasoning_result, "clarification_options", None) or []
            options: List[ClarificationOption] = []
            for idx, opt in enumerate(raw_opts):
                if isinstance(opt, ClarificationOption):
                    options.append(opt)
                elif isinstance(opt, dict):
                    options.append(ClarificationOption.model_validate(opt))
                else:
                    options.append(
                        ClarificationOption(
                            option_id=f"opt-{idx + 1}",
                            label=str(opt),
                        )
                    )
            if not options:
                target_label = (
                    normalized_params.get("app_name")
                    or normalized_params.get("path")
                    or tool_name
                )
                options = [
                    ClarificationOption(
                        option_id="existing_window",
                        label=f"Use already-open {target_label} window",
                        target_mode="existing_window",
                    ),
                    ClarificationOption(
                        option_id="new_instance",
                        label=f"Open a new {target_label} instance",
                        target_mode="new_instance",
                    ),
                ]
            clarification_req = ClarificationRequest(
                session_id=session_id,
                question=str(
                    getattr(reasoning_result, "clarification_question", None)
                    or f"Multiple targets detected for {tool_name}. How should I proceed?"
                ),
                ambiguous_target=str(
                    normalized_params.get("app_name")
                    or normalized_params.get("path")
                    or tool_name
                ),
                options=options,
            )

        fsm = state_machine or AgentStateMachine(
            checkpoint_store=self.checkpoint_store,
            on_event=self.on_event,
        )
        if fsm.state == AgentState.IDLE:
            fsm.transition_to(AgentState.LISTENING)
        if fsm.state == AgentState.LISTENING:
            fsm.transition_to(AgentState.PLANNING)

        plan_goal = goal or direct_response or f"Execute {intent} via {tool_name}"
        plan = fsm.build_plan(
            session_id=session_id,
            goal=plan_goal,
            steps=[step],
            approval_manager=self.approval_manager,
            approval_ttl_seconds=ttl_seconds or self.default_ttl_seconds,
            clarification_request=clarification_req,
        )

        if plan.requires_clarification:
            return ReasoningBridgeResult(
                session_id=session_id,
                intent=intent,
                requires_tool=True,
                direct_response=direct_response,
                tool_name=tool_name,
                permission_granted=has_scope,
                approval_required=plan.requires_approval,
                clarification_required=True,
                plan_created=True,
                executed=False,
                status="awaiting_clarification",
                plan=plan,
                clarification_request=plan.clarification_request,
                steps_summary=[
                    {"id": s.id, "tool_name": s.tool_name, "status": s.status}
                    for s in plan.steps
                ],
            )

        approval_req = self.approval_manager.get_request_for_plan(plan.plan_id)

        if plan.requires_approval:
            # Strict gate: NEVER execute before explicit human sign-off
            return ReasoningBridgeResult(
                session_id=session_id,
                intent=intent,
                requires_tool=True,
                direct_response=direct_response,
                tool_name=tool_name,
                permission_granted=has_scope,
                approval_required=True,
                plan_created=True,
                executed=False,
                status="awaiting_approval",
                plan=plan,
                approval_request=approval_req,
                steps_summary=[
                    {"id": s.id, "tool_name": s.tool_name, "status": s.status}
                    for s in plan.steps
                ],
            )

        if auto_execute:
            executed_plan = fsm.execute_plan(
                executor=self.executor,
                granted_scopes=scopes,
                approval_manager=self.approval_manager,
            )
            plan_status_str = (
                executed_plan.status.value
                if isinstance(executed_plan.status, PlanStatus)
                else str(executed_plan.status)
            )
            return ReasoningBridgeResult(
                session_id=session_id,
                intent=intent,
                requires_tool=True,
                direct_response=direct_response,
                tool_name=tool_name,
                permission_granted=has_scope,
                approval_required=False,
                plan_created=True,
                executed=True,
                status="completed" if plan_status_str == "COMPLETED" else "failed",
                plan=executed_plan,
                approval_request=None,
                error=fsm.error_context.get("error_message") if plan_status_str == "FAILED" else None,
                steps_summary=[
                    {"id": s.id, "tool_name": s.tool_name, "status": s.status, "result": s.result}
                    for s in executed_plan.steps
                ],
            )

        return ReasoningBridgeResult(
            session_id=session_id,
            intent=intent,
            requires_tool=True,
            direct_response=direct_response,
            tool_name=tool_name,
            permission_granted=has_scope,
            approval_required=False,
            plan_created=True,
            executed=False,
            status="planned",
            plan=plan,
            approval_request=None,
            steps_summary=[
                {"id": s.id, "tool_name": s.tool_name, "status": s.status}
                for s in plan.steps
            ],
        )

    def plan_steps_from_proposal(
        self,
        session_id: str,
        goal: str,
        steps: List[WorkflowStep],
        granted_scopes: Optional[Collection[PermissionScope]] = None,
        auto_execute: bool = True,
        ttl_seconds: Optional[float] = None,
        state_machine: Optional[AgentStateMachine] = None,
        clarification_request: Optional[ClarificationRequest] = None,
    ) -> ReasoningBridgeResult:
        """Schedule an explicit multi-step workflow proposal under policy & approval gates."""
        for step in steps:
            if not self.registry.is_registered(step.tool_name):
                return ReasoningBridgeResult(
                    session_id=session_id,
                    intent="MULTI_STEP_WORKFLOW",
                    requires_tool=True,
                    tool_name=step.tool_name,
                    permission_granted=False,
                    status="tool_not_registered",
                    error=f"Tool '{step.tool_name}' is not registered in the allow-list.",
                )

        try:
            PlanValidator.validate_policy(steps, registry=self.registry)
        except PolicyViolationError as exc:
            return ReasoningBridgeResult(
                session_id=session_id,
                intent="MULTI_STEP_WORKFLOW",
                requires_tool=True,
                tool_name=exc.tool_name,
                permission_granted=False,
                plan_created=False,
                executed=False,
                status="policy_violation",
                error=str(exc),
            )

        for step in steps:
            if step.action_category is None and step.tool_name in POLICY_MATRIX:
                step.action_category = POLICY_MATRIX[step.tool_name].action_category
            try:
                step.parameters = self.registry.normalize_and_validate_parameters(
                    tool_name=step.tool_name,
                    raw_parameters=step.parameters,
                    strip_extra=True,
                )
            except ToolParameterError as exc:
                return ReasoningBridgeResult(
                    session_id=session_id,
                    intent="MULTI_STEP_WORKFLOW",
                    requires_tool=True,
                    tool_name=step.tool_name,
                    permission_granted=False,
                    plan_created=False,
                    executed=False,
                    status="invalid_parameters",
                    error=str(exc),
                )

        scopes = set(granted_scopes) if granted_scopes is not None else {PermissionScope.READ_ONLY}
        fsm = state_machine or AgentStateMachine(
            checkpoint_store=self.checkpoint_store,
            on_event=self.on_event,
        )
        if fsm.state == AgentState.IDLE:
            fsm.transition_to(AgentState.LISTENING)
        if fsm.state == AgentState.LISTENING:
            fsm.transition_to(AgentState.PLANNING)

        plan = fsm.build_plan(
            session_id=session_id,
            goal=goal,
            steps=steps,
            approval_manager=self.approval_manager,
            approval_ttl_seconds=ttl_seconds or self.default_ttl_seconds,
            clarification_request=clarification_request,
        )
        if plan.requires_clarification:
            return ReasoningBridgeResult(
                session_id=session_id,
                intent="MULTI_STEP_WORKFLOW",
                requires_tool=True,
                tool_name=steps[0].tool_name if steps else None,
                permission_granted=False,
                approval_required=plan.requires_approval,
                clarification_required=True,
                plan_created=True,
                executed=False,
                status="awaiting_clarification",
                plan=plan,
                clarification_request=plan.clarification_request,
                steps_summary=[
                    {"id": s.id, "tool_name": s.tool_name, "status": s.status}
                    for s in plan.steps
                ],
            )
        approval_req = self.approval_manager.get_request_for_plan(plan.plan_id)

        if plan.requires_approval:
            return ReasoningBridgeResult(
                session_id=session_id,
                intent="MULTI_STEP_WORKFLOW",
                requires_tool=True,
                tool_name=steps[0].tool_name if steps else None,
                permission_granted=False,
                approval_required=True,
                plan_created=True,
                executed=False,
                status="awaiting_approval",
                plan=plan,
                approval_request=approval_req,
                steps_summary=[
                    {"id": s.id, "tool_name": s.tool_name, "status": s.status}
                    for s in plan.steps
                ],
            )

        if auto_execute:
            executed_plan = fsm.execute_plan(
                executor=self.executor,
                granted_scopes=scopes,
                approval_manager=self.approval_manager,
            )
            plan_status_str = (
                executed_plan.status.value
                if isinstance(executed_plan.status, PlanStatus)
                else str(executed_plan.status)
            )
            return ReasoningBridgeResult(
                session_id=session_id,
                intent="MULTI_STEP_WORKFLOW",
                requires_tool=True,
                tool_name=steps[0].tool_name if steps else None,
                permission_granted=True,
                approval_required=False,
                plan_created=True,
                executed=True,
                status="completed" if plan_status_str == "COMPLETED" else "failed",
                plan=executed_plan,
                error=fsm.error_context.get("error_message") if plan_status_str == "FAILED" else None,
                steps_summary=[
                    {"id": s.id, "tool_name": s.tool_name, "status": s.status, "result": s.result}
                    for s in executed_plan.steps
                ],
            )

        return ReasoningBridgeResult(
            session_id=session_id,
            intent="MULTI_STEP_WORKFLOW",
            requires_tool=True,
            permission_granted=True,
            approval_required=False,
            plan_created=True,
            executed=False,
            status="planned",
            plan=plan,
        )

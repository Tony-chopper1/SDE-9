"""Week 3 WorkflowProposal schema and handoff adapter to W4 (agentic_workflow).

Provides the typed `WorkflowProposal` contract emitted by Context & Reasoning (W3)
and the `hand_off_to_workflow` adapter that submits proposals into Chiranthan's
W4 `AgentStateMachine` and `MockToolExecutor` without duplicating W4 schemas.
"""

from __future__ import annotations

import time
import uuid
from typing import Any, Collection, Dict, List, Optional

from pydantic import BaseModel, ConfigDict, Field, field_validator

from packages.agentic_workflow.mock_executor import MockToolExecutor
from packages.agentic_workflow.models import (
    AgentState,
    PermissionScope,
    SafetyLevel,
    WorkflowPlan,
    WorkflowStep,
)
from packages.agentic_workflow.registry import ToolRegistry
from packages.agentic_workflow.state_machine import AgentStateMachine
from packages.context_reasoning.models import SourceReference


class WorkflowProposal(BaseModel):
    """Structured workflow handoff proposal produced by W3 reasoning for W4 execution."""

    model_config = ConfigDict(extra="ignore")

    proposal_id: str = Field(
        default_factory=lambda: str(uuid.uuid4())[:8],
        description="Unique short identifier for the proposal.",
    )
    session_id: str = Field(
        default="default-session",
        description="Session identifier associated with the proposal.",
    )
    goal: str = Field(
        default="",
        description="Human-readable goal statement for W4 WorkflowPlan.",
    )
    actions: List[Dict[str, Any]] = Field(
        default_factory=list,
        description="Ordered list of workflow actions (name/tool_name + params/parameters).",
    )
    source_references: List[SourceReference] = Field(
        default_factory=list,
        description="Grounding source references backing this proposal.",
    )
    confidence: float = Field(
        default=0.95,
        ge=0.0,
        le=1.0,
        description="Confidence score for the proposal (0-1).",
    )
    requires_approval: bool = Field(
        default=False,
        description="Whether this proposal involves sensitive actions requiring approval.",
    )
    timestamp: float = Field(
        default_factory=time.time,
        description="Unix timestamp when the proposal was created.",
    )
    metadata: Dict[str, Any] = Field(
        default_factory=dict,
        description="Arbitrary additional metadata attached to the proposal.",
    )

    @field_validator("actions")
    @classmethod
    def validate_actions(cls, v: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
        if not isinstance(v, list):
            raise ValueError("actions must be a list of dictionaries.")
        for action in v:
            if not isinstance(action, dict) or ("name" not in action and "tool_name" not in action):
                raise ValueError("each action must be a dict with a 'name' or 'tool_name' key.")
        return v

    def to_workflow_steps(self, registry: Optional[ToolRegistry] = None) -> List[WorkflowStep]:
        """Convert proposed actions into W4 `WorkflowStep` objects."""
        tool_registry = registry or ToolRegistry()
        steps: List[WorkflowStep] = []

        for idx, action in enumerate(self.actions, start=1):
            tool_name = str(action.get("tool_name") or action["name"])
            params = dict(action.get("parameters") or action.get("params") or {})
            description = str(action.get("description") or f"Execute {tool_name}")

            explicit_safety = action.get("safety_level")
            if explicit_safety is not None:
                safety = (
                    explicit_safety
                    if isinstance(explicit_safety, SafetyLevel)
                    else SafetyLevel(str(explicit_safety))
                )
            elif tool_registry.is_registered(tool_name):
                safety = tool_registry.get_spec(tool_name).safety_level
            else:
                # Unknown tools default to Level C so W4's safety gate requires approval.
                safety = SafetyLevel.C

            steps.append(
                WorkflowStep(
                    step_number=idx,
                    description=description,
                    tool_name=tool_name,
                    parameters=params,
                    safety_level=safety,
                )
            )
        return steps


def hand_off_to_workflow(
    proposal: WorkflowProposal,
    state_machine: Optional[AgentStateMachine] = None,
    executor: Optional[MockToolExecutor] = None,
    granted_scopes: Optional[Collection[PermissionScope]] = None,
    auto_execute: bool = True,
) -> Dict[str, Any]:
    """Hand a W3 `WorkflowProposal` to W4 (`AgentStateMachine`) and optionally execute it."""
    sm = state_machine or AgentStateMachine()
    exec_instance = executor or MockToolExecutor()
    scopes = list(granted_scopes) if granted_scopes is not None else [PermissionScope.READ_ONLY]

    if sm.state == AgentState.IDLE:
        sm.transition_to(AgentState.LISTENING, metadata={"proposal_id": proposal.proposal_id})
    if sm.state == AgentState.LISTENING:
        sm.transition_to(AgentState.PLANNING, metadata={"proposal_id": proposal.proposal_id})

    steps = proposal.to_workflow_steps(registry=exec_instance.registry)
    plan: WorkflowPlan = sm.build_plan(
        session_id=proposal.session_id,
        goal=proposal.goal or f"Execute proposal {proposal.proposal_id}",
        steps=steps,
    )

    if auto_execute and sm.state == AgentState.EXECUTING:
        plan = sm.execute_plan(executor=exec_instance, granted_scopes=scopes)

    return {
        "proposal_id": proposal.proposal_id,
        "plan_id": plan.plan_id,
        "plan": plan,
        "status": plan.status.value if hasattr(plan.status, "value") else str(plan.status),
        "state": sm.state.value,
        "requires_approval": plan.requires_approval,
        "executed_actions": sum(1 for s in plan.steps if s.status == "completed"),
        "step_results": [
            {"tool_name": s.tool_name, "status": s.status, "result": s.result, "error": s.error}
            for s in plan.steps
        ],
        "source_references": proposal.source_references,
        "timestamp": time.time(),
    }


handoff_proposal_to_w4 = hand_off_to_workflow


class MockWorkflowEngine:
    """Compatibility wrapper forwarding `WorkflowProposal` handoffs to W4 `AgentStateMachine`."""

    def submit(self, proposal: WorkflowProposal) -> Dict[str, Any]:
        return hand_off_to_workflow(proposal)

    def validate(self, proposal: WorkflowProposal) -> bool:
        return isinstance(proposal, WorkflowProposal)

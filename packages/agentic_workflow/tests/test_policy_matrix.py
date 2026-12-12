"""
Week 4 (D25-27) Policy Matrix Enforcement Tests.

Verifies that ToolRegistry, MockToolExecutor, SafetyLevelPolicy, and
AgentStateMachine strictly conform to the canonical POLICY_MATRIX.
"""

from __future__ import annotations

import pytest

from packages.agentic_workflow import (
    POLICY_MATRIX,
    SAFETY_LEVEL_POLICY,
    AgentState,
    AgentStateMachine,
    MockToolExecutor,
    PermissionScope,
    SafetyLevel,
    ToolRegistry,
    ToolSpec,
    WorkflowStep,
    format_policy_matrix_markdown,
    requires_human_approval,
    verify_policy_matrix,
)


class TestPolicyMatrixEnforcement:
    """Enforce tool x risk level x permission scope x approval-required invariants."""

    def test_default_registry_and_executor_conform_to_policy_matrix(self):
        registry = ToolRegistry(load_defaults=True)
        executor = MockToolExecutor(registry=registry)
        violations = verify_policy_matrix(registry, executor)
        assert violations == [], f"Policy matrix violations detected: {violations}"

    def test_every_safety_level_has_explicit_policy(self):
        for level in SafetyLevel:
            assert level in SAFETY_LEVEL_POLICY
            policy = SAFETY_LEVEL_POLICY[level]
            assert "requires_approval" in policy
            assert "auto_execute" in policy
            assert policy["requires_approval"] != policy["auto_execute"]

    def test_safety_levels_c_and_d_always_require_approval(self):
        assert requires_human_approval(SafetyLevel.A) is False
        assert requires_human_approval(SafetyLevel.B) is False
        assert requires_human_approval(SafetyLevel.C) is True
        assert requires_human_approval(SafetyLevel.D) is True

    def test_unlisted_tool_in_registry_flagged_by_policy_verifier(self):
        registry = ToolRegistry(load_defaults=True)
        registry.register(
            ToolSpec(
                name="rogue.tool",
                permission_scope=PermissionScope.SYSTEM_EXEC,
                safety_level=SafetyLevel.D,
                is_idempotent=False,
            )
        )
        violations = verify_policy_matrix(registry)
        assert any("rogue.tool" in v for v in violations)

    def test_state_machine_enforces_policy_approval_gate_for_c_and_d(self):
        for level in (SafetyLevel.C, SafetyLevel.D):
            sm = AgentStateMachine()
            sm.transition_to(AgentState.LISTENING)
            sm.transition_to(AgentState.PLANNING)
            step = WorkflowStep(
                step_number=1,
                description=f"Test level {level.value}",
                tool_name="file.move",
                parameters={"source": "a", "destination": "b"},
                safety_level=level,
            )
            plan = sm.build_plan(f"sess-{level.value}", "Policy gate test", [step])
            assert plan.requires_approval is True
            assert sm.state == AgentState.AWAITING_APPROVAL

    def test_state_machine_auto_proceeds_for_a_and_b(self):
        for level in (SafetyLevel.A, SafetyLevel.B):
            sm = AgentStateMachine()
            sm.transition_to(AgentState.LISTENING)
            sm.transition_to(AgentState.PLANNING)
            step = WorkflowStep(
                step_number=1,
                description=f"Test level {level.value}",
                tool_name="calc.evaluate",
                parameters={"expression": "1+1"},
                safety_level=level,
            )
            plan = sm.build_plan(f"sess-{level.value}", "Auto-proceed test", [step])
            assert plan.requires_approval is False
            assert sm.state == AgentState.EXECUTING

    def test_markdown_policy_matrix_contains_all_tools(self):
        md = format_policy_matrix_markdown()
        for tool_name in POLICY_MATRIX:
            assert f"`{tool_name}`" in md

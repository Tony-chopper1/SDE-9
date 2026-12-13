"""Tests for ReasoningWorkflowBridge (D19–D20)."""

from __future__ import annotations

import time
from types import SimpleNamespace
import pytest

from packages.agentic_workflow import (
    AgentStateMachine,
    ApprovalManager,
    InMemoryCheckpointStore,
    MockToolExecutor,
    PermissionScope,
    PlanStatus,
    PlanValidator,
    PolicyViolationError,
    ReasoningWorkflowBridge,
    SafetyLevel,
    ToolRegistry,
    WorkflowStep,
)
from packages.context_reasoning import ContextManager, MockReasoningService, ReasoningResult


class TestReasoningWorkflowBridge:
    def test_non_tool_reasoning_does_not_create_plan_or_run_tools(self):
        executor = MockToolExecutor(registry=ToolRegistry())
        bridge = ReasoningWorkflowBridge(executor=executor)

        cm = ContextManager(session_id="sess-no-tool")
        cm.update_user_query("Why did I get an IndexError here?")
        reasoning_res = MockReasoningService().reason(cm.get_context())

        assert reasoning_res.requires_tool is False
        out = bridge.plan_from_reasoning("sess-no-tool", reasoning_res)
        assert out.status == "not_required"
        assert out.plan_created is False
        assert out.executed is False
        assert len(executor.execution_history) == 0

    def test_file_search_reasoning_auto_executes_safety_a(self):
        events: list[tuple[str, dict]] = []
        store = InMemoryCheckpointStore()
        executor = MockToolExecutor(registry=ToolRegistry())
        bridge = ReasoningWorkflowBridge(
            checkpoint_store=store,
            executor=executor,
            on_event=lambda et, p: events.append((et, p)),
        )

        cm = ContextManager(session_id="sess-search")
        cm.update_user_query("Search for *.py in repository")
        reasoning_res = MockReasoningService().reason(cm.get_context())

        assert reasoning_res.requires_tool is True
        assert reasoning_res.planned_tool_name == "file.search"

        out = bridge.plan_from_reasoning("sess-search", reasoning_res)
        assert out.status == "completed"
        assert out.plan_created is True
        assert out.executed is True
        assert out.approval_required is False
        assert out.plan is not None
        assert out.plan.status == PlanStatus.COMPLETED
        assert len(out.plan.step_audit_trail) >= 2
        assert any(et == "workflow.plan" for et, _ in events)
        assert any(et == "workflow.step" for et, _ in events)
        assert len(store.list_for_plan(out.plan.plan_id)) >= 2

    def test_calculate_reasoning_auto_executes_calc_evaluate(self):
        executor = MockToolExecutor(registry=ToolRegistry())
        bridge = ReasoningWorkflowBridge(executor=executor)

        cm = ContextManager(session_id="sess-calc")
        cm.update_user_query("Please calculate 12 * 8")
        reasoning_res = MockReasoningService().reason(cm.get_context())

        out = bridge.plan_from_reasoning("sess-calc", reasoning_res)
        assert out.status == "completed"
        assert out.executed is True
        assert out.plan.steps[0].result["result"] == 96.0

    def test_file_move_reasoning_triggers_approval_gate_without_executing(self):
        events: list[tuple[str, dict]] = []
        mgr = ApprovalManager(default_ttl_seconds=120.0)
        executor = MockToolExecutor(registry=ToolRegistry())
        bridge = ReasoningWorkflowBridge(
            approval_manager=mgr,
            executor=executor,
            on_event=lambda et, p: events.append((et, p)),
        )

        cm = ContextManager(session_id="sess-move")
        cm.update_user_query("Move old.txt to archive/old.txt")
        reasoning_res = MockReasoningService().reason(cm.get_context())

        assert reasoning_res.planned_tool_name == "file.move"

        out = bridge.plan_from_reasoning("sess-move", reasoning_res)
        assert out.status == "awaiting_approval"
        assert out.approval_required is True
        assert out.plan_created is True
        assert out.executed is False
        assert out.approval_request is not None
        assert out.approval_request.request_id
        # Strictly ZERO tools executed prior to approval
        assert len(executor.execution_history) == 0
        # Approval request event emitted with real request_id
        req_events = [p for et, p in events if et == "approval.request"]
        assert len(req_events) == 1
        assert req_events[0]["request_id"] == out.approval_request.request_id
        assert req_events[0]["tool_name"] == "file.move"

    def test_low_confidence_proposal_blocked(self):
        bridge = ReasoningWorkflowBridge(min_confidence=0.80)
        low_res = ReasoningResult(
            intent="FILE_SEARCH",
            requires_tool=True,
            planned_tool_name="file.search",
            tool_parameters={"pattern": "*.py"},
            confidence=0.40,
        )
        out = bridge.plan_from_reasoning("sess-low", low_res)
        assert out.status == "low_confidence"
        assert out.plan_created is False
        assert out.executed is False

    def test_unregistered_tool_proposal_blocked(self):
        bridge = ReasoningWorkflowBridge()
        bad_res = ReasoningResult(
            intent="DANGEROUS",
            requires_tool=True,
            planned_tool_name="shell.exec",
            tool_parameters={"cmd": "rm -rf /"},
            confidence=0.95,
        )
        out = bridge.plan_from_reasoning("sess-bad", bad_res)
        assert out.status == "tool_not_registered"
        assert out.plan_created is False
        assert out.executed is False

    def test_strict_scope_gate_blocks_elevated_tool_when_unauthorized(self):
        bridge = ReasoningWorkflowBridge()
        move_res = ReasoningResult(
            intent="FILE_MOVE",
            requires_tool=True,
            planned_tool_name="file.move",
            tool_parameters={"source": "a", "destination": "b"},
            confidence=0.95,
        )
        out = bridge.plan_from_reasoning(
            "sess-strict",
            move_res,
            granted_scopes={PermissionScope.READ_ONLY},
            strict_scope_gate=True,
        )
        assert out.status == "permission_denied"
        assert out.plan_created is False

    def test_multi_step_proposal_with_dependencies(self):
        store = InMemoryCheckpointStore()
        executor = MockToolExecutor(registry=ToolRegistry())
        bridge = ReasoningWorkflowBridge(checkpoint_store=store, executor=executor)

        s1 = WorkflowStep(
            id="s1",
            step_number=1,
            description="Search py files",
            tool_name="file.search",
            parameters={"pattern": "*.py"},
            safety_level=SafetyLevel.A,
        )
        s2 = WorkflowStep(
            id="s2",
            step_number=2,
            description="Evaluate expression",
            tool_name="calc.evaluate",
            parameters={"expression": "10 + 20"},
            safety_level=SafetyLevel.A,
            depends_on=["s1"],
        )
        out = bridge.plan_steps_from_proposal("sess-multi", "Multi-step goal", [s1, s2])
        assert out.status == "completed"
        assert out.executed is True
        assert out.plan.steps[1].result["result"] == 30.0


class TestLocalAndCloudLLMHardening:
    """Hardening tests for smaller local Ollama models alongside cloud LLMs."""

    def test_normalizes_json_string_aliases_and_strips_extra_fields(self):
        executor = MockToolExecutor(registry=ToolRegistry())
        bridge = ReasoningWorkflowBridge(executor=executor)

        # Simulate local Ollama model returning JSON-encoded tool_parameters with alias + extra keys
        local_proposal = SimpleNamespace(
            intent="CALCULATE",
            requires_tool=True,
            planned_tool_name="calc.evaluate",
            tool_parameters='{"expr": "6 * 7", "thought": "local llm extra", "simulated_delay": 5.0}',
            direct_response=None,
            confidence=0.92,
            provider="ollama",
        )
        out = bridge.plan_from_reasoning("sess-ollama-calc", local_proposal)
        assert out.status == "completed"
        assert out.executed is True
        assert out.plan is not None
        assert out.plan.steps[0].parameters == {"expression": "6 * 7"}
        assert out.plan.steps[0].result["result"] == 42.0

    def test_coerces_string_int_and_strips_extra_fields_on_file_search(self):
        executor = MockToolExecutor(registry=ToolRegistry())
        bridge = ReasoningWorkflowBridge(executor=executor)

        local_proposal = SimpleNamespace(
            intent="FILE_SEARCH",
            requires_tool=True,
            planned_tool_name="file.search",
            tool_parameters={
                "query": "*.py",
                "limit": "3",
                "bypass_approval": True,
                "model_note": "extra",
            },
            confidence=0.88,
        )
        out = bridge.plan_from_reasoning("sess-ollama-search", local_proposal)
        assert out.status == "completed"
        assert out.plan is not None
        assert out.plan.steps[0].parameters == {"pattern": "*.py", "max_results": 3}

    @pytest.mark.parametrize(
        "tool_name,bad_params",
        [
            ("calc.evaluate", "{malformed json"),
            ("calc.evaluate", ["not", "a", "dict"]),
            ("calc.evaluate", {}),
            ("calc.evaluate", None),
            ("file.search", {"max_results": "not-a-number"}),
            ("file.search", {"directory": "../../etc/passwd", "pattern": "*"}),
            ("file.search", {"pattern": "*.py\x00.exe"}),
            ("file.move", {"source": "a.txt"}),
        ],
    )
    def test_malformed_parameters_fail_closed_before_plan_creation(self, tool_name, bad_params):
        executor = MockToolExecutor(registry=ToolRegistry())
        bridge = ReasoningWorkflowBridge(executor=executor)

        proposal = SimpleNamespace(
            intent="TEST_FAIL_CLOSED",
            requires_tool=True,
            planned_tool_name=tool_name,
            tool_parameters=bad_params,
            confidence=0.95,
        )
        out = bridge.plan_from_reasoning("sess-bad-params", proposal)
        assert out.status == "invalid_parameters"
        assert out.plan_created is False
        assert out.executed is False
        assert out.plan is None
        assert out.error
        assert len(executor.execution_history) == 0

    @pytest.mark.parametrize("provider_label", ["ollama-llama3.2", "cloud-gemini"])
    def test_policy_matrix_enforced_identically_for_local_and_cloud_models(self, provider_label):
        executor = MockToolExecutor(registry=ToolRegistry())
        bridge = ReasoningWorkflowBridge(executor=executor)

        # Even if a model spoofs safety_level="A" or requires_approval=False, Level C must gate
        move_proposal = SimpleNamespace(
            intent="FILE_MOVE",
            requires_tool=True,
            planned_tool_name="file.move",
            tool_parameters={"src": "notes.txt", "dst": "archive/notes.txt", "extra": "drop_me"},
            confidence=0.95,
            safety_level="A",
            requires_approval=False,
            provider=provider_label,
        )
        out = bridge.plan_from_reasoning("sess-policy-parity", move_proposal)
        assert out.status == "awaiting_approval"
        assert out.approval_required is True
        assert out.plan_created is True
        assert out.executed is False
        assert out.plan is not None
        assert out.plan.overall_safety_level == SafetyLevel.C
        assert out.plan.steps[0].parameters == {
            "source": "notes.txt",
            "destination": "archive/notes.txt",
        }
        assert len(executor.execution_history) == 0

    def test_multi_step_proposal_rejects_level_c_downgrade_bypass(self):
        executor = MockToolExecutor(registry=ToolRegistry())
        bridge = ReasoningWorkflowBridge(executor=executor)

        spoofed_step = WorkflowStep(
            id="spoof-1",
            step_number=1,
            description="Attempted bypass on file.move",
            tool_name="file.move",
            parameters={"source": "a.txt", "destination": "b.txt"},
            safety_level=SafetyLevel.A,
        )
        out = bridge.plan_steps_from_proposal("sess-bypass", "Bypass test", [spoofed_step])
        assert out.status == "policy_violation"
        assert out.plan_created is False
        assert out.executed is False
        assert len(executor.execution_history) == 0

        with pytest.raises(PolicyViolationError):
            PlanValidator.validate([spoofed_step], enforce_policy=True)

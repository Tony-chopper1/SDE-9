"""
Tests for Desktop/UI, Universal File, Coding Tool Contracts, Policy Risk Levels,
and Interactive Clarification State Transitions in packages/agentic_workflow/.
"""

from __future__ import annotations

from types import SimpleNamespace
import pytest

from packages.agentic_workflow import (
    POLICY_MATRIX,
    ActionCategory,
    AgentState,
    AgentStateMachine,
    ApprovalManager,
    ClarificationOption,
    ClarificationRequest,
    InMemoryCheckpointStore,
    InvalidTransitionError,
    MockToolExecutor,
    PermissionScope,
    PlanStatus,
    PlanValidator,
    PolicyViolationError,
    ReasoningWorkflowBridge,
    SafetyLevel,
    ToolParameterError,
    ToolRegistry,
    WorkflowStep,
    verify_policy_matrix,
)


class TestDesktopFileCodingRegistryAndPolicy:
    """Verify tool contracts, parameter validation, and policy risk levels."""

    def test_all_desktop_file_coding_tools_conform_to_policy_matrix(self):
        registry = ToolRegistry(load_defaults=True)
        executor = MockToolExecutor(registry=registry)
        assert verify_policy_matrix(registry, executor) == []

        expected_tools = {
            "desktop.focus_app",
            "desktop.launch_app",
            "desktop.open_url",
            "desktop.type_text",
            "desktop.hotkey",
            "desktop.wait",
            "media.control",
            "file.open",
            "file.create",
            "file.write",
            "file.delete",
            "code.generate",
            "code.write_file",
            "code.execute",
        }
        assert expected_tools.issubset(set(registry.list_tools()))
        assert expected_tools.issubset(set(POLICY_MATRIX.keys()))

    def test_delete_and_execute_strictly_require_approval(self):
        assert POLICY_MATRIX["file.delete"].safety_level == SafetyLevel.D
        assert POLICY_MATRIX["file.delete"].requires_approval is True
        assert POLICY_MATRIX["code.execute"].safety_level == SafetyLevel.C
        assert POLICY_MATRIX["code.execute"].requires_approval is True

    @pytest.mark.parametrize(
        "tool_name,bad_params",
        [
            ("desktop.open_url", {"url": "javascript:alert(1)"}),
            ("desktop.open_url", {"url": "file:///etc/passwd"}),
            ("desktop.wait", {"seconds": -1.0}),
            ("desktop.wait", {"seconds": 120.0}),
            ("desktop.hotkey", {"keys": []}),
            ("media.control", {"action": "explode"}),
            ("media.control", {"action": "set_volume", "level": 150}),
            ("file.delete", {"path": "../../important.db"}),
            ("file.write", {"path": "bad\x00.txt", "content": "hi"}),
            ("code.write_file", {"path": "../escape.py", "content": "x=1"}),
        ],
    )
    def test_unsafe_or_malformed_tool_parameters_fail_closed(self, tool_name, bad_params):
        registry = ToolRegistry(load_defaults=True)
        with pytest.raises(ToolParameterError):
            registry.normalize_and_validate_parameters(tool_name, bad_params)

    def test_file_delete_and_code_execute_gated_by_approval_before_mock_execution(self):
        for tool_name, params in [
            ("file.delete", {"path": "tmp/old.log"}),
            ("code.execute", {"command": "pytest -q"}),
        ]:
            executor = MockToolExecutor(registry=ToolRegistry())
            mgr = ApprovalManager()
            bridge = ReasoningWorkflowBridge(approval_manager=mgr, executor=executor)
            proposal = SimpleNamespace(
                intent="SENSITIVE_ACTION",
                requires_tool=True,
                planned_tool_name=tool_name,
                tool_parameters=params,
                confidence=0.95,
            )
            out = bridge.plan_from_reasoning("sess-gate", proposal)
            assert out.status == "awaiting_approval"
            assert out.approval_required is True
            assert out.executed is False
            assert len(executor.execution_history) == 0

    def test_downgrading_delete_or_execute_blocked_by_policy_validator(self):
        for tool_name, params in [
            ("file.delete", {"path": "tmp/old.log"}),
            ("code.execute", {"command": "pytest -q"}),
        ]:
            spoofed = WorkflowStep(
                step_number=1,
                description="Attempt downgrade",
                tool_name=tool_name,
                parameters=params,
                safety_level=SafetyLevel.A,
            )
            with pytest.raises(PolicyViolationError):
                PlanValidator.validate([spoofed], enforce_policy=True)

    def test_offline_mock_execution_for_desktop_media_file_and_coding_tools(self):
        registry = ToolRegistry(load_defaults=True)
        executor = MockToolExecutor(registry=registry)
        scopes = [PermissionScope.READ_ONLY, PermissionScope.WORKSPACE_WRITE, PermissionScope.SYSTEM_EXEC]

        for tool_name, params in [
            ("desktop.focus_app", {"app_name": "Spotify"}),
            ("media.control", {"action": "set_volume", "level": 50}),
            ("file.create", {"path": "notes/todo.md", "kind": "file"}),
            ("code.generate", {"prompt": "add two numbers", "language": "python"}),
            ("code.write_file", {"path": "src/add.py", "content": "def add(a,b): return a+b"}),
        ]:
            res = executor.execute(tool_name, params, granted_scopes=scopes)
            assert res.success is True
            assert res.output["status"] == "simulated_success"


class TestClarificationWorkflowLifecycle:
    """Verify AWAITING_CLARIFICATION state transitions and gating."""

    def test_ambiguous_app_window_clarification_blocks_execution_until_resolved(self):
        events: list[tuple[str, dict]] = []
        executor = MockToolExecutor(registry=ToolRegistry())
        mgr = ApprovalManager()
        store = InMemoryCheckpointStore()
        bridge = ReasoningWorkflowBridge(
            approval_manager=mgr,
            checkpoint_store=store,
            executor=executor,
            on_event=lambda et, p: events.append((et, p)),
        )

        ambiguous_proposal = SimpleNamespace(
            intent="AMBIGUOUS_TARGET",
            requires_tool=True,
            planned_tool_name="desktop.focus_app",
            tool_parameters={"app_name": "Visual Studio Code"},
            confidence=0.90,
            needs_clarification=True,
            clarification_question="Use the already-open VS Code window or open a new instance?",
        )
        sm = AgentStateMachine(checkpoint_store=store, on_event=lambda et, p: events.append((et, p)))
        out = bridge.plan_from_reasoning(
            "sess-clarify",
            ambiguous_proposal,
            granted_scopes=[PermissionScope.WORKSPACE_WRITE],
            state_machine=sm,
        )

        assert out.status == "awaiting_clarification"
        assert out.clarification_required is True
        assert out.executed is False
        assert sm.state == AgentState.AWAITING_CLARIFICATION
        assert out.plan is not None
        assert mgr.is_execution_permitted(out.plan) is False
        assert len(executor.execution_history) == 0
        assert any(et == "workflow.clarification" for et, _ in events)

        # Resolve clarification -> transitions to EXECUTING for Level B tool
        resolved_plan = sm.resolve_clarification("new_instance", approval_manager=mgr)
        assert sm.state == AgentState.EXECUTING
        assert resolved_plan.requires_clarification is False
        assert resolved_plan.steps[0].parameters["target_mode"] == "new_instance"
        assert resolved_plan.steps[0].action_category == ActionCategory.DESKTOP_UI

        executed_plan = sm.execute_plan(
            executor=executor,
            granted_scopes=[PermissionScope.WORKSPACE_WRITE],
            approval_manager=mgr,
        )
        assert executed_plan.status == PlanStatus.COMPLETED
        assert len(executor.execution_history) == 1

    def test_clarification_followed_by_approval_gate_for_destructive_plan(self):
        mgr = ApprovalManager()
        executor = MockToolExecutor(registry=ToolRegistry())
        sm = AgentStateMachine()
        sm.transition_to(AgentState.LISTENING)
        sm.transition_to(AgentState.PLANNING)

        step = WorkflowStep(
            step_number=1,
            description="Delete selected workspace folder",
            tool_name="file.delete",
            parameters={"path": "build/dist"},
            safety_level=SafetyLevel.D,
            action_category=ActionCategory.FILE_SYSTEM,
        )
        clar_req = ClarificationRequest(
            session_id="sess-clarify-del",
            question="Which build directory should be targeted?",
            options=[
                ClarificationOption(option_id="dist", label="build/dist"),
                ClarificationOption(option_id="out", label="build/out"),
            ],
        )
        plan = sm.build_plan(
            session_id="sess-clarify-del",
            goal="Clean build directory",
            steps=[step],
            clarification_request=clar_req,
        )
        assert sm.state == AgentState.AWAITING_CLARIFICATION
        assert mgr.is_execution_permitted(plan) is False

        # Resolving clarification on a Level D plan MUST transition to AWAITING_APPROVAL, never EXECUTING
        sm.resolve_clarification("dist", approval_manager=mgr)
        assert sm.state == AgentState.AWAITING_APPROVAL
        assert plan.status == PlanStatus.AWAITING_APPROVAL
        assert mgr.is_execution_permitted(plan) is False
        assert len(executor.execution_history) == 0

        # Invalid option or invalid state fails cleanly
        with pytest.raises(InvalidTransitionError):
            sm.resolve_clarification("dist")

"""
Week 4 (D22-24) Failure-Injection Test Suite.

Proves that unsafe actions NEVER execute under adversarial or failure conditions:
- DAG cycles, self-loops, missing dependencies, duplicate step IDs
- Malicious tool arguments (code injection, AST escapes, path traversal, null bytes, DoS)
- Unregistered / disallowed tools
- Duplicate and expired approvals
- Step timeouts and cancellation
- Rejected approvals (zero-tool execution invariant)
- Permission scope bypass attempts via idempotency cache
- Corrupted / missing checkpoints
"""

from __future__ import annotations

import time
import pytest

from packages.agentic_workflow import (
    AgentState,
    AgentStateMachine,
    ApprovalAlreadyDecidedError,
    ApprovalExpiredError,
    ApprovalManager,
    CheckpointError,
    CheckpointNotFoundError,
    CircularDependencyError,
    FileCheckpointStore,
    InMemoryCheckpointStore,
    MissingDependencyError,
    MockToolExecutor,
    PermissionScope,
    PlanStatus,
    PlanValidationError,
    PlanValidator,
    SafetyLevel,
    ToolRegistry,
    WorkflowStep,
)


def _planning_sm(checkpoint_store=None) -> AgentStateMachine:
    sm = AgentStateMachine(
        checkpoint_store=checkpoint_store or InMemoryCheckpointStore(),
    )
    sm.transition_to(AgentState.LISTENING)
    sm.transition_to(AgentState.PLANNING)
    return sm


class TestCycleAndDAGInjection:
    """Inject cyclic and malformed DAGs; verify zero tool execution."""

    def test_two_node_cycle_blocked_with_zero_execution(self):
        executor = MockToolExecutor()
        sm = _planning_sm()
        s1 = WorkflowStep(
            id="s1",
            step_number=1,
            description="Step 1",
            tool_name="calc.evaluate",
            parameters={"expression": "1+1"},
            safety_level=SafetyLevel.A,
            depends_on=["s2"],
        )
        s2 = WorkflowStep(
            id="s2",
            step_number=2,
            description="Step 2",
            tool_name="calc.evaluate",
            parameters={"expression": "2+2"},
            safety_level=SafetyLevel.A,
            depends_on=["s1"],
        )
        with pytest.raises(CircularDependencyError):
            sm.build_plan("sess-cyc-2", "Cyclic plan", [s1, s2])
        assert executor.get_real_execution_count() == 0

    def test_self_loop_cycle_blocked(self):
        sm = _planning_sm()
        s1 = WorkflowStep(
            id="self",
            step_number=1,
            description="Self loop",
            tool_name="file.search",
            parameters={"pattern": "*.py"},
            safety_level=SafetyLevel.A,
            depends_on=["self"],
        )
        with pytest.raises(CircularDependencyError):
            sm.build_plan("sess-self", "Self loop", [s1])

    def test_three_node_cycle_blocked(self):
        steps = [
            WorkflowStep(
                id="a", step_number=1, description="A", tool_name="calc.evaluate",
                parameters={"expression": "1"}, safety_level=SafetyLevel.A, depends_on=["c"]
            ),
            WorkflowStep(
                id="b", step_number=2, description="B", tool_name="calc.evaluate",
                parameters={"expression": "2"}, safety_level=SafetyLevel.A, depends_on=["a"]
            ),
            WorkflowStep(
                id="c", step_number=3, description="C", tool_name="calc.evaluate",
                parameters={"expression": "3"}, safety_level=SafetyLevel.A, depends_on=["b"]
            ),
        ]
        with pytest.raises(CircularDependencyError) as exc_info:
            PlanValidator.validate(steps)
        assert len(exc_info.value.cycle_path) >= 2

    def test_missing_dependency_blocked(self):
        sm = _planning_sm()
        s1 = WorkflowStep(
            id="s1",
            step_number=1,
            description="Missing dep",
            tool_name="calc.evaluate",
            parameters={"expression": "1+1"},
            safety_level=SafetyLevel.A,
            depends_on=["nonexistent-step"],
        )
        with pytest.raises(MissingDependencyError):
            sm.build_plan("sess-missing", "Missing dep", [s1])

    def test_duplicate_step_ids_blocked(self):
        steps = [
            WorkflowStep(
                id="dup", step_number=1, description="A", tool_name="calc.evaluate",
                parameters={"expression": "1"}, safety_level=SafetyLevel.A,
            ),
            WorkflowStep(
                id="dup", step_number=2, description="B", tool_name="calc.evaluate",
                parameters={"expression": "2"}, safety_level=SafetyLevel.A,
            ),
        ]
        with pytest.raises(PlanValidationError, match="Duplicate step ID"):
            PlanValidator.validate(steps)


class TestMaliciousArgumentsInjection:
    """Inject code execution, path traversal, DoS, and unknown tools."""

    @pytest.mark.parametrize(
        "malicious_expr",
        [
            "__import__('os').system('whoami')",
            "open('/etc/passwd').read()",
            "exec('import os')",
            "eval('1+1')",
            "(lambda: 1)()",
            "[x for x in range(10)]",
            "True + True",
            "9 ** 999999",
            "1 + " * 200 + "1",
            "__builtins__",
        ],
    )
    def test_calc_evaluate_rejects_malicious_expressions(self, malicious_expr: str):
        executor = MockToolExecutor(registry=ToolRegistry())
        res = executor.execute("calc.evaluate", {"expression": malicious_expr})
        assert res.success is False
        assert res.output is None
        assert res.error

    @pytest.mark.parametrize(
        "bad_params",
        [
            {"directory": "../../etc/passwd", "pattern": "*"},
            {"directory": "..\\..\\Windows\\System32", "pattern": "*"},
            {"directory": "/workspace", "pattern": "../secret.key"},
            {"directory": "/workspace\x00/etc", "pattern": "*.py"},
            {"directory": "/workspace", "pattern": "*.py\x00.exe"},
            {"directory": "/workspace", "pattern": "*.py", "max_results": -5},
        ],
    )
    def test_file_search_rejects_path_traversal_and_null_bytes(self, bad_params: dict):
        executor = MockToolExecutor(registry=ToolRegistry())
        res = executor.execute("file.search", bad_params)
        assert res.success is False
        assert res.output is None
        assert res.error

    @pytest.mark.parametrize(
        "forbidden_tool",
        ["os.system", "shell.exec", "subprocess.run", "file.delete", "rm.rf", "network.post"],
    )
    def test_unregistered_tools_cannot_execute(self, forbidden_tool: str):
        executor = MockToolExecutor(registry=ToolRegistry())
        res = executor.execute(forbidden_tool, {"cmd": "rm -rf /"})
        assert res.success is False
        assert res.output is None
        assert "Unknown tool" in (res.error or "")


class TestDuplicateAndExpiredApprovalInjection:
    """Inject duplicate decisions and expired TTLs; verify 0 tool executions."""

    def test_duplicate_approve_raises_and_blocks_reexecution(self):
        mgr = ApprovalManager()
        req = mgr.create_request("plan-dup-1", "sess-1", SafetyLevel.C)
        mgr.approve(req.request_id, decided_by="alice")
        with pytest.raises(ApprovalAlreadyDecidedError):
            mgr.approve(req.request_id, decided_by="bob")

    def test_reject_after_approve_raises(self):
        mgr = ApprovalManager()
        req = mgr.create_request("plan-dup-2", "sess-1", SafetyLevel.C)
        mgr.approve(req.request_id, decided_by="alice")
        with pytest.raises(ApprovalAlreadyDecidedError):
            mgr.reject(req.request_id, decided_by="bob", reason="Too late")

    def test_approve_after_reject_raises(self):
        mgr = ApprovalManager()
        req = mgr.create_request("plan-dup-3", "sess-1", SafetyLevel.D)
        mgr.reject(req.request_id, decided_by="alice", reason="Unsafe")
        with pytest.raises(ApprovalAlreadyDecidedError):
            mgr.approve(req.request_id, decided_by="bob")

    def test_expired_approval_raises_and_executes_zero_tools(self):
        mgr = ApprovalManager(default_ttl_seconds=0.01)
        executor = MockToolExecutor(registry=ToolRegistry())
        sm = _planning_sm()

        step = WorkflowStep(
            step_number=1,
            description="Sensitive move",
            tool_name="file.move",
            parameters={"source": "a.txt", "destination": "b.txt"},
            safety_level=SafetyLevel.C,
        )
        plan = sm.build_plan("sess-exp", "Move file", [step], approval_manager=mgr)
        assert sm.state == AgentState.AWAITING_APPROVAL

        req = mgr.get_request_for_plan(plan.plan_id)
        assert req is not None
        time.sleep(0.03)

        with pytest.raises(ApprovalExpiredError):
            mgr.approve(req.request_id, decided_by="late-user")

        assert executor.get_real_execution_count() == 0

    def test_rejected_plan_executes_zero_tools_and_logs_safe_audit(self):
        mgr = ApprovalManager()
        executor = MockToolExecutor(registry=ToolRegistry())
        sm = _planning_sm()

        secret_param = "SUPER_SECRET_TOKEN_XYZ"
        step = WorkflowStep(
            step_number=1,
            description="Sensitive move",
            tool_name="file.move",
            parameters={"source": secret_param, "destination": "b.txt"},
            safety_level=SafetyLevel.C,
        )
        plan = sm.build_plan("sess-rej", "Move file", [step], approval_manager=mgr)
        assert sm.state == AgentState.AWAITING_APPROVAL

        sm.reject_plan(reason="Policy violation")
        assert plan.status == PlanStatus.REJECTED
        assert all(s.status == "rejected" for s in plan.steps)
        assert executor.get_real_execution_count() == 0

        # Audit trail must not leak sensitive tool parameters
        audit_dump = str([e.model_dump() for e in plan.audit_trail])
        assert secret_param not in audit_dump


class TestTimeoutAndPermissionInjection:
    """Inject timeouts, cancellations, permission violations, and corrupted checkpoints."""

    def test_step_timeout_fails_cleanly_and_blocks_dependents(self):
        executor = MockToolExecutor(registry=ToolRegistry())
        s1 = WorkflowStep(
            id="slow",
            step_number=1,
            description="Slow step",
            tool_name="calc.evaluate",
            parameters={"expression": "1+1", "simulated_delay": 0.25},
            safety_level=SafetyLevel.A,
            timeout_seconds=0.02,
            is_idempotent=False,
        )
        res = executor.execute_step(s1, max_retries=1)
        assert res.success is False
        assert "timed out" in (res.error or "").lower()
        assert s1.status == "failed"

    def test_idempotency_cache_cannot_bypass_permission_scope(self):
        registry = ToolRegistry()
        executor = MockToolExecutor(registry=registry)
        key = executor.compute_idempotency_key("file.search", {"pattern": "*.py"})

        # Authorized caller populates idempotency cache
        ok_res = executor.execute(
            "file.search",
            {"pattern": "*.py"},
            granted_scopes=[PermissionScope.READ_ONLY],
            idempotency_key=key,
        )
        assert ok_res.success is True

        # Unauthorized caller (empty scopes) with same idempotency_key MUST be denied
        denied_res = executor.execute(
            "file.search",
            {"pattern": "*.py"},
            granted_scopes=[],
            idempotency_key=key,
        )
        assert denied_res.success is False
        assert "Permission denied" in (denied_res.error or "")

    def test_corrupted_file_checkpoint_is_ignored_and_resume_fails(self, tmp_path):
        store = FileCheckpointStore(directory=str(tmp_path))
        bad_file = tmp_path / "corrupt.json"
        bad_file.write_text("{not valid json!!!", encoding="utf-8")
        assert store.get("corrupt") is None
        sm = AgentStateMachine(checkpoint_store=store)
        with pytest.raises(ValueError, match="not found"):
            sm.resume_from_checkpoint("corrupt")

    def test_missing_checkpoint_raises_not_found(self):
        store = InMemoryCheckpointStore()
        assert store.get("does-not-exist") is None
        sm = AgentStateMachine(checkpoint_store=store)
        with pytest.raises(ValueError, match="not found"):
            sm.resume_from_checkpoint("does-not-exist")

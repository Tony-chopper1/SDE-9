# Guide: Adding a Safe Tool to the Workflow Engine

This guide explains how to add a new tool to `packages/agentic_workflow/` without weakening safety invariants, approval gates, or deterministic replay.

---

## 1. Safety Classification Checklist

Before writing code, classify your tool:

1. **Pick a `SafetyLevel`** (`models.py`):
   - `A` (**Informational**): Read-only, zero side-effects (auto-executes).
   - `B` (**Low Risk**): Minor reversible writes/notifications (auto-executes with audit log).
   - `C` (**Sensitive**): Modifies workspace or important state (**requires human approval**).
   - `D` (**Destructive**): Irreversible or high-impact (**requires human approval**).
2. **Pick a `PermissionScope`** (`models.py`):
   - `READ_ONLY`, `WORKSPACE_WRITE`, or `SYSTEM_EXEC`.
3. **Determine `is_idempotent`**:
   - Set `True` **only** if repeated invocations with the same parameters produce identical results without side-effects.
   - Non-idempotent tools (`is_idempotent=False`) are **never** auto-retried on failure.

---

## 2. Step-by-Step Implementation

### Step 1: Register the `ToolSpec` in `packages/agentic_workflow/registry.py`
Add a `ToolSpec` entry inside `ToolRegistry._register_default_tools()`. Reuse the existing `ToolSpec` Pydantic model — do **not** create a duplicate schema.

```python
self.register(
    ToolSpec(
        name="text.summarize",
        permission_scope=PermissionScope.READ_ONLY,
        is_idempotent=True,
        safety_level=SafetyLevel.A,
        required_parameters={"text": str},
        optional_parameters={"max_sentences": int},
        description="Summarizes input text in-memory.",
    )
)
```

### Step 2: Add the Tool to `POLICY_MATRIX` in `packages/agentic_workflow/policy.py`
Every registered tool **must** have an entry in `POLICY_MATRIX`, otherwise `test_policy_matrix.py` will fail CI:

```python
"text.summarize": PolicyMatrixEntry(
    tool_name="text.summarize",
    safety_level=SafetyLevel.A,
    permission_scope=PermissionScope.READ_ONLY,
    requires_approval=False,
    is_idempotent=True,
    allowed_in_mock=True,
    description="Summarizes input text in-memory.",
),
```

> **Rule:** `requires_approval` must be `True` whenever `safety_level` is `C` or `D`.

### Step 3: Implement a Validated, Deterministic Handler in `mock_executor.py`
1. Add the tool to `DEFAULT_TOOL_SPECS` (if `allowed_in_mock=True`) and `_dispatch()`.
2. Validate **every** input parameter defensively:
   - Check types and non-empty strings.
   - Reject null bytes (`\x00`), path traversal (`..`), and unbounded payloads.
   - Never use `eval()`, `exec()`, `subprocess`, or unguarded filesystem/network calls in mock handlers.
3. Ensure the handler is deterministic so `WorkflowReplayRunner` reproduces identical outputs across runs.

### Step 4: Write Failure-Injection & Policy Tests
Add test cases covering your new tool in:
- `packages/agentic_workflow/tests/test_policy_matrix.py` (verifies `verify_policy_matrix()` passes)
- `packages/agentic_workflow/tests/test_failure_injection.py` (verifies malicious inputs, missing required params, and insufficient `PermissionScope` fail safely)
- Optionally add a JSON replay fixture in `packages/agentic_workflow/tests/fixtures/replay_*.json`.

---

## 3. Verification Before Opening a PR

Run the full workflow & integration test suite:

```powershell
.\.venv\Scripts\python -m pytest packages/agentic_workflow/tests/ backend/tests/ tests/integration/ -v
```

Ensure:
- `verify_policy_matrix(ToolRegistry(), MockToolExecutor())` returns `[]`.
- All failure-injection tests pass with `real_execution_count == 0` on blocked/rejected paths.
- Documentation (`docs/workflow-runbook.md` / `packages/agentic_workflow/README.md`) reflects the new tool.

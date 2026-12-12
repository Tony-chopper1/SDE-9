# Agentic Workflow Engine — Operations & Recovery Runbook

> **Module:** `packages/agentic_workflow/` & `backend/services/workflow_service.py`  
> **Default Mode:** Mock mode (`MOCK_MODE=true`), zero external API keys required

---

## 1. Architecture & Lifecycle Overview

The workflow engine orchestrates voice/text reasoning proposals through a policy-gated finite-state machine (`AgentStateMachine`):

```
IDLE -> LISTENING -> PLANNING --(Safety A/B)--> EXECUTING -> VERIFYING -> RESPONDING -> IDLE
                         |                                        |
                    (Safety C/D)                               (error)
                         v                                        v
                 AWAITING_APPROVAL --(reject/expire)--> IDLE / ERROR
                         |
                     (approve)
                         v
                     EXECUTING
```

Key components:
- **`AgentStateMachine`** (`state_machine.py`): Enforces legal state transitions, DAG validation, approval gating, step audit events (`StepAuditEvent`), and checkpoints.
- **`ToolRegistry`** (`registry.py`): Allow-list of authorized tools, parameter schemas, and `PermissionScope` checks.
- **`MockToolExecutor`** (`mock_executor.py`): Deterministic, in-memory execution with per-step timeouts, bounded retries, and idempotency-key deduplication.
- **`ApprovalManager`** (`approval.py`): Human-in-the-loop approval lifecycle with TTL expiration and duplicate-decision guards.
- **`WorkflowRecoveryManager`** (`checkpoint.py`): `InMemoryCheckpointStore` and `FileCheckpointStore` for crash recovery and failed-step retry.
- **`WorkflowReplayRunner`** (`replay.py`): Replays recorded JSON fixtures deterministically.

---

## 2. Canonical Policy Matrix (Enforced by CI)

Every registered tool must appear in `packages/agentic_workflow/policy.py` (`POLICY_MATRIX`) and pass `test_policy_matrix.py`:

| Tool Name | Risk Level | Permission Scope | Approval Required | Idempotent | Mock Executor |
|---|:---:|---|:---:|:---:|:---:|
| `file.search` | `A` | `READ_ONLY` | No | Yes | Yes |
| `calc.evaluate` | `A` | `READ_ONLY` | No | Yes | Yes |
| `file.move` | `C` | `WORKSPACE_WRITE` | **Yes** | No | Gated (Registry Only) |

### Safety Level Rules
- **Level A (Informational):** Read-only, zero side-effects. Auto-executes.
- **Level B (Low Risk):** Minor writes/notifications. Auto-executes with audit log.
- **Level C (Sensitive):** Workspace/state modification. **Must** enter `AWAITING_APPROVAL`; zero tools execute before human approval.
- **Level D (Destructive):** High-impact/irreversible. **Must** enter `AWAITING_APPROVAL`; zero tools execute before human approval.

---

## 3. Approval Gate Operations & Error Codes

Backend endpoints are exposed via `backend/api/approvals.py`:
- `GET /api/v1/sessions/{session_id}/approvals` — List approval requests for a session.
- `GET /api/v1/approvals/{request_id}` — Inspect a single approval request.
- `POST /api/v1/approvals/{request_id}/decision` — Submit `{"decision": "approved" | "rejected", "decided_by": "...", "reason": "..."}`.

### Expected HTTP Status Codes
- **`200 OK`**: Decision recorded and persisted; SSE event `approval.decision` broadcast.
- **`409 Conflict`** (`ApprovalAlreadyDecidedError`): A duplicate decision was submitted for an already `APPROVED` or `REJECTED` request. Do **not** retry; read current state via `GET /api/v1/approvals/{request_id}`.
- **`410 Gone`** (`ApprovalExpiredError`): The approval TTL elapsed before a decision arrived. Plan transitions to `EXPIRED` and zero tools execute. Start a new pipeline run if still needed.

---

## 4. Checkpoint, Resume & Failed-Step Recovery

### Creating & Inspecting Checkpoints
`AgentStateMachine` automatically saves checkpoints at key phases (`plan_created`, `approved`, `step_completed`, `step_failed`, `completed`) when configured with a `CheckpointStore`.

### Resuming After Crash or Restart
1. Retrieve the latest checkpoint ID via `store.get_latest(plan_id)` or `GET /api/v1/workflows/{plan_id}`.
2. Call `POST /api/v1/workflows/{plan_id}/resume` (or `sm.resume_from_checkpoint(checkpoint_id, executor=executor)`).
3. Already-completed steps are skipped; execution resumes from the next pending or failed step.

### Retrying a Single Failed Step
- Call `POST /api/v1/workflows/{plan_id}/steps/{step_id}/retry` (or `sm.retry_failed_step(step_id, executor=executor)`).
- Idempotent steps reuse `step.idempotency_key` so successful dispatches are never duplicated.
- Permission scopes are **always** re-checked before returning any cached idempotency result.

---

## 5. Deterministic Replay & Release Verification

Run the deterministic replay suite and full workflow test suite:

```powershell
.\.venv\Scripts\python -m pytest packages/agentic_workflow/tests/ backend/tests/ tests/integration/ -v
```

Run the end-to-end release demo (normal path + failure injection):

```powershell
.\.venv\Scripts\python scripts/demo_workflow.py
```

---

## 6. Troubleshooting

| Symptom | Likely Cause | Resolution |
|---|---|---|
| `CircularDependencyError` on `build_plan` | Step `depends_on` forms a cycle | Inspect `cycle_path` in error; remove cyclic dependency. |
| `HTTP 409 Conflict` on `/decision` | Duplicate approve/reject click or concurrent operator | Fetch latest state; do not resubmit. |
| `HTTP 410 Gone` on `/decision` | Approval TTL expired | Re-run the request from `/api/v1/pipeline/process`. |
| `Permission denied` despite cached key | Caller lacks required `PermissionScope` | Grant the required scope or use an authorized session. |
| `CheckpointNotFoundError` / `None` on load | Corrupted JSON or wrong `directory` path | Verify `FileCheckpointStore(directory=...)` and JSON integrity. |

---

## 7. Known Limitations

1. **In-Memory Default Persistence:** The backend `WorkflowService` singleton uses `InMemoryCheckpointStore` by default; server restarts clear active plans unless `FileCheckpointStore` is configured.
2. **Mock Tool Scope:** `MockToolExecutor` only executes harmless in-memory tools (`file.search`, `calc.evaluate`); consequential tools like `file.move` are registry-gated for approval-flow testing and are not executed against the real filesystem.
3. **Frontend Test Environment:** On machines behind corporate/custom TLS proxies, `npm ci` may require `--use-system-ca` or local registry configuration to install Vitest dependencies.

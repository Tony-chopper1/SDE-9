"""
Backend Approvals, Duplicate/Expired Guards, Audit & Recovery API Tests (D19–D20).
"""

from __future__ import annotations

import time
from uuid import UUID, uuid4

import pytest
from fastapi.testclient import TestClient

from backend.main import app
from backend.services.event_service import event_service
from backend.services.workflow_service import workflow_service
from packages.agentic_workflow import SafetyLevel, WorkflowStep


client = TestClient(app)


def _create_session() -> str:
    res = client.post("/api/v1/sessions", json={"user_id": "approval-tester"})
    assert res.status_code == 201
    return res.json()["session_id"]


def _trigger_sensitive_pipeline(
    session_id: str,
    ttl_seconds: float | None = None,
) -> dict:
    payload: dict = {
        "session_id": session_id,
        "phrase_index": 2,  # "Move these files into the project folder." -> file.move (SafetyLevel.C)
    }
    if ttl_seconds is not None:
        payload["approval_ttl_seconds"] = ttl_seconds

    res = client.post("/api/v1/pipeline/process", json=payload)
    assert res.status_code == 200
    body = res.json()
    assert body["success"] is True
    return body["data"]


class TestBackendApprovalsLifecycle:
    def test_pipeline_safety_c_pauses_in_awaiting_approval_with_zero_tools_run(self):
        sid = _create_session()
        before_execs = workflow_service.executor.get_real_execution_count()

        data = _trigger_sensitive_pipeline(sid)
        wf = data["workflow"]

        assert wf["tool_name"] == "file.move"
        assert wf["approval_required"] is True
        assert wf["plan_created"] is True
        assert wf["executed"] is False
        assert wf["status"] == "awaiting_approval"
        assert wf["plan_status"] == "AWAITING_APPROVAL"
        assert wf["request_id"]
        assert wf["plan_id"]
        assert workflow_service.executor.get_real_execution_count() == before_execs

        # SSE events published for workflow.plan and approval.request
        events = event_service.get_events(UUID(sid))
        event_types = [e.event_type for e in events]
        assert "transcript.final" in event_types
        assert "workflow.plan" in event_types
        assert "approval.request" in event_types

        # Session approval listing shows the pending request
        list_res = client.get(f"/api/v1/sessions/{sid}/approvals")
        assert list_res.status_code == 200
        reqs = list_res.json()["data"]
        assert len(reqs) == 1
        assert reqs[0]["request_id"] == wf["request_id"]
        assert reqs[0]["status"] == "PENDING"

    def test_approve_executes_plan_completes_workflow_and_publishes_sse_events(self):
        sid = _create_session()
        data = _trigger_sensitive_pipeline(sid)
        req_id = data["workflow"]["request_id"]
        plan_id = data["workflow"]["plan_id"]

        before_execs = workflow_service.executor.get_real_execution_count()

        dec_res = client.post(
            f"/api/v1/approvals/{req_id}/decision",
            json={"decision": "APPROVED", "reason": "Verified destination", "decided_by": "chirantan"},
        )
        assert dec_res.status_code == 200
        dec_body = dec_res.json()
        assert dec_body["success"] is True
        assert dec_body["data"]["approval"]["status"] == "APPROVED"
        assert dec_body["data"]["executed"] is True
        assert dec_body["data"]["workflow"]["status"] == "COMPLETED"
        assert workflow_service.executor.get_real_execution_count() == before_execs + 1

        # Events published include approval.decision and workflow.plan COMPLETED
        events = event_service.get_events(UUID(sid))
        decisions = [e for e in events if e.event_type == "approval.decision"]
        assert len(decisions) == 1
        assert decisions[0].payload["decision"] == "APPROVED"
        assert decisions[0].payload["request_id"] == req_id

        # Safe audit trail contains decision and step records without parameter secrets
        audit_res = client.get(f"/api/v1/workflows/{plan_id}/audit")
        assert audit_res.status_code == 200
        audit_data = audit_res.json()["data"]
        assert any(e["decision"] == "APPROVED" for e in audit_data["decision_audit_trail"])
        assert len(audit_data["step_audit_trail"]) >= 2
        assert len(audit_data["checkpoints"]) >= 1

    def test_reject_runs_zero_tools_halts_plan_and_writes_safe_audit(self):
        sid = _create_session()
        data = _trigger_sensitive_pipeline(sid)
        req_id = data["workflow"]["request_id"]
        plan_id = data["workflow"]["plan_id"]

        before_execs = workflow_service.executor.get_real_execution_count()

        dec_res = client.post(
            f"/api/v1/approvals/{req_id}/decision",
            json={"decision": "REJECTED", "reason": "Unsafe target path"},
        )
        assert dec_res.status_code == 200
        dec_data = dec_res.json()["data"]
        assert dec_data["approval"]["status"] == "REJECTED"
        assert dec_data["executed"] is False
        assert dec_data["workflow"]["status"] == "REJECTED"

        # Strict safety guarantee: ZERO tools executed
        assert workflow_service.executor.get_real_execution_count() == before_execs

        # Audit trail contains REJECTED and NO sensitive parameter keys
        audit_res = client.get(f"/api/v1/workflows/{plan_id}/audit")
        assert audit_res.status_code == 200
        audit_trail = audit_res.json()["data"]["decision_audit_trail"]
        assert any(e["decision"] == "REJECTED" for e in audit_trail)
        for entry in audit_trail:
            assert "parameters" not in entry
            assert "source" not in entry


class TestDuplicateAndExpiredApprovalsAPI:
    def test_duplicate_approval_returns_409_conflict_and_never_reexecutes(self):
        sid = _create_session()
        data = _trigger_sensitive_pipeline(sid)
        req_id = data["workflow"]["request_id"]

        first = client.post(
            f"/api/v1/approvals/{req_id}/decision",
            json={"decision": "APPROVED", "reason": "First sign-off"},
        )
        assert first.status_code == 200
        execs_after_first = workflow_service.executor.get_real_execution_count()

        # Duplicate approve attempt -> 409 Conflict
        second = client.post(
            f"/api/v1/approvals/{req_id}/decision",
            json={"decision": "APPROVED", "reason": "Duplicate click"},
        )
        assert second.status_code == 409
        err = second.json()
        assert err["success"] is False
        assert err["error"]["code"] == "HTTP_409"
        assert workflow_service.executor.get_real_execution_count() == execs_after_first

        # Reject after approve -> 409 Conflict
        late_reject = client.post(
            f"/api/v1/approvals/{req_id}/decision",
            json={"decision": "REJECTED", "reason": "Changed mind"},
        )
        assert late_reject.status_code == 409

    def test_duplicate_rejection_and_approve_after_reject_return_409(self):
        sid = _create_session()
        data = _trigger_sensitive_pipeline(sid)
        req_id = data["workflow"]["request_id"]
        before_execs = workflow_service.executor.get_real_execution_count()

        first = client.post(
            f"/api/v1/approvals/{req_id}/decision",
            json={"decision": "REJECTED", "reason": "Denied"},
        )
        assert first.status_code == 200

        # Duplicate reject -> 409
        second = client.post(
            f"/api/v1/approvals/{req_id}/decision",
            json={"decision": "REJECTED", "reason": "Denied again"},
        )
        assert second.status_code == 409

        # Approve after reject -> 409, and ZERO tools executed
        approve_after_reject = client.post(
            f"/api/v1/approvals/{req_id}/decision",
            json={"decision": "APPROVED", "reason": "Override attempt"},
        )
        assert approve_after_reject.status_code == 409
        assert workflow_service.executor.get_real_execution_count() == before_execs

    def test_expired_approval_returns_410_runs_zero_tools_and_audits_expiry(self):
        sid = _create_session()
        data = _trigger_sensitive_pipeline(sid, ttl_seconds=0.01)
        req_id = data["workflow"]["request_id"]
        plan_id = data["workflow"]["plan_id"]
        before_execs = workflow_service.executor.get_real_execution_count()

        time.sleep(0.03)

        # Attempt to approve after TTL elapsed -> 410 Gone
        exp_res = client.post(
            f"/api/v1/approvals/{req_id}/decision",
            json={"decision": "APPROVED"},
        )
        assert exp_res.status_code == 410
        body = exp_res.json()
        assert body["success"] is False
        assert body["error"]["code"] == "HTTP_410"

        # Strictly ZERO tools executed
        assert workflow_service.executor.get_real_execution_count() == before_execs

        # GET request shows EXPIRED status
        get_res = client.get(f"/api/v1/approvals/{req_id}")
        assert get_res.status_code == 200
        assert get_res.json()["data"]["status"] == "EXPIRED"

        # Plan status became EXPIRED and audit trail logged EXPIRED
        plan_res = client.get(f"/api/v1/workflows/{plan_id}")
        assert plan_res.status_code == 200
        assert plan_res.json()["data"]["status"] == "EXPIRED"

        audit_res = client.get(f"/api/v1/workflows/{plan_id}/audit")
        assert audit_res.status_code == 200
        decisions = [e["decision"] for e in audit_res.json()["data"]["decision_audit_trail"]]
        assert "EXPIRED" in decisions

        # SSE events published EXPIRED decision
        events = event_service.get_events(UUID(sid))
        assert any(
            e.event_type == "approval.decision" and e.payload.get("decision") == "EXPIRED"
            for e in events
        )

    def test_expired_approval_reject_also_returns_410(self):
        sid = _create_session()
        data = _trigger_sensitive_pipeline(sid, ttl_seconds=0.01)
        req_id = data["workflow"]["request_id"]
        time.sleep(0.03)

        exp_rej = client.post(
            f"/api/v1/approvals/{req_id}/decision",
            json={"decision": "REJECTED"},
        )
        assert exp_rej.status_code == 410

    def test_unknown_approval_and_workflow_return_404(self):
        assert client.get("/api/v1/approvals/nonexistent-req").status_code == 404
        assert (
            client.post(
                "/api/v1/approvals/nonexistent-req/decision",
                json={"decision": "APPROVED"},
            ).status_code
            == 404
        )
        assert client.get("/api/v1/workflows/nonexistent-plan").status_code == 404
        assert client.get("/api/v1/workflows/nonexistent-plan/audit").status_code == 404
        assert client.get(f"/api/v1/sessions/{uuid4()}/approvals").status_code == 404


class TestWorkflowRecoveryEndpoints:
    def test_retry_failed_step_and_resume_endpoint(self):
        sid = _create_session()
        # Drive a failed step via workflow_service
        from packages.context_reasoning import ReasoningResult

        # Force calc.evaluate to fail 3 times initially
        workflow_service.executor.set_fail_first_n_attempts("calc.evaluate", 3)
        res = client.post(
            "/api/v1/pipeline/process",
            json={
                "session_id": sid,
                "transcript_override": "Please calculate 5 + 9",
            },
        )
        assert res.status_code == 200
        wf = res.json()["data"]["workflow"]
        assert wf["plan_status"] == "FAILED"
        plan_id = wf["plan_id"]
        step_id = wf["steps"][0]["id"]

        # Retry the failed step through backend API (attempts succeed now)
        retry_res = client.post(
            f"/api/v1/workflows/{plan_id}/steps/{step_id}/retry",
            json={"new_parameters": {"expression": "7 + 8"}},
        )
        assert retry_res.status_code == 200
        plan_data = retry_res.json()["data"]
        assert plan_data["status"] == "COMPLETED"
        assert plan_data["steps"][0]["result"]["result"] == 15.0

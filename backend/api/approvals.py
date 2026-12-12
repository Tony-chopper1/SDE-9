"""
Backend Approvals and Workflow Lifecycle API.

Exposes human-in-the-loop approval state, decision submission (with duplicate
and expiry enforcement), safe audit trail inspection, and checkpoint recovery.
"""

from __future__ import annotations

from uuid import UUID

from fastapi import APIRouter, HTTPException

from backend.api.sessions import session_service
from backend.schemas.api_schemas import StandardResponse
from backend.schemas.approvals import (
    ApprovalDecisionRequest,
    WorkflowRetryStepRequest,
)
from backend.schemas.events import EventCreate
from backend.services.event_service import event_service
from backend.services.workflow_service import WorkflowNotFoundError, workflow_service
from packages.agentic_workflow import (
    ApprovalAlreadyDecidedError,
    ApprovalExpiredError,
    ApprovalNotFoundError,
)


router = APIRouter(
    prefix="/api/v1",
    tags=["Approvals & Workflows"],
)


async def _publish_workflow_events(
    session_id_str: str,
    events: list[tuple[str, str, dict]],
) -> int:
    """Publish workflow/approval events onto the session SSE stream."""
    try:
        session_uuid = UUID(session_id_str)
    except (ValueError, TypeError):
        return 0

    count = 0
    for event_type, producer, payload in events:
        await event_service.publish_event(
            session_uuid,
            EventCreate(
                event_type=event_type,
                schema_version="1.0",
                producer=producer,
                payload=payload,
            ),
        )
        count += 1
    return count


@router.get(
    "/sessions/{session_id}/approvals",
    response_model=StandardResponse,
    summary="List session approval requests",
    description="Returns all approval requests for a session and evaluates TTL expirations.",
)
async def list_session_approvals(session_id: UUID):
    if session_service.get_session(session_id) is None:
        raise HTTPException(status_code=404, detail="Session not found")

    requests, events = workflow_service.list_session_approvals(session_id)
    if events:
        await _publish_workflow_events(str(session_id), events)

    return StandardResponse(
        success=True,
        data=[req.model_dump(mode="json") for req in requests],
    )


@router.get(
    "/approvals/{request_id}",
    response_model=StandardResponse,
    summary="Get approval request details",
    description="Retrieves a single approval request by ID, evaluating TTL expiration.",
)
async def get_approval_request(request_id: str):
    try:
        req, events = workflow_service.get_approval_request(request_id)
    except ApprovalNotFoundError as exc:
        raise HTTPException(status_code=404, detail="Approval request not found") from exc

    if events:
        await _publish_workflow_events(req.session_id, events)

    return StandardResponse(
        success=True,
        data=req.model_dump(mode="json"),
    )


@router.post(
    "/approvals/{request_id}/decision",
    response_model=StandardResponse,
    summary="Submit human approval or rejection decision",
    description=(
        "Approves or rejects a pending approval request. Returns 409 Conflict on duplicate "
        "decisions and 410 Gone if the request TTL has expired."
    ),
)
async def submit_approval_decision(
    request_id: str,
    payload: ApprovalDecisionRequest,
):
    try:
        result, events = workflow_service.decide_approval(
            request_id=request_id,
            decision=payload.decision,
            decided_by=payload.decided_by,
            reason=payload.reason,
            execute_on_approve=payload.execute_on_approve,
        )
    except ApprovalNotFoundError as exc:
        raise HTTPException(status_code=404, detail="Approval request not found") from exc
    except ApprovalAlreadyDecidedError as exc:
        raise HTTPException(
            status_code=409,
            detail="Approval request has already been decided",
        ) from exc
    except ApprovalExpiredError as exc:
        pending_events = getattr(exc, "pending_events", [])
        session_id_str = getattr(exc, "session_id", "")
        if pending_events and session_id_str:
            await _publish_workflow_events(session_id_str, pending_events)
        raise HTTPException(
            status_code=410,
            detail="Approval request has expired",
        ) from exc

    session_id_str = result["approval"]["session_id"]
    published_count = await _publish_workflow_events(session_id_str, events)
    result["events_published"] = published_count

    return StandardResponse(
        success=True,
        data=result,
    )


@router.get(
    "/workflows/{plan_id}",
    response_model=StandardResponse,
    summary="Get workflow plan state",
)
def get_workflow_plan(plan_id: str):
    try:
        plan = workflow_service.get_plan(plan_id)
    except WorkflowNotFoundError as exc:
        raise HTTPException(status_code=404, detail="Workflow plan not found") from exc

    return StandardResponse(
        success=True,
        data=plan.model_dump(mode="json"),
    )


@router.get(
    "/workflows/{plan_id}/audit",
    response_model=StandardResponse,
    summary="Get safe decision & step-level audit trail for a workflow",
)
def get_workflow_audit_trail(plan_id: str):
    try:
        summary = workflow_service.get_audit_summary(plan_id)
    except WorkflowNotFoundError as exc:
        raise HTTPException(status_code=404, detail="Workflow plan not found") from exc

    return StandardResponse(
        success=True,
        data=summary,
    )


@router.post(
    "/workflows/{plan_id}/resume",
    response_model=StandardResponse,
    summary="Resume workflow execution from latest checkpoint",
)
async def resume_workflow_plan(plan_id: str):
    try:
        resumed, events = workflow_service.resume_plan(plan_id)
    except WorkflowNotFoundError as exc:
        raise HTTPException(status_code=404, detail="Workflow plan not found") from exc
    except (ValueError, RuntimeError) as exc:
        raise HTTPException(status_code=409, detail="Workflow cannot be resumed") from exc

    await _publish_workflow_events(resumed.session_id, events)
    return StandardResponse(
        success=True,
        data=resumed.model_dump(mode="json"),
    )


@router.post(
    "/workflows/{plan_id}/steps/{step_id}/retry",
    response_model=StandardResponse,
    summary="Retry a failed workflow step",
)
async def retry_workflow_step(
    plan_id: str,
    step_id: str,
    payload: WorkflowRetryStepRequest | None = None,
):
    try:
        retried, events = workflow_service.retry_step(
            plan_id=plan_id,
            step_id=step_id,
            new_parameters=payload.new_parameters if payload else None,
        )
    except WorkflowNotFoundError as exc:
        raise HTTPException(status_code=404, detail="Workflow plan not found") from exc
    except ValueError as exc:
        raise HTTPException(status_code=404, detail="Workflow step not found") from exc

    await _publish_workflow_events(retried.session_id, events)
    return StandardResponse(
        success=True,
        data=retried.model_dump(mode="json"),
    )

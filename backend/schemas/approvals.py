"""Pydantic schemas for Backend Human-in-the-Loop Approvals and Workflow Control."""

from __future__ import annotations

from typing import Any, Dict, Literal, Optional
from uuid import UUID

from pydantic import BaseModel, Field


class ApprovalDecisionRequest(BaseModel):
    """Operator decision submitted for a pending human-in-the-loop approval request."""

    decision: Literal["APPROVED", "REJECTED"]
    reason: Optional[str] = Field(default=None, max_length=500)
    decided_by: str = Field(default="operator", min_length=1, max_length=100)
    execute_on_approve: bool = Field(default=True)


class ApprovalRequestResponse(BaseModel):
    """Serialized approval request state returned by backend API endpoints."""

    request_id: str
    plan_id: str
    session_id: UUID
    safety_level: str
    status: str
    created_at: float
    expires_at: Optional[float] = None
    decided_at: Optional[float] = None
    decided_by: Optional[str] = None
    reason: Optional[str] = None
    step_id: Optional[str] = None


class WorkflowRetryStepRequest(BaseModel):
    """Request body for retrying a failed workflow step."""

    new_parameters: Optional[Dict[str, Any]] = None

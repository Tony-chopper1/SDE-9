"""
Backend Desktop Context API (Phase 4).

Exposes `POST /api/v1/context` and `POST /api/v1/context/{session_id}/revoke`
with strict session verification, explicit screenshot consent enforcement, size
limits, and privacy-safe redacted telemetry.
"""

from __future__ import annotations

from typing import List, Literal, Optional
from uuid import UUID

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from backend.api.sessions import session_service
from backend.schemas.api_schemas import StandardResponse
from backend.schemas.events import EventCreate
from backend.services.context_service import context_service, decode_and_validate_screenshot
from backend.services.event_service import event_service
from packages.context_reasoning import WindowContext


router = APIRouter(
    prefix="/api/v1",
    tags=["Context"],
)


class ActiveApplicationPayload(BaseModel):
    app_name: str = Field(default="Unknown Application", min_length=1, max_length=200)
    window_title: str = Field(default="Unavailable", max_length=400)
    app_type: Literal["ide", "browser", "terminal", "document", "other"] = "other"
    visible_snippet: Optional[str] = Field(default=None, max_length=8000)
    url: Optional[str] = Field(default=None, max_length=1000)


class ConversationTurnPayload(BaseModel):
    role: Literal["user", "assistant", "system"] = "user"
    content: str = Field(..., min_length=1, max_length=2000)


class DesktopContextRequest(BaseModel):
    session_id: UUID
    user_question: Optional[str] = Field(default=None, max_length=4000)
    user_query: Optional[str] = Field(default=None, max_length=4000)
    application: Optional[str] = Field(default=None, max_length=200)
    window_title: Optional[str] = Field(default=None, max_length=400)
    active_application: Optional[ActiveApplicationPayload] = None
    active_window: Optional[ActiveApplicationPayload] = None
    screenshot_base64: Optional[str] = Field(default=None, max_length=1_400_000)
    screenshot_mime_type: Literal["image/jpeg", "image/png", "image/webp"] = "image/jpeg"
    screenshot_consent_granted: bool = False
    local_only: bool = False
    screen_context: Optional[str] = Field(default=None, max_length=8000)
    conversation_context: Optional[List[ConversationTurnPayload]] = Field(default=None, max_length=20)


@router.post(
    "/context",
    response_model=StandardResponse,
    summary="Analyze authorized desktop application context",
    description=(
        "Validates active window metadata, user question, and optional consented "
        "screenshot bytes, returning a grounded explanation without executing actions."
    ),
)
async def submit_desktop_context(payload: DesktopContextRequest):
    session = session_service.get_session(payload.session_id)
    if session is None:
        raise HTTPException(status_code=404, detail="Session not found")

    if payload.screenshot_base64 is not None and not payload.screenshot_consent_granted:
        raise HTTPException(
            status_code=403,
            detail="Explicit user consent is required before submitting screenshots",
        )

    question = (payload.user_question or payload.user_query or "").strip()
    win_src = payload.active_application or payload.active_window
    app_name = (win_src.app_name if win_src else payload.application) or "Unknown Application"
    win_title = (win_src.window_title if win_src else payload.window_title) or "Unavailable"
    app_type = win_src.app_type if win_src else "other"
    snippet = (win_src.visible_snippet if win_src else None) or payload.screen_context

    if payload.local_only and context_service.is_visual_context_excluded(app_name, win_title):
        raise HTTPException(
            status_code=403,
            detail="Visual analysis is disabled for this application or window.",
        )

    if not question and win_src is None and not payload.screenshot_base64 and not payload.screen_context:
        raise HTTPException(
            status_code=400,
            detail="At least a user question or active context is required",
        )

    screenshot_bytes: Optional[bytes] = None
    if payload.screenshot_base64 is not None:
        try:
            screenshot_bytes = decode_and_validate_screenshot(
                payload.screenshot_base64,
                mime_type=payload.screenshot_mime_type,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    window = WindowContext(
        app_name=app_name,
        window_title=win_title,
        app_type=app_type,
        visible_snippet=snippet,
        url=win_src.url if win_src else None,
    )

    history_dicts = (
        [{"role": t.role, "content": t.content} for t in payload.conversation_context]
        if payload.conversation_context
        else None
    )

    try:
        result = context_service.analyze_context(
            session_id=payload.session_id,
            user_question=question,
            window=window,
            screenshot_bytes=screenshot_bytes,
            screenshot_mime=payload.screenshot_mime_type,
            visible_text=snippet,
            consent_granted=payload.screenshot_consent_granted,
            incoming_history=history_dicts,
            local_only=payload.local_only,
        )
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc

    # Publish privacy-safe telemetry event on the session SSE stream (never includes raw screenshot)
    await event_service.publish_event(
        payload.session_id,
        EventCreate(
            event_type="context.analyzed",
            schema_version="1.0",
            producer="context_reasoning",
            payload={
                "context_id": result["context_id"],
                "application": result["application_identification"]["app_name"],
                "detected_issue": result["detected_issue"],
                "insufficient_evidence": result["insufficient_evidence"],
                "confidence": result["confidence"],
                "provider": result["provider"],
            },
        ),
    )

    return StandardResponse(
        success=True,
        data=result,
    )


@router.post(
    "/context/{session_id}/revoke",
    response_model=StandardResponse,
    summary="Revoke screen context consent for a session",
)
def revoke_session_context(session_id: UUID):
    session = session_service.get_session(session_id)
    if session is None:
        raise HTTPException(status_code=404, detail="Session not found")

    context_service.revoke_session_context(session_id)
    return StandardResponse(
        success=True,
        data={
            "session_id": str(session_id),
            "status": "consent_revoked",
            "retained_screenshots": 0,
        },
    )

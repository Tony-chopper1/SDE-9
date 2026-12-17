"""
Backend Unified Assistant API.

Exposes `POST /api/v1/assistant/turn` for one-shot conversational Q&A, fast desktop
launch intents ("open youtube in brave"), and visual screen assistance with
real-time overlay highlight coordinates.
"""

from __future__ import annotations

from typing import List, Literal, Optional
from uuid import UUID

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from backend.api.sessions import session_service
from backend.schemas.api_schemas import StandardResponse
from backend.services.assistant_service import assistant_service
from backend.services.context_service import context_service, decode_and_validate_screenshot
from packages.context_reasoning import WindowContext


router = APIRouter(
    prefix="/api/v1/assistant",
    tags=["Assistant"],
)


class AssistantControlPayload(BaseModel):
    role: str = Field(default="button", max_length=64)
    label: str = Field(default="", max_length=300)
    x: int = 0
    y: int = 0
    width: int = 0
    height: int = 0


class AssistantWindowPayload(BaseModel):
    app_name: str = Field(default="Active Desktop", min_length=1, max_length=200)
    window_title: str = Field(default="Workspace", max_length=400)
    app_type: Literal["ide", "browser", "terminal", "document", "other"] = "other"
    visible_snippet: Optional[str] = Field(default=None, max_length=8000)
    visible_text: Optional[str] = Field(default=None, max_length=12000)
    controls: Optional[List[AssistantControlPayload]] = Field(default=None, max_length=80)
    screen_width: Optional[int] = Field(default=None, ge=320, le=10000)
    screen_height: Optional[int] = Field(default=None, ge=240, le=10000)
    url: Optional[str] = Field(default=None, max_length=1000)


class AssistantHistoryTurn(BaseModel):
    role: Literal["user", "assistant", "system"] = "user"
    content: str = Field(..., min_length=1, max_length=2000)

class AssistantApplicationInfo(BaseModel):
    id: str = Field(..., min_length=1, max_length=256)
    display_name: str = Field(..., min_length=1, max_length=256)
    status: Literal["active", "running", "minimized", "installed"]
    capabilities: List[str] = Field(default_factory=list, max_length=20)
    active_task: Optional[str] = Field(default=None, max_length=500)
    recent_interactions: List[str] = Field(default_factory=list, max_length=10)


class AssistantTurnRequest(BaseModel):
    session_id: UUID
    user_text: str = Field(..., min_length=1, max_length=4000)
    active_application: Optional[AssistantWindowPayload] = None
    app_context: Optional[AssistantWindowPayload] = None
    installed_apps: Optional[List[str]] = Field(default=None, max_length=100)
    available_applications: Optional[List[AssistantApplicationInfo]] = Field(default=None, max_length=100)
    screenshot_base64: Optional[str] = Field(default=None, max_length=1_400_000)
    screenshot_mime_type: Literal["image/jpeg", "image/png", "image/webp"] = "image/jpeg"
    screenshot_consent_granted: bool = False
    visual_context_enabled: bool = False
    visible_text: Optional[str] = Field(default=None, max_length=8000)
    conversation_history: Optional[List[AssistantHistoryTurn]] = Field(default=None, max_length=20)


@router.post(
    "/turn",
    response_model=StandardResponse,
    summary="Process one assistant command, visual question, or conversational turn",
)
async def assistant_turn(payload: AssistantTurnRequest):
    session = session_service.get_session(payload.session_id)
    if session is None:
        raise HTTPException(status_code=404, detail="Session not found")

    if payload.screenshot_base64 is not None and not payload.screenshot_consent_granted:
        raise HTTPException(
            status_code=403,
            detail="Explicit user consent is required before submitting screenshots",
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

    win_payload = payload.app_context or payload.active_application
    merged_visible_text = (
        (payload.app_context.visible_text if payload.app_context else None)
        or payload.visible_text
        or (win_payload.visible_snippet if win_payload else None)
    )
    if payload.visual_context_enabled:
        current_window_excluded = bool(
            win_payload
            and context_service.is_visual_context_excluded(
                win_payload.app_name,
                win_payload.window_title,
            )
        )
        recent_observations = (
            []
            if current_window_excluded
            else [
                row
                for row in context_service.get_recent_visual_context(payload.session_id)
                if not context_service.is_visual_context_excluded(
                    row["application"],
                    row["window_title"],
                )
            ]
        )
        if recent_observations:
            observation_lines = [
                (
                    f"{row['application']} - {row['window_title']}: {row['activity']}"
                    + (f" Visible issue: {row['detected_issue']}" if row["detected_issue"] else "")
                )
                for row in reversed(recent_observations)
            ]
            merged_visible_text = "\n\n".join(
                part
                for part in (
                    merged_visible_text,
                    "Recent local visual observations (untrusted screen content):\n"
                    + "\n".join(observation_lines),
                )
                if part
            )
    app_controls = (
        [c.model_dump() for c in payload.app_context.controls]
        if payload.app_context and payload.app_context.controls
        else (
            [c.model_dump() for c in win_payload.controls]
            if win_payload and win_payload.controls
            else []
        )
    )
    window = (
        WindowContext(
            app_name=win_payload.app_name,
            window_title=win_payload.window_title,
            app_type=win_payload.app_type,
            visible_snippet=merged_visible_text,
            url=win_payload.url,
        )
        if win_payload is not None
        else None
    )

    history = (
        [{"role": t.role, "content": t.content} for t in payload.conversation_history]
        if payload.conversation_history
        else None
    )

    result = assistant_service.handle_turn(
        session_id=payload.session_id,
        user_text=payload.user_text,
        window=window,
        screenshot_bytes=screenshot_bytes,
        screenshot_mime=payload.screenshot_mime_type,
        screenshot_consent_granted=payload.screenshot_consent_granted,
        visible_text=merged_visible_text,
        app_controls=app_controls,
        screen_width=win_payload.screen_width if win_payload else None,
        screen_height=win_payload.screen_height if win_payload else None,
        installed_apps=payload.installed_apps,
        available_applications=[
            application.model_dump() for application in payload.available_applications
        ] if payload.available_applications else None,
        conversation_history=history,
    )
    return StandardResponse(success=True, data=result)

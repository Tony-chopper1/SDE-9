
"""Unified conversational, visual, and desktop assistant API."""

from __future__ import annotations

from typing import Any, Dict, List, Optional
from uuid import UUID

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field, field_validator

from backend.api.sessions import session_service
from backend.services.assistant_service import assistant_service
from backend.services.context_service import decode_and_validate_screenshot


assistant_router = APIRouter(
    prefix="/api/v1/assistant",
    tags=["Unified Assistant"],
)


class AssistantTurnRequest(BaseModel):
    session_id: UUID
    user_text: str = Field(min_length=1, max_length=12000)

    active_application: Optional[Any] = None
    app_context: Optional[Any] = None

    installed_apps: List[str] = Field(default_factory=list)
    available_applications: List[str] = Field(default_factory=list)

    screenshot_base64: Optional[str] = None
    screenshot_mime_type: str = "image/jpeg"
    screenshot_consent_granted: bool = False
    visual_context_enabled: bool = False

    visible_text: Optional[str] = Field(default=None, max_length=20000)
    conversation_history: List[Dict[str, str]] = Field(default_factory=list)

    @field_validator("user_text")
    @classmethod
    def validate_user_text(cls, value: str) -> str:
        value = value.strip()

        if not value:
            raise ValueError("user_text cannot be empty")

        return value

    @field_validator("screenshot_mime_type")
    @classmethod
    def normalize_screenshot_mime(cls, value: str) -> str:
        return value.strip().lower()


@assistant_router.post(
    "/turn",
    summary="Process a unified assistant turn",
    description=(
        "Handles conversational requests and optional consented visual "
        "context. Desktop actions are advisory and are never executed "
        "by this endpoint."
    ),
)
def assistant_turn(request: AssistantTurnRequest) -> Dict[str, Any]:

    if session_service.get_session(request.session_id) is None:
        raise HTTPException(
            status_code=404,
            detail="Session not found",
        )

    screenshot_bytes = None

    if request.screenshot_base64:
        if not request.screenshot_consent_granted:
            raise HTTPException(
                status_code=403,
                detail="Explicit screenshot consent is required",
            )

        try:
            screenshot_bytes = decode_and_validate_screenshot(
                request.screenshot_base64,
                request.screenshot_mime_type,
            )
        except ValueError as exc:
            raise HTTPException(
                status_code=400,
                detail=str(exc),
            ) from exc

    try:
        return assistant_service.process_turn(
            session_id=request.session_id,
            user_text=request.user_text,
            active_application=request.active_application,
            app_context=request.app_context,
            installed_apps=request.installed_apps,
            available_applications=request.available_applications,
            screenshot_bytes=screenshot_bytes,
            screenshot_mime_type=request.screenshot_mime_type,
            screenshot_consent_granted=request.screenshot_consent_granted,
            visual_context_enabled=request.visual_context_enabled,
            visible_text=request.visible_text,
            conversation_history=request.conversation_history,
        )

    except PermissionError as exc:
        raise HTTPException(
            status_code=403,
            detail=str(exc),
        ) from exc

    except ValueError as exc:
        raise HTTPException(
            status_code=400,
            detail=str(exc),
        ) from exc

    except Exception as exc:
        raise HTTPException(
            status_code=503,
            detail="Assistant service is temporarily unavailable",
        ) from exc

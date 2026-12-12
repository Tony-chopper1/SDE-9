"""
Backend Speech-to-Text API (Phase 4).

Exposes `POST /api/v1/stt/transcribe` for MediaRecorder audio uploads from the
Electron desktop app and browser clients when Web SpeechRecognition is absent.
"""

from __future__ import annotations

from typing import Optional
from uuid import UUID

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field, field_validator

from backend.api.sessions import session_service
from backend.schemas.api_schemas import StandardResponse
from backend.schemas.events import EventCreate
from backend.services.event_service import event_service
from backend.services.stt_service import (
    ALLOWED_AUDIO_MIME_EXTENSIONS,
    decode_and_validate_audio,
    stt_service,
)


router = APIRouter(
    prefix="/api/v1/stt",
    tags=["Speech-to-Text"],
)


class STTTranscribeRequest(BaseModel):
    session_id: Optional[UUID] = None
    audio_base64: str = Field(..., min_length=1, max_length=4_500_000)
    mime_type: str = Field(default="audio/webm", max_length=80)
    phrase_index: int = Field(default=0, ge=0, le=1000)
    language: str = Field(default="en", min_length=2, max_length=16)

    @field_validator("mime_type")
    @classmethod
    def validate_mime_type(cls, value: str) -> str:
        clean = (value or "").strip().lower()
        base = clean.split(";", 1)[0]
        if clean not in ALLOWED_AUDIO_MIME_EXTENSIONS and base not in ALLOWED_AUDIO_MIME_EXTENSIONS:
            raise ValueError("Unsupported audio MIME type")
        return clean


@router.post(
    "/transcribe",
    response_model=StandardResponse,
    summary="Transcribe recorded microphone audio",
    description=(
        "Validates Base64 audio recorded via MediaRecorder and transcribes it using "
        "configured STT credentials or deterministic offline mock fallback."
    ),
)
async def transcribe_audio(payload: STTTranscribeRequest):
    if payload.session_id is not None:
        session = session_service.get_session(payload.session_id)
        if session is None:
            raise HTTPException(status_code=404, detail="Session not found")

    try:
        audio_bytes = decode_and_validate_audio(payload.audio_base64)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    result = stt_service.transcribe_audio(
        audio_bytes=audio_bytes,
        mime_type=payload.mime_type,
        phrase_index=payload.phrase_index,
        language=payload.language,
    )

    if payload.session_id is not None:
        await event_service.publish_event(
            payload.session_id,
            EventCreate(
                event_type="transcript.final",
                schema_version="1.0",
                producer="speech_to_text",
                payload={
                    "text": result["text"],
                    "segments": result["segments"],
                    "provider": result["provider"],
                    "is_fallback": result["is_fallback"],
                },
            ),
        )

    return StandardResponse(
        success=True,
        data=result,
    )

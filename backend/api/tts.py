"""Text-to-Speech API."""

from __future__ import annotations

from fastapi import APIRouter, HTTPException, Response
from pydantic import BaseModel, Field, field_validator

from backend.services.tts_service import tts_service

tts_router = APIRouter(prefix="/api/v1/tts", tags=["Text-to-Speech"])


class TTSSynthesizeRequest(BaseModel):
    text: str = Field(min_length=1, max_length=10000)
    voice: str | None = None
    speed: float | None = Field(default=None, ge=0.5, le=2.0)

    @field_validator("voice")
    @classmethod
    def validate_voice(cls, value: str | None) -> str | None:
        if value is not None:
            value = value.strip()
            if not value or "\r" in value or "\n" in value:
                raise ValueError("Invalid voice name")
        return value

    @field_validator("text")
    @classmethod
    def validate_text(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("Text cannot be empty")
        return value


@tts_router.post("/synthesize", response_class=Response)
def synthesize_speech(request: TTSSynthesizeRequest) -> Response:
    """Synthesize text and return an in-memory WAV audio response."""
    selected_voice = request.voice or tts_service.config.voice

    try:
        audio_bytes = tts_service.synthesize_wav(
            request.text,
            voice=request.voice,
            speed=request.speed,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except (RuntimeError, FileNotFoundError) as exc:
        raise HTTPException(
            status_code=503,
            detail="Text-to-speech provider is unavailable",
        ) from exc
    except Exception as exc:
        raise HTTPException(
            status_code=500,
            detail="Text-to-speech synthesis failed",
        ) from exc

    return Response(
        content=audio_bytes,
        media_type="audio/wav",
        headers={
            "X-TTS-Provider": tts_service.provider,
            "X-TTS-Voice": selected_voice,
        },
    )

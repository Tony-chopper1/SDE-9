"""
Backend Neural Text-to-Speech API.

Exposes `POST /api/v1/tts/synthesize` returning natural human-sounding female
WAV audio directly from Kokoro-82M ONNX so Electron/Web `<audio>` plays softly
and clearly without robotic `espeak` / `spd-say`.
"""

from __future__ import annotations

from typing import Optional

from fastapi import APIRouter, HTTPException, Response
from pydantic import BaseModel, Field

from backend.services.tts_service import tts_service

router = APIRouter(
    prefix="/api/v1/tts",
    tags=["Text-to-Speech"],
)


class TTSSynthesizeRequest(BaseModel):
    text: str = Field(..., min_length=1, max_length=1200)
    voice: Optional[str] = Field(default=None, max_length=64)
    speed: Optional[float] = Field(default=None, ge=0.7, le=1.4)


@router.post(
    "/synthesize",
    summary="Synthesize natural human female speech as WAV audio",
)
async def synthesize_speech(payload: TTSSynthesizeRequest):
    try:
        wav_bytes, provider_used, voice_used = tts_service.synthesize_wav(
            payload.text,
            voice=payload.voice,
            speed=payload.speed,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc

    return Response(
        content=wav_bytes,
        media_type="audio/wav",
        headers={
            "X-TTS-Provider": provider_used,
            "X-TTS-Voice": voice_used,
            "Cache-Control": "no-store",
        },
    )

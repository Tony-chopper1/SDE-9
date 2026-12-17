"""
Backend Context Reasoning Service.

Coordinates opt-in screen context and invokes multimodal vision reasoning
without persisting raw frames. Continuous local observation can be forced to
Ollama even when another provider is configured for interactive requests.
"""

from __future__ import annotations

import base64
import binascii
import os
import time
from typing import Any, Dict, List, Optional
from uuid import UUID, uuid4

from packages.context_reasoning import (
    BaseDesktopVisionProvider,
    ContextManager,
    DesktopAnalysisResult,
    WindowContext,
    create_desktop_vision_provider,
    redact_sensitive_text,
)
from packages.context_reasoning.vision_adapter import OllamaVisionProvider, VisionProviderConfig

from backend.services.visual_frame_processor import process_local_visual_frame
from backend.services.visual_context_store import visual_context_store

MAX_SCREENSHOT_BYTES = 1_000_000


def decode_and_validate_screenshot(
    screenshot_base64: str,
    mime_type: str = "image/jpeg",
) -> bytes:
    """Decode and validate an authorized Base64 screenshot without touching disk."""
    raw_b64 = screenshot_base64.strip()
    if raw_b64.startswith("data:") and "," in raw_b64:
        raw_b64 = raw_b64.split(",", 1)[1]

    try:
        decoded = base64.b64decode(raw_b64, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise ValueError("Invalid Base64 screenshot payload") from exc

    if not decoded:
        raise ValueError("Screenshot payload cannot be empty")
    if len(decoded) > MAX_SCREENSHOT_BYTES:
        raise ValueError(
            f"Screenshot exceeds maximum size limit of {MAX_SCREENSHOT_BYTES} bytes"
        )
    if mime_type == "image/jpeg" and not decoded.startswith(b"\xff\xd8\xff"):
        raise ValueError("Screenshot bytes do not match JPEG signature")
    if mime_type == "image/png" and not decoded.startswith(b"\x89PNG\r\n\x1a\n"):
        raise ValueError("Screenshot bytes do not match PNG signature")
    if mime_type == "image/webp" and not (
        decoded.startswith(b"RIFF") and b"WEBP" in decoded[:16]
    ):
        raise ValueError("Screenshot bytes do not match WebP signature")
    return decoded


class DesktopContextService:
    """Manages session-scoped opt-in context and invokes vision reasoning safely."""

    def __init__(self, vision_provider: Optional[BaseDesktopVisionProvider] = None) -> None:
        self._sessions: Dict[str, ContextManager] = {}
        self._custom_provider: Optional[BaseDesktopVisionProvider] = vision_provider

    def _get_vision_provider(self) -> BaseDesktopVisionProvider:
        if self._custom_provider is not None:
            return self._custom_provider
        return create_desktop_vision_provider()

    def _get_or_create_manager(self, session_id: UUID) -> ContextManager:
        key = str(session_id)
        manager = self._sessions.get(key)
        if manager is None:
            manager = ContextManager(session_id=key, max_turns=20, capture_enabled=False)
            self._sessions[key] = manager
        return manager

    @staticmethod
    def is_visual_context_excluded(application: str, window_title: str) -> bool:
        excluded_terms = [
            term.strip().casefold()
            for term in os.getenv("VISUAL_CONTEXT_EXCLUDED_APPS", "").split(",")
            if term.strip()
        ]
        context = f"{application}\n{window_title}".casefold()
        if excluded_terms and not context.strip():
            return True
        return any(term in context for term in excluded_terms)

    def revoke_session_context(self, session_id: UUID) -> None:
        """Immediately revoke consent and purge cached session context."""
        key = str(session_id)
        manager = self._sessions.get(key)
        if manager is not None:
            manager.withdraw_consent()
        self._sessions.pop(key, None)
        visual_context_store.delete_session(key)

    def analyze_context(
        self,
        *,
        session_id: UUID,
        user_question: str,
        window: WindowContext,
        screenshot_bytes: Optional[bytes] = None,
        screenshot_mime: str = "image/jpeg",
        visible_text: Optional[str] = None,
        consent_granted: bool = False,
        incoming_history: Optional[List[Dict[str, str]]] = None,
        local_only: bool = False,
    ) -> Dict[str, Any]:
        """Analyze a validated frame in memory; local-only frames never use a cloud provider."""
        if screenshot_bytes is not None and not consent_granted:
            raise PermissionError("Explicit user consent is required before processing screenshots.")
        if local_only and self.is_visual_context_excluded(window.app_name, window.window_title):
            raise PermissionError("Visual analysis is disabled for this application or window.")

        ocr_status: Optional[str] = None
        frame_is_blank = False
        if local_only and screenshot_bytes is not None:
            processed = process_local_visual_frame(screenshot_bytes, screenshot_mime)
            screenshot_bytes = processed.image_bytes
            ocr_status = processed.ocr_status
            frame_is_blank = processed.is_blank
            if processed.ocr_text:
                visible_text = "\n".join(
                    part for part in (visible_text, processed.ocr_text) if part
                )

        manager = self._get_or_create_manager(session_id)
        safe_visible_text = redact_sensitive_text(visible_text or window.visible_snippet or "")
        if consent_granted:
            manager.set_capture_enabled(True)
            manager.update_active_window(
                app_name=window.app_name,
                window_title=window.window_title,
                app_type=window.app_type,
                visible_snippet=safe_visible_text or None,
                url=window.url,
            )

        clean_question = redact_sensitive_text((user_question or "").strip())
        if clean_question:
            manager.update_user_query(clean_question)

        history_turns: List[Dict[str, str]] = []
        if incoming_history:
            for item in incoming_history[-10:]:
                role = str(item.get("role", "user")).strip()[:16]
                content = redact_sensitive_text(str(item.get("content", "")).strip())
                if content:
                    history_turns.append({"role": role, "content": content})
        else:
            for turn in manager.get_context().history[-10:]:
                history_turns.append({"role": turn.role, "content": turn.content})
            if local_only and not history_turns:
                history_turns.extend(visual_context_store.history_turns(str(session_id)))

        if frame_is_blank:
            analysis = DesktopAnalysisResult(
                application_identified=window.app_name,
                screen_understanding="The authorized frame is nearly black; no on-screen content can be read.",
                explanation="There is not enough visual information in this frame to describe the current activity.",
                confidence=0.0,
                insufficient_evidence=True,
                uncertainty_reason="The captured image is nearly black.",
                provider="frame_validator",
                model_name="none",
                provider_used="local",
                route_reason="blank_frame_rejected_before_inference",
            )
        else:
            if local_only:
                local_config = VisionProviderConfig.from_env()
                local_config.provider = "ollama"
                local_config.mock_mode = False
                local_config.ollama_vision_model = (
                    local_config.ollama_vision_model or "qwen2.5vl:3b"
                )
                provider: BaseDesktopVisionProvider = OllamaVisionProvider(local_config)
            else:
                provider = self._get_vision_provider()
            analysis = provider.analyze(
                user_question=clean_question,
                active_window=window,
                screenshot_bytes=screenshot_bytes if consent_granted else None,
                screenshot_mime=screenshot_mime,
                visible_text=safe_visible_text or None,
                conversation_history=history_turns,
            )

        if clean_question:
            manager.add_turn("user", clean_question)
        if analysis.explanation:
            manager.add_turn("assistant", analysis.explanation)
        if local_only:
            visual_context_store.record(
                session_id=str(session_id),
                observed_at=time.time(),
                application=analysis.application_identified or window.app_name,
                window_title=window.window_title,
                activity=analysis.screen_understanding or analysis.explanation,
                detected_issue=analysis.detected_issue,
                confidence=analysis.confidence,
            )

        context_id = f"ctx-{str(uuid4())[:12]}"
        return {
            "context_id": context_id,
            "session_id": str(session_id),
            "status": "insufficient_evidence" if analysis.insufficient_evidence else "analyzed",
            "application_identification": {
                "app_name": analysis.application_identified or window.app_name,
                "window_title": window.window_title,
                "app_type": window.app_type,
                "available": window.app_name.lower() != "unknown application",
            },
            "screen_understanding": analysis.screen_understanding,
            "detected_issue": analysis.detected_issue,
            "explanation": analysis.explanation,
            "suggested_solution": analysis.suggested_solution,
            "proposed_actions": analysis.proposed_actions,
            "annotations": [ann.model_dump(mode="json") for ann in analysis.annotations],
            "confidence": analysis.confidence,
            "insufficient_evidence": analysis.insufficient_evidence,
            "uncertainty_reason": analysis.uncertainty_reason,
            "provider": analysis.provider,
            "provider_used": analysis.provider_used,
            "route_reason": analysis.route_reason,
            "model_name": analysis.model_name,
            "mock_mode": analysis.provider in {"mock", "mock_fallback"},
            "prompt_injection_detected": analysis.prompt_injection_detected,
            "relevant_context": analysis.explanation or analysis.screen_understanding,
            "requires_approval": False,
            "actions_executed": False,
            "ocr_status": ocr_status,
            "frame_quality": "blank" if frame_is_blank else "valid",
        }

    def get_recent_visual_context(self, session_id: UUID, limit: int = 8) -> List[Dict[str, Any]]:
        return visual_context_store.get_recent(str(session_id), limit)


context_service = DesktopContextService()

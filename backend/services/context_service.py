
"""
Backend Context Reasoning Service (Phase 4).

Coordinates validated desktop window metadata, opt-in screenshot bytes (strictly
in-memory, never persisted to disk), session conversation turns, and configurable
multimodal vision reasoning providers.
"""

from __future__ import annotations

import base64
import binascii
import threading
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

MAX_SCREENSHOT_BYTES = 1_000_000
SUPPORTED_SCREENSHOT_MIMES = {
    "image/jpeg",
    "image/png",
    "image/webp",
}


def decode_and_validate_screenshot(
    screenshot_base64: str,
    mime_type: str = "image/jpeg",
) -> bytes:
    """Decode and validate an authorized Base64 screenshot without writing to disk."""
    if not isinstance(screenshot_base64, str) or not screenshot_base64.strip():
        raise ValueError("Screenshot payload cannot be empty")

    mime_type = (mime_type or "").strip().lower()
    if mime_type not in SUPPORTED_SCREENSHOT_MIMES:
        raise ValueError("Unsupported screenshot MIME type")

    raw_b64 = screenshot_base64.strip()

    # Accept data URLs, but ensure their declared MIME type matches the request.
    if raw_b64.startswith("data:"):
        header, separator, payload = raw_b64.partition(",")
        if not separator:
            raise ValueError("Invalid screenshot data URL")

        declared_mime = header[5:].split(";", 1)[0].strip().lower()
        if declared_mime and declared_mime != mime_type:
            raise ValueError("Screenshot data URL MIME type does not match")

        raw_b64 = payload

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
        decoded.startswith(b"RIFF") and decoded[8:12] == b"WEBP"
    ):
        raise ValueError("Screenshot bytes do not match WebP signature")

    return decoded


class DesktopContextService:
    """Manages session-scoped opt-in context and invokes vision reasoning safely."""

    def __init__(
        self,
        vision_provider: Optional[BaseDesktopVisionProvider] = None,
    ) -> None:
        self._sessions: Dict[str, ContextManager] = {}
        self._custom_provider = vision_provider
        self._sessions_lock = threading.RLock()

    def _get_vision_provider(self) -> BaseDesktopVisionProvider:
        if self._custom_provider is not None:
            return self._custom_provider
        return create_desktop_vision_provider()

    def _get_or_create_manager(self, session_id: UUID) -> ContextManager:
        key = str(session_id)

        with self._sessions_lock:
            manager = self._sessions.get(key)
            if manager is None:
                manager = ContextManager(
                    session_id=key,
                    max_turns=20,
                    capture_enabled=False,
                )
                self._sessions[key] = manager

            return manager

    def is_visual_context_excluded(
        self,
        session_id: UUID,
        visual_context_enabled: bool,
        screenshot_consent_granted: bool,
    ) -> bool:
        """
        Determine whether visual context must be excluded.

        When visual context is disabled or consent is absent, previously
        collected visual observations are cleared so they cannot be reused.
        """
        if visual_context_enabled and screenshot_consent_granted:
            return False

        key = str(session_id)

        with self._sessions_lock:
            manager = self._sessions.get(key)
            if manager is not None:
                manager.clear_observations()

        return True

    def revoke_session_context(self, session_id: UUID) -> None:
        """Immediately revoke consent and purge cached session context."""
        key = str(session_id)

        with self._sessions_lock:
            manager = self._sessions.pop(key, None)

        if manager is not None:
            manager.withdraw_consent()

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
    ) -> Dict[str, Any]:
        """Run grounded multimodal analysis without persistence or auto-execution."""
        if screenshot_bytes is not None and not consent_granted:
            raise PermissionError(
                "Explicit user consent is required before processing screenshots."
            )

        if screenshot_bytes is not None:
            if screenshot_mime not in SUPPORTED_SCREENSHOT_MIMES:
                raise ValueError("Unsupported screenshot MIME type")

            if len(screenshot_bytes) > MAX_SCREENSHOT_BYTES:
                raise ValueError("Screenshot exceeds maximum size limit")

        manager = self._get_or_create_manager(session_id)

        with self._sessions_lock:
            if consent_granted:
                manager.set_capture_enabled(True)
                manager.update_active_window(
                    app_name=window.app_name,
                    window_title=window.window_title,
                    app_type=window.app_type,
                    visible_snippet=redact_sensitive_text(
                        visible_text or window.visible_snippet or ""
                    ) or None,
                    url=window.url,
                )
            else:
                manager.clear_observations()

        clean_question = redact_sensitive_text((user_question or "").strip())

        if clean_question:
            manager.update_user_query(clean_question)

        history_turns: List[Dict[str, str]] = []

        if incoming_history:
            for item in incoming_history[-10:]:
                role = str(item.get("role", "user")).strip()[:16]
                content = redact_sensitive_text(
                    str(item.get("content", "")).strip()
                )
                if content:
                    history_turns.append(
                        {"role": role, "content": content}
                    )
        else:
            for turn in manager.get_context().history[-10:]:
                history_turns.append(
                    {"role": turn.role, "content": turn.content}
                )

        provider = self._get_vision_provider()

        analysis: DesktopAnalysisResult = provider.analyze(
            user_question=clean_question,
            active_window=window,
            screenshot_bytes=screenshot_bytes if consent_granted else None,
            screenshot_mime=screenshot_mime,
            visible_text=visible_text or window.visible_snippet,
            conversation_history=history_turns,
        )

        # Keep only bounded, redacted dialogue in session memory.
        if clean_question:
            manager.add_turn("user", clean_question)

        if analysis.explanation:
            manager.add_turn("assistant", analysis.explanation)

        status_label = (
            "insufficient_evidence"
            if analysis.insufficient_evidence
            else "analyzed"
        )
        context_id = f"ctx-{str(uuid4())[:12]}"

        return {
            "context_id": context_id,
            "session_id": str(session_id),
            "status": status_label,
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
            "confidence": analysis.confidence,
            "insufficient_evidence": analysis.insufficient_evidence,
            "uncertainty_reason": analysis.uncertainty_reason,
            "provider": analysis.provider,
            "model_name": analysis.model_name,
            "mock_mode": analysis.provider in {"mock", "mock_fallback"},
            "prompt_injection_detected": analysis.prompt_injection_detected,
            "relevant_context": (
                analysis.explanation or analysis.screen_understanding
            ),
            "requires_approval": False,
            "actions_executed": False,
        }


context_service = DesktopContextService()

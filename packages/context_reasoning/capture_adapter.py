"""
Opt-in Screen Capture Adapter for AI Voice Co-Pilot.

Enforces privacy-first opt-in policies, sampling frequency (FPS) limits,
and dimension/byte size bounds using purely synthetic test frames.
No real screen captures or sensitive user data are ever recorded or committed.
"""
from __future__ import annotations

import hashlib
import time
from typing import Any, Dict, List, Optional, Set

from packages.context_reasoning.exceptions import (
    CaptureDisabledError,
    FrameSizeLimitError,
    SamplingRateLimitError,
)
from packages.context_reasoning.models import CaptureConfig, ScreenContext, WindowContext


def compute_frame_digest(frame: ScreenContext) -> str:
    """Compute a deterministic content digest for duplicate frame detection."""
    hasher = hashlib.sha256()
    hasher.update((frame.visible_text or "").encode("utf-8"))
    hasher.update(b"\x00")
    hasher.update(frame.image_data or b"")
    hasher.update(f"|{frame.width}x{frame.height}|{frame.format}".encode("utf-8"))
    if frame.active_window:
        hasher.update(
            f"|{frame.active_window.app_name}|{frame.active_window.window_title}|{frame.active_window.visible_snippet or ''}".encode(
                "utf-8"
            )
        )
    return hasher.hexdigest()


class CaptureAdapter:
    """
    Manages screen frame capture lifecycle with strict privacy and resource controls.

    Features:
    - Opt-in by default (`capture_enabled = False`).
    - Enforced sampling rate limits (`max_fps`).
    - Enforced dimension and byte size constraints (`max_width`, `max_height`, `max_bytes`).
    - Purely synthetic deterministic frame generation (zero external dependencies).
    - Observable telemetry and metrics collection.
    """

    def __init__(self, config: Optional[CaptureConfig] = None) -> None:
        """
        Initialize the capture adapter.

        Args:
            config: Optional configuration specifying limits and initial privacy state.
        """
        self.config = config or CaptureConfig(capture_enabled=False)
        self._last_capture_timestamp: float = 0.0
        self._last_frame: Optional[ScreenContext] = None
        self._last_frame_digest: Optional[str] = None
        self._capture_count: int = 0
        self._total_bytes: int = 0
        self._stale_frames_dropped: int = 0
        self._duplicate_frames_dropped: int = 0

    def enable(self) -> None:
        """Opt in to screen frame capture."""
        self.config.capture_enabled = True

    def disable(self) -> None:
        """Opt out, disable screen frame capture, and clear cached frame state."""
        self.config.capture_enabled = False
        self._last_capture_timestamp = 0.0
        self._last_frame = None
        self._last_frame_digest = None

    def withdraw_consent(self) -> None:
        """Revoke capture consent: stop capture and clear any cached frame state."""
        self.disable()
        self._capture_count = 0
        self._total_bytes = 0

    def is_enabled(self) -> bool:
        """Return True if screen frame capture is currently permitted."""
        return self.config.capture_enabled

    def is_frame_stale(
        self,
        frame: Optional[ScreenContext],
        max_age_seconds: float = 60.0,
        now: Optional[float] = None,
    ) -> bool:
        """Return True if frame is None or older than max_age_seconds."""
        if frame is None:
            return True
        current_time = now if now is not None else time.time()
        return (current_time - frame.timestamp) > max_age_seconds

    def is_duplicate_frame(
        self,
        frame: ScreenContext,
        reference_frame: Optional[ScreenContext] = None,
    ) -> bool:
        """Return True if frame matches the reference frame (or last captured frame)."""
        ref = reference_frame if reference_frame is not None else self._last_frame
        if ref is None:
            return False
        if frame.frame_id and ref.frame_id and frame.frame_id == ref.frame_id:
            return True
        return compute_frame_digest(frame) == compute_frame_digest(ref)

    def filter_frames(
        self,
        frames: List[ScreenContext],
        max_age_seconds: float = 60.0,
        now: Optional[float] = None,
        drop_stale: bool = True,
        drop_duplicates: bool = True,
    ) -> List[ScreenContext]:
        """Drop stale and duplicate frames from a batch while preserving order."""
        current_time = now if now is not None else time.time()
        retained: List[ScreenContext] = []
        seen_digests: Set[str] = set()
        seen_ids: Set[str] = set()

        for frame in frames:
            if drop_stale and self.is_frame_stale(frame, max_age_seconds=max_age_seconds, now=current_time):
                self._stale_frames_dropped += 1
                continue

            digest = compute_frame_digest(frame)
            is_dup_id = bool(frame.frame_id and frame.frame_id in seen_ids)
            if drop_duplicates and (digest in seen_digests or is_dup_id):
                self._duplicate_frames_dropped += 1
                continue

            seen_digests.add(digest)
            if frame.frame_id:
                seen_ids.add(frame.frame_id)
            retained.append(frame)

        return retained

    def capture_frame(
        self,
        width: int = 1280,
        height: int = 720,
        pattern: str = "test_bars",
        visible_text: Optional[str] = None,
        active_window: Optional[WindowContext] = None,
        force: bool = False,
        throttle_cached: bool = False,
        drop_duplicate: bool = False,
    ) -> Optional[ScreenContext]:
        """
        Capture a synthetic screen frame under enforced privacy, sampling, and size limits.

        Args:
            width: Requested horizontal resolution in pixels.
            height: Requested vertical resolution in pixels.
            pattern: Synthetic pattern identifier.
            visible_text: Simulated code or text visible on screen.
            active_window: Associated window context.
            force: If True, bypasses opt-in check (for unit testing only).
            throttle_cached: If True and sampling frequency is exceeded, returns cached last frame
                             instead of raising SamplingRateLimitError.

        Returns:
            Generated synthetic ScreenContext.

        Raises:
            CaptureDisabledError: If capture is disabled and force is False.
            SamplingRateLimitError: If capture rate exceeds configured max_fps.
            FrameSizeLimitError: If frame dimensions or byte size exceed configured maximums.
        """
        # 1. Privacy Opt-In Check
        if not self.config.capture_enabled and not force:
            raise CaptureDisabledError(
                "Screen context capture is disabled by default. "
                "Must explicitly call enable() to opt into screen reasoning."
            )

        now = time.time()
        min_interval = 1.0 / self.config.max_fps

        # 2. Sampling Frequency Check
        if self._last_capture_timestamp > 0 and (now - self._last_capture_timestamp) < min_interval:
            if throttle_cached and self._last_frame is not None:
                return self._last_frame
            time_since_last = now - self._last_capture_timestamp
            raise SamplingRateLimitError(
                f"Capture request exceeded sampling limit of {self.config.max_fps} FPS. "
                f"Minimum interval is {min_interval:.3f}s; elapsed time was {time_since_last:.3f}s."
            )

        # 3. Dimension Bounds Check
        final_width = width
        final_height = height

        if width > self.config.max_width or height > self.config.max_height:
            if self.config.downscale_on_overflow:
                # Downscale proportionally while respecting bounds
                scale_w = self.config.max_width / width
                scale_h = self.config.max_height / height
                scale = min(scale_w, scale_h)
                final_width = max(64, int(width * scale))
                final_height = max(64, int(height * scale))
            else:
                raise FrameSizeLimitError(
                    f"Frame dimensions ({width}x{height}) exceed maximum allowed "
                    f"({self.config.max_width}x{self.config.max_height})."
                )

        # 4. Generate Synthetic Frame
        frame = ScreenContext.create_synthetic(
            width=final_width,
            height=final_height,
            capture_enabled=self.config.capture_enabled or force,
            pattern=pattern,
            visible_text=visible_text,
            active_window=active_window,
        )

        # 5. Byte Size Limit Check
        byte_size = len(frame.image_data) if frame.image_data else 0
        if byte_size > self.config.max_bytes:
            raise FrameSizeLimitError(
                f"Frame byte size ({byte_size} bytes) exceeds maximum limit of "
                f"{self.config.max_bytes} bytes."
            )

        # 5.5. Optional Duplicate Frame Dropping
        digest = compute_frame_digest(frame)
        if drop_duplicate and self._last_frame_digest == digest:
            self._last_capture_timestamp = now
            self._duplicate_frames_dropped += 1
            return None

        # 6. Update Telemetry
        self._last_capture_timestamp = now
        self._last_frame = frame
        self._last_frame_digest = digest
        self._capture_count += 1
        self._total_bytes += byte_size

        return frame

    def get_metrics(self) -> Dict[str, Any]:
        """Return operational telemetry metrics for observability."""
        return {
            "capture_enabled": self.config.capture_enabled,
            "max_fps": self.config.max_fps,
            "max_dimensions": f"{self.config.max_width}x{self.config.max_height}",
            "max_bytes": self.config.max_bytes,
            "total_captures": self._capture_count,
            "total_bytes_captured": self._total_bytes,
            "last_capture_timestamp": self._last_capture_timestamp,
            "stale_frames_dropped": self._stale_frames_dropped,
            "duplicate_frames_dropped": self._duplicate_frames_dropped,
        }

    def reset(self) -> None:
        """Reset internal metrics and state."""
        self._last_capture_timestamp = 0.0
        self._last_frame = None
        self._last_frame_digest = None
        self._capture_count = 0
        self._total_bytes = 0
        self._stale_frames_dropped = 0
        self._duplicate_frames_dropped = 0

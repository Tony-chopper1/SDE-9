"""Local-only validation and OCR for selected visual-perception frames."""

from __future__ import annotations

import logging
import shutil
from dataclasses import dataclass
from typing import Optional

import cv2
import numpy as np

logger = logging.getLogger(__name__)

MAX_FRAME_WIDTH = 1920
MAX_FRAME_HEIGHT = 1080
MAX_OCR_CHARS = 8000


@dataclass(frozen=True)
class ProcessedVisualFrame:
    image_bytes: bytes
    width: int
    height: int
    ocr_text: Optional[str]
    ocr_status: str
    is_blank: bool
    frame_signature: np.ndarray


def process_local_visual_frame(image_bytes: bytes, mime_type: str) -> ProcessedVisualFrame:
    """Decode, validate, bound, and OCR one in-memory image without retaining it."""
    if mime_type not in {"image/jpeg", "image/png", "image/webp"}:
        raise ValueError(f"Unsupported visual frame MIME type: {mime_type}")

    encoded = np.frombuffer(image_bytes, dtype=np.uint8)
    image = cv2.imdecode(encoded, cv2.IMREAD_COLOR)
    if image is None or image.size == 0:
        raise ValueError("Visual frame could not be decoded as a valid image.")

    height, width = image.shape[:2]
    if width < 64 or height < 64:
        raise ValueError("Visual frame is too small to analyze.")
    if width > 10_000 or height > 10_000:
        raise ValueError("Visual frame dimensions exceed the supported image bounds.")

    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    is_blank = float(np.mean(gray)) <= 2.0 and float(np.std(gray)) <= 1.0
    signature = cv2.resize(gray, (64, 36), interpolation=cv2.INTER_AREA)

    max_scale = min(MAX_FRAME_WIDTH / width, MAX_FRAME_HEIGHT / height, 1.0)
    if max_scale < 1.0:
        image = cv2.resize(
            image,
            (max(64, round(width * max_scale)), max(64, round(height * max_scale))),
            interpolation=cv2.INTER_AREA,
        )
        height, width = image.shape[:2]
        success, encoded_image = cv2.imencode(
            ".jpg",
            image,
            [cv2.IMWRITE_JPEG_QUALITY, 82],
        )
        if not success:
            raise ValueError("Could not resize and encode the visual frame.")
        image_bytes = encoded_image.tobytes()

    ocr_text, ocr_status = _extract_text(image)
    return ProcessedVisualFrame(
        image_bytes=image_bytes,
        width=width,
        height=height,
        ocr_text=ocr_text,
        ocr_status=ocr_status,
        is_blank=is_blank,
        frame_signature=signature,
    )


def _extract_text(image: np.ndarray) -> tuple[Optional[str], str]:
    if shutil.which("tesseract") is None:
        return None, "unavailable:tesseract_binary_missing"
    try:
        import pytesseract

        text = pytesseract.image_to_string(image, timeout=5).strip()
    except Exception as exc:
        logger.warning("Local OCR failed: %s", type(exc).__name__)
        return None, f"error:{type(exc).__name__}"
    return (text[:MAX_OCR_CHARS] or None), "available"

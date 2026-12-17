import cv2
import numpy as np
import pytest

from backend.services.visual_frame_processor import process_local_visual_frame


def encode_jpeg(width: int, height: int, color: tuple[int, int, int]) -> bytes:
    image = np.full((height, width, 3), color, dtype=np.uint8)
    success, encoded = cv2.imencode(".jpg", image)
    assert success
    return encoded.tobytes()


def test_rejects_corrupt_frames_and_detects_blank_frames():
    with pytest.raises(ValueError, match="could not be decoded"):
        process_local_visual_frame(b"\xff\xd8\xffbroken", "image/jpeg")

    frame = process_local_visual_frame(encode_jpeg(640, 360, (0, 0, 0)), "image/jpeg")
    assert frame.is_blank is True
    assert frame.frame_signature.shape == (36, 64)
    assert (frame.width, frame.height) == (640, 360)


def test_resizes_oversized_frames_without_persisting_them():
    frame = process_local_visual_frame(encode_jpeg(3000, 2000, (200, 200, 200)), "image/jpeg")
    assert (frame.width, frame.height) == (1620, 1080)
    assert frame.image_bytes.startswith(b"\xff\xd8\xff")
    assert frame.is_blank is False

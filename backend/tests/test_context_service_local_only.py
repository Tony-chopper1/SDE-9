from uuid import uuid4

import cv2
import numpy as np
import pytest

from backend.services import context_service as context_module
from backend.services import visual_frame_processor
from backend.services.context_service import DesktopContextService
from backend.services.visual_context_store import VisualContextStore
from packages.context_reasoning import DesktopAnalysisResult, WindowContext


class FakeVisionProvider:
    def __init__(self) -> None:
        self.calls = 0

    def analyze(self, **_kwargs):
        self.calls += 1
        return DesktopAnalysisResult(
            application_identified="Code",
            screen_understanding="A code editor is visible.",
            explanation="The editor is open.",
            provider="ollama",
            model_name="qwen2.5vl:3b",
        )


def _jpeg_frame(color: int = 180) -> bytes:
    image = np.full((120, 160, 3), color, dtype=np.uint8)
    success, encoded = cv2.imencode(".jpg", image)
    assert success
    return encoded.tobytes()


def test_visual_exclusion_matches_application_and_window_title(monkeypatch):
    monkeypatch.setenv("VISUAL_CONTEXT_EXCLUDED_APPS", "password manager, banking")

    assert DesktopContextService.is_visual_context_excluded("Password Manager", "Vault")
    assert DesktopContextService.is_visual_context_excluded("Browser", "Online Banking")
    assert not DesktopContextService.is_visual_context_excluded("Code", "main.py")


def test_excluded_local_frame_is_rejected_before_vision_inference(monkeypatch):
    monkeypatch.setenv("VISUAL_CONTEXT_EXCLUDED_APPS", "password manager")
    provider = FakeVisionProvider()
    service = DesktopContextService(vision_provider=provider)

    with pytest.raises(PermissionError, match="disabled for this application"):
        service.analyze_context(
            session_id=uuid4(),
            user_question="Describe the screen.",
            window=WindowContext(
                app_name="Password Manager",
                window_title="Vault",
                app_type="other",
            ),
            screenshot_bytes=_jpeg_frame(),
            consent_granted=True,
            local_only=True,
        )

    assert provider.calls == 0


def test_local_only_forces_local_ollama_even_with_custom_provider(monkeypatch, tmp_path):
    store = VisualContextStore(str(tmp_path / "visual.sqlite3"))
    monkeypatch.setattr(context_module, "visual_context_store", store)
    configured_local_provider = FakeVisionProvider()
    custom_provider = FakeVisionProvider()
    observed_configs = []
    monkeypatch.setattr(visual_frame_processor.shutil, "which", lambda _binary: None)

    def build_local_provider(config):
        observed_configs.append(config)
        return configured_local_provider

    monkeypatch.setattr(context_module, "OllamaVisionProvider", build_local_provider)
    service = DesktopContextService(vision_provider=custom_provider)
    session_id = uuid4()
    result = service.analyze_context(
        session_id=session_id,
        user_question="Describe the current screen.",
        window=WindowContext(app_name="Code", window_title="main.py", app_type="ide"),
        screenshot_bytes=_jpeg_frame(),
        consent_granted=True,
        local_only=True,
    )

    assert configured_local_provider.calls == 1
    assert custom_provider.calls == 0
    assert observed_configs[0].provider == "ollama"
    assert observed_configs[0].mock_mode is False
    assert observed_configs[0].ollama_vision_model == "qwen2.5vl:3b"
    assert result["provider"] == "ollama"
    assert result["ocr_status"] == "unavailable:tesseract_binary_missing"
    assert store.get_recent(str(session_id))[0]["application"] == "Code"


def test_nearly_black_frame_is_not_sent_for_model_inference(monkeypatch, tmp_path):
    monkeypatch.setattr(
        context_module,
        "visual_context_store",
        VisualContextStore(str(tmp_path / "visual.sqlite3")),
    )
    local_provider = FakeVisionProvider()
    monkeypatch.setattr(context_module, "OllamaVisionProvider", lambda _config: local_provider)
    service = DesktopContextService()
    result = service.analyze_context(
        session_id=uuid4(),
        user_question="What is visible?",
        window=WindowContext(app_name="Unknown Application", window_title="Unavailable"),
        screenshot_bytes=_jpeg_frame(0),
        consent_granted=True,
        local_only=True,
    )

    assert local_provider.calls == 0
    assert result["frame_quality"] == "blank"
    assert result["insufficient_evidence"] is True
    assert result["confidence"] == 0.0

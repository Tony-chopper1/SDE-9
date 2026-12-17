"""Offline unit tests for ScreenAnnotation and vision annotation normalization."""

from __future__ import annotations

import json
from unittest.mock import MagicMock, patch

import pytest
from pydantic import ValidationError

from packages.context_reasoning import (
    DesktopAnalysisResult,
    GeminiVisionProvider,
    OllamaVisionProvider,
    OpenAICompatibleVisionProvider,
    ScreenAnnotation,
    VisionProviderConfig,
    WindowContext,
)
from packages.context_reasoning.vision_adapter import (
    _parsed_to_desktop_result,
    _sanitize_annotations,
)


def _mock_http_response(payload: dict) -> MagicMock:
    resp = MagicMock()
    resp.status_code = 200
    resp.raise_for_status = MagicMock()
    resp.json.return_value = payload
    return resp


def _mock_httpx_client_factory(post_fn):
    fake_client = MagicMock()
    fake_client.__enter__ = MagicMock(return_value=fake_client)
    fake_client.__exit__ = MagicMock(return_value=False)
    fake_client.post.side_effect = post_fn
    return fake_client


class TestScreenAnnotationModel:
    @pytest.mark.parametrize("kind", ["circle", "box", "arrow", "line"])
    def test_valid_kinds_and_normalized_coordinates(self, kind: str):
        ann = ScreenAnnotation(
            kind=kind,
            x=120.5,
            y=240.0,
            width=300.0,
            height=80.0,
            from_x=50.0,
            from_y=60.0,
            label="Save button",
            color="#22c55e",
        )
        assert ann.kind == kind
        assert ann.x == 120.5
        assert ann.y == 240.0
        assert ann.width == 300.0
        assert ann.height == 80.0
        assert ann.from_x == 50.0
        assert ann.from_y == 60.0
        assert ann.label == "Save button"
        assert ann.color == "#22c55e"

    def test_rejects_out_of_bounds_coordinates(self):
        with pytest.raises(ValidationError):
            ScreenAnnotation(kind="box", x=-1.0, y=10.0, width=50.0, height=50.0)
        with pytest.raises(ValidationError):
            ScreenAnnotation(kind="circle", x=10.0, y=1001.0, width=50.0, height=50.0)
        with pytest.raises(ValidationError):
            ScreenAnnotation(kind="arrow", x=10.0, y=10.0, width=50.0, height=50.0, from_x=1500.0)

    def test_desktop_analysis_result_defaults_to_empty_annotations_and_roundtrips(self):
        default_res = DesktopAnalysisResult()
        assert default_res.annotations == []

        ann = ScreenAnnotation(kind="box", x=100, y=200, width=150, height=40, label="Run button")
        res = DesktopAnalysisResult(
            application_identified="VS Code",
            explanation="I see the Run button at the top right of your editor.",
            annotations=[ann],
        )
        dumped = res.model_dump()
        restored = DesktopAnalysisResult.model_validate(dumped)
        assert len(restored.annotations) == 1
        assert restored.annotations[0].label == "Run button"
        assert restored.annotations[0].kind == "box"


class TestSanitizeAnnotationsAndNormalization:
    def test_sanitize_annotations_handles_invalid_inputs_and_clamps_bounds(self):
        assert _sanitize_annotations(None) == []
        assert _sanitize_annotations("not-a-list") == []

        raw = [
            "skip-non-dict",
            {
                "kind": "RECT",
                "x": -45,
                "y": 1250,
                "width": "400.5",
                "height": float("nan"),
                "from_x": -10,
                "from_y": 2000,
                "label": "Contact alice@example.com for help",
                "color": "#ff00aa",
            },
            {
                "kind": "oval",
                "x": 500,
                "y": 500,
                "width": 100,
                "height": 100,
                "color": "javascript:alert(1)",
            },
            {
                "kind": "unknown_shape",
                "x": 10,
                "y": 20,
                "width": 30,
                "height": 40,
            },
        ]

        sanitized = _sanitize_annotations(raw)
        assert len(sanitized) == 3

        assert sanitized[0].kind == "box"
        assert sanitized[0].x == 0.0
        assert sanitized[0].y == 1000.0
        assert sanitized[0].width == 400.5
        assert sanitized[0].height == 0.0
        assert sanitized[0].from_x == 0.0
        assert sanitized[0].from_y == 1000.0
        assert "alice@example.com" not in (sanitized[0].label or "")
        assert "[REDACTED_EMAIL]" in (sanitized[0].label or "")
        assert sanitized[0].color == "#ff00aa"

        assert sanitized[1].kind == "circle"
        assert sanitized[1].color is None

        assert sanitized[2].kind == "box"

    def test_parsed_to_desktop_result_normalizes_fields_and_redacts_secrets(self):
        parsed = {
            "application_identified": "",
            "screen_understanding": "You have VS Code open with token sk-secret1234567890abcd.",
            "detected_issue": "Auth token exposed for bob@example.com",
            "explanation": "",
            "suggested_solution": "Remove sk-secret1234567890abcd immediately.",
            "proposed_actions": ["Rotate key", "  ", "Check git history"],
            "annotations": [{"kind": "arrow", "x": 1200, "y": -5, "width": 50, "height": 20}],
            "confidence": 1.8,
            "insufficient_evidence": False,
            "uncertainty_reason": None,
        }

        res = _parsed_to_desktop_result(
            parsed=parsed,
            active_window=WindowContext(app_name="Visual Studio Code", window_title="config.py", app_type="ide"),
            provider="openai_compatible",
            model_name="gpt-4o-mini",
            provider_used="cloud_api",
            route_reason="openai_vision_cloud",
            injection_detected=False,
        )

        assert res.application_identified == "Visual Studio Code"
        assert "sk-secret1234567890abcd" not in res.screen_understanding
        assert res.explanation == res.screen_understanding
        assert "bob@example.com" not in (res.detected_issue or "")
        assert "sk-secret1234567890abcd" not in (res.suggested_solution or "")
        assert res.proposed_actions == ["Rotate key", "Check git history"]
        assert res.confidence == 1.0
        assert len(res.annotations) == 1
        assert res.annotations[0].kind == "arrow"
        assert res.annotations[0].x == 1000.0
        assert res.annotations[0].y == 0.0

    @pytest.mark.parametrize("provider_cls", [OpenAICompatibleVisionProvider, GeminiVisionProvider, OllamaVisionProvider])
    def test_vision_providers_normalize_annotations_in_response(self, provider_cls):
        cfg = VisionProviderConfig(
            provider="auto",
            mock_mode=False,
            openai_api_key="sk-test-openai-key",
            gemini_api_key="AIzaSyTestGeminiVisionKey",
            ollama_vision_model="llama3.2-vision",
        )
        provider = provider_cls(cfg)

        model_json = json.dumps(
            {
                "application_identified": "Notepad",
                "screen_understanding": "You have Notepad open with an untitled document.",
                "detected_issue": None,
                "explanation": "I can see your Notepad window with the File menu at the top left.",
                "suggested_solution": None,
                "proposed_actions": [],
                "annotations": [
                    {"kind": "box", "x": 10, "y": 20, "width": 80, "height": 30, "label": "File menu"}
                ],
                "confidence": 0.9,
                "insufficient_evidence": False,
                "uncertainty_reason": None,
            }
        )

        if provider_cls is OpenAICompatibleVisionProvider:
            http_payload = {"choices": [{"message": {"content": model_json}}]}
        elif provider_cls is GeminiVisionProvider:
            http_payload = {"candidates": [{"content": {"parts": [{"text": model_json}]}}]}
        else:
            http_payload = {"message": {"content": model_json}}

        with patch(
            "packages.context_reasoning.vision_adapter.httpx.Client",
            return_value=_mock_httpx_client_factory(lambda *a, **kw: _mock_http_response(http_payload)),
        ):
            res = provider.analyze(
                user_question="What is on my screen?",
                active_window=WindowContext(app_name="Notepad", window_title="Untitled - Notepad", app_type="document"),
                screenshot_bytes=b"\xff\xd8\xff\xe0jpeg",
            )

        assert len(res.annotations) == 1
        assert res.annotations[0].label == "File menu"
        assert res.annotations[0].kind == "box"

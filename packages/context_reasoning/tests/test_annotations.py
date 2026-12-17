"""Tests for ScreenAnnotation clamping, bbox_2d normalization, and redaction."""

from packages.context_reasoning.vision_adapter import _parsed_to_desktop_result


def test_parsed_to_desktop_result_clamps_and_sanitizes_annotations():
    parsed = {
        "application_identified": "VS Code",
        "screen_understanding": "Terminal shows error.",
        "detected_issue": "ImportError",
        "explanation": "Click the Run button circled at the top right.",
        "annotations": [
            {
                "kind": "circle",
                "x": 1400,
                "y": -20,
                "width": 5,
                "height": 90,
                "label": "Run sk-1234567890abcdef1234567890",
                "color": "javascript:alert(1)",
            },
            {
                "kind": "box",
                "bbox_2d": [100, 200, 300, 260],
                "label": "Terminal tab",
                "color": "#10b981",
            },
        ],
        "confidence": 0.91,
    }
    res = _parsed_to_desktop_result(
        parsed=parsed,
        active_window=None,
        provider="ollama",
        model_name="qwen2.5vl:3b",
        provider_used="local_ollama",
        route_reason="local_ollama_vision",
        injection_detected=False,
    )
    assert len(res.annotations) == 2
    a0, a1 = res.annotations
    assert a0.x == 1000.0
    assert a0.y == 0.0
    assert a0.width == 20.0
    assert a0.color == "#10b981"
    assert "sk-1234567890" not in a0.label

    assert a1.kind == "box"
    assert a1.x == 100.0
    assert a1.y == 200.0
    assert a1.width == 200.0
    assert a1.height == 60.0

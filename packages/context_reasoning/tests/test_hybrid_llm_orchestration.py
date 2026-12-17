"""Tests for hybrid local+cloud LLM and desktop vision orchestration."""

from __future__ import annotations

import json
from unittest.mock import MagicMock, patch

import httpx
import pytest

from packages.context_reasoning import (
    CloudLLMClient,
    GeminiVisionProvider,
    HybridDesktopVisionProvider,
    HybridLLMRouter,
    LLMAdapter,
    LLMRateLimitError,
    LLMTimeoutError,
    LLMUnavailableError,
    MockLLMClient,
    OllamaLLMClient,
    ReasoningResult,
    ScreenContext,
    VersionedPromptManager,
    VisionProviderConfig,
    WindowContext,
    classify_query_complexity,
    create_desktop_vision_provider,
)


def _reasoning_json(intent: str = "DEFAULT_CONVERSATION", response: str = "OK") -> str:
    return json.dumps(
        {
            "intent": intent,
            "requires_tool": False,
            "planned_tool_name": None,
            "tool_parameters": None,
            "direct_response": response,
            "confidence": 0.93,
            "reasoning_steps": ["Evaluated prompt safely"],
        }
    )


def _mock_http_response(payload: dict, status_code: int = 200) -> MagicMock:
    resp = MagicMock()
    resp.status_code = status_code
    resp.json.return_value = payload
    if status_code >= 400:
        req = httpx.Request("POST", "https://example.test/api")
        resp.raise_for_status.side_effect = httpx.HTTPStatusError(
            f"HTTP {status_code}", request=req, response=resp
        )
    else:
        resp.raise_for_status = MagicMock()
    return resp


def _mock_httpx_client_factory(post_fn):
    fake_client = MagicMock()
    fake_client.__enter__ = MagicMock(return_value=fake_client)
    fake_client.__exit__ = MagicMock(return_value=False)
    fake_client.post.side_effect = post_fn
    return fake_client


# =============================================================================
# 1. OllamaLLMClient Tests (JSON & Text + PII Redaction + Error Mapping)
# =============================================================================


class TestOllamaLLMClient:
    def test_ollama_env_defaults_and_structured_json_call(self, monkeypatch):
        monkeypatch.setenv("OLLAMA_BASE_URL", "http://localhost:11434")
        monkeypatch.setenv("OLLAMA_MODEL", "qwen2.5:7b")

        client = OllamaLLMClient()
        assert client.base_url == "http://localhost:11434"
        assert client.model_name == "qwen2.5:7b"

        captured = {}

        def fake_post(url, json=None, **kwargs):
            captured["url"] = url
            captured["body"] = json
            return _mock_http_response({"message": {"content": _reasoning_json("EXPLAIN_ERROR", "Local answer")}})

        with patch("packages.context_reasoning.llm_adapter.httpx.Client", return_value=_mock_httpx_client_factory(fake_post)):
            pm = VersionedPromptManager()
            prompt = pm.render_prompt(
                version="v1.0",
                snippet="user=alice@example.com api_key=sk-secret1234567890",
                query="Hello",
            )
            out = client.complete(prompt)

        assert captured["url"] == "http://localhost:11434/api/chat"
        assert captured["body"]["model"] == "qwen2.5:7b"
        assert captured["body"]["format"] == "json"
        sent_user_msg = captured["body"]["messages"][1]["content"]
        assert "<<<UNTRUSTED_SCREEN_CONTENT>>>" in sent_user_msg
        assert "<<<END_UNTRUSTED_SCREEN_CONTENT>>>" in sent_user_msg
        assert "alice@example.com" not in sent_user_msg
        assert "sk-secret1234567890" not in sent_user_msg
        assert "[REDACTED_EMAIL]" in sent_user_msg
        assert json.loads(out)["direct_response"] == "Local answer"

    def test_ollama_plain_text_mode_omits_json_format(self):
        client = OllamaLLMClient(model_name="llama3.2", json_mode=False)
        captured = {}

        def fake_post(url, json=None, **kwargs):
            captured["body"] = json
            return _mock_http_response({"message": {"content": "Plain text local reply"}})

        with patch("packages.context_reasoning.llm_adapter.httpx.Client", return_value=_mock_httpx_client_factory(fake_post)):
            out = client.complete("Say hi", timeout=3.0)

        assert out == "Plain text local reply"
        assert "format" not in captured["body"]
        assert captured["body"]["model"] == "llama3.2"

    def test_ollama_error_mapping(self):
        client = OllamaLLMClient()
        with patch(
            "packages.context_reasoning.llm_adapter.httpx.Client",
            return_value=_mock_httpx_client_factory(lambda *a, **kw: (_ for _ in ()).throw(httpx.ReadTimeout("timeout"))),
        ):
            with pytest.raises(LLMTimeoutError):
                client.complete("hi")

        with patch(
            "packages.context_reasoning.llm_adapter.httpx.Client",
            return_value=_mock_httpx_client_factory(lambda *a, **kw: (_ for _ in ()).throw(httpx.ConnectError("refused"))),
        ):
            with pytest.raises(LLMUnavailableError):
                client.complete("hi")


# =============================================================================
# 2. CloudLLMClient Tests (OpenAI-compatible & Gemini)
# =============================================================================


class TestCloudLLMClient:
    def test_cloud_openai_compatible_client(self, monkeypatch):
        monkeypatch.setenv("OPENAI_API_KEY", "sk-openai-test-1234567890")
        monkeypatch.delenv("GEMINI_API_KEY", raising=False)
        monkeypatch.setenv("CLOUD_MODEL", "gpt-4o-mini")

        client = CloudLLMClient()
        assert client.provider == "openai"
        assert client.model_name == "gpt-4o-mini"
        assert client.has_api_key is True

        captured = {}

        def fake_post(url, headers=None, json=None, **kwargs):
            captured["url"] = url
            captured["headers"] = headers
            captured["body"] = json
            return _mock_http_response(
                {"choices": [{"message": {"content": _reasoning_json("EXPLAIN_ERROR", "Cloud OpenAI")}}]}
            )

        with patch("packages.context_reasoning.llm_adapter.httpx.Client", return_value=_mock_httpx_client_factory(fake_post)):
            out = client.complete("<<<UNTRUSTED_USER_QUERY>>>\nemail=bob@test.org\n<<<END_UNTRUSTED_USER_QUERY>>>")

        assert captured["url"].endswith("/chat/completions")
        assert captured["headers"]["Authorization"] == "Bearer sk-openai-test-1234567890"
        assert "bob@test.org" not in captured["body"]["messages"][1]["content"]
        assert "<<<UNTRUSTED_USER_QUERY>>>" in captured["body"]["messages"][1]["content"]
        assert json.loads(out)["direct_response"] == "Cloud OpenAI"

    def test_cloud_gemini_client_sets_max_output_tokens_2048(self, monkeypatch):
        monkeypatch.delenv("OPENAI_API_KEY", raising=False)
        monkeypatch.setenv("GEMINI_API_KEY", "AIzaSyTestGeminiKey1234567890")
        monkeypatch.setenv("CLOUD_MODEL", "gemini-2.5-flash")

        client = CloudLLMClient()
        assert client.provider == "gemini"
        assert client.model_name == "gemini-2.5-flash"
        assert client.has_api_key is True

        captured = {}

        def fake_post(url, headers=None, json=None, **kwargs):
            captured["url"] = url
            captured["headers"] = headers
            captured["body"] = json
            return _mock_http_response(
                {"candidates": [{"content": {"parts": [{"text": _reasoning_json("EXPLAIN_ERROR", "Cloud Gemini")}]}}]}
            )

        with patch("packages.context_reasoning.llm_adapter.httpx.Client", return_value=_mock_httpx_client_factory(fake_post)):
            out = client.complete("<<<UNTRUSTED_USER_QUERY>>>\nAnalyze traceback\n<<<END_UNTRUSTED_USER_QUERY>>>")

        assert "models/gemini-2.5-flash:generateContent" in captured["url"]
        assert "AIzaSy" not in captured["url"]  # API key sent in header, never URL
        assert captured["headers"]["x-goog-api-key"] == "AIzaSyTestGeminiKey1234567890"
        assert captured["body"]["generationConfig"]["responseMimeType"] == "application/json"
        assert captured["body"]["generationConfig"]["maxOutputTokens"] == 2048
        assert json.loads(out)["direct_response"] == "Cloud Gemini"

    def test_cloud_rate_limit_429_and_missing_key(self, monkeypatch):
        monkeypatch.delenv("OPENAI_API_KEY", raising=False)
        monkeypatch.delenv("GEMINI_API_KEY", raising=False)
        monkeypatch.delenv("CLOUD_MODEL", raising=False)
        no_key_client = CloudLLMClient()
        assert no_key_client.has_api_key is False
        with pytest.raises(LLMUnavailableError):
            no_key_client.complete("hello")

        keyed_client = CloudLLMClient(openai_api_key="sk-test-123456789012")
        with patch(
            "packages.context_reasoning.llm_adapter.httpx.Client",
            return_value=_mock_httpx_client_factory(lambda *a, **kw: _mock_http_response({}, status_code=429)),
        ):
            with pytest.raises(LLMRateLimitError):
                keyed_client.complete("debug")


# =============================================================================
# 3. HybridLLMRouter & Complexity Classification & Fallbacks
# =============================================================================


class TestHybridLLMRouter:
    def test_complexity_classification_normal_vs_complex(self):
        assert classify_query_complexity("Hello!")[0] == "normal"
        assert classify_query_complexity("What is Python?")[0] == "normal"
        assert classify_query_complexity("Find file config.py")[0] == "normal"

        # Rendered v1.1/v2.0 templates shouldn't leak system prompt keywords into normal queries
        pm = VersionedPromptManager()
        rendered_simple = pm.render_prompt(version="v1.1", snippet="(No visible code snippet)", query="Find file app.py")
        assert classify_query_complexity(prompt=rendered_simple)[0] == "normal"

        # Complex debugging/workflow tasks
        assert classify_query_complexity("Debug this multi-step TypeError and refactor the module")[0] == "complex"
        assert classify_query_complexity("Search for *.py and then run tests and fix failing assertions")[0] == "complex"
        screen = ScreenContext.create_synthetic(
            capture_enabled=True,
            visible_text="Traceback (most recent call last):\n  File 'main.py', line 12\nTypeError: unsupported operand",
        )
        assert classify_query_complexity("Why did this fail?", screen_context=screen)[0] == "complex"

    @pytest.mark.parametrize(
        "creative_query",
        [
            "Write a story about a clever fox in a rainy city",
            "Compose a short poem about starlight and oceans",
            "Draft an essay on renewable energy storage",
            "Write multi-line text into the Notepad editor explaining recursion",
            "Generate a 3-paragraph blog post on TypeScript best practices",
            "Line one of greeting\nLine two of instructions",
        ],
    )
    def test_creative_and_longform_requests_classify_as_complex(self, creative_query: str):
        complexity, _ = classify_query_complexity(creative_query)
        assert complexity == "complex"

    def test_creative_request_routes_cloud_online_and_falls_back_local_offline(self):
        ollama = MagicMock(spec=OllamaLLMClient)
        ollama.model_name = "qwen2.5:7b"
        ollama.complete.return_value = _reasoning_json("DEFAULT_CONVERSATION", "Local story draft")

        cloud = MagicMock(spec=CloudLLMClient)
        cloud.model_name = "gemini-2.5-flash"
        cloud.has_api_key = True
        cloud.complete.return_value = _reasoning_json("DEFAULT_CONVERSATION", "Cloud story draft")

        online_router = HybridLLMRouter(ollama_client=ollama, cloud_client=cloud, mock_mode=False, is_online=True)
        online_resp = LLMAdapter(client=online_router).invoke(
            "Write a poem about autumn leaves and type it into the editor",
            schema=ReasoningResult,
        )
        assert online_resp.provider_used == "cloud_api"
        assert online_resp.model_name == "gemini-2.5-flash"
        assert cloud.complete.called
        assert not ollama.complete.called

        cloud.reset_mock()
        offline_router = HybridLLMRouter(ollama_client=ollama, cloud_client=cloud, mock_mode=False, is_online=False)
        offline_resp = LLMAdapter(client=offline_router).invoke(
            "Write a story about a space explorer",
            schema=ReasoningResult,
        )
        assert offline_resp.provider_used == "offline_fallback_local"
        assert offline_resp.route_reason == "complex_offline_fallback_local"
        assert offline_resp.model_name == "qwen2.5:7b"
        assert ollama.complete.called
        assert not cloud.complete.called

    def test_mock_mode_true_routes_to_mock_and_records_metadata(self, monkeypatch):
        monkeypatch.setenv("MOCK_MODE", "true")
        adapter = LLMAdapter()
        resp = adapter.invoke("Find file main.py", schema=ReasoningResult)

        assert resp.provider_used == "mock"
        assert resp.route_reason == "mock_mode_enabled"
        assert resp.model_name == "mock-gpt-4o-voice"
        assert resp.metadata["provider_used"] == "mock"
        assert resp.metadata["route_reason"] == "mock_mode_enabled"
        assert resp.metadata["model_name"] == "mock-gpt-4o-voice"
        assert isinstance(resp.structured_data, ReasoningResult)
        assert resp.structured_data.metadata["provider_used"] == "mock"
        assert resp.structured_data.metadata["route_reason"] == "mock_mode_enabled"
        assert resp.structured_data.metadata["model_name"] == "mock-gpt-4o-voice"

    def test_normal_task_routes_to_local_ollama_first(self):
        ollama = MagicMock(spec=OllamaLLMClient)
        ollama.model_name = "qwen2.5:7b"
        ollama.complete.return_value = _reasoning_json("FILE_SEARCH", "Found locally")
        cloud = MagicMock(spec=CloudLLMClient)
        cloud.model_name = "gpt-4o-mini"
        cloud.has_api_key = True

        router = HybridLLMRouter(ollama_client=ollama, cloud_client=cloud, mock_mode=False, is_online=True)
        adapter = LLMAdapter(client=router)

        resp = adapter.invoke("Find file routes.py", schema=ReasoningResult)
        assert ollama.complete.called
        assert not cloud.complete.called
        assert resp.provider_used == "local_ollama"
        assert resp.model_name == "qwen2.5:7b"
        assert "normal_local_first" in (resp.route_reason or "")
        assert resp.structured_data.metadata["provider_used"] == "local_ollama"
        assert resp.structured_data.metadata["model_name"] == "qwen2.5:7b"
        assert resp.structured_data.metadata["route_reason"] == resp.route_reason

    def test_complex_task_routes_to_cloud_first_when_online_with_key(self):
        ollama = MagicMock(spec=OllamaLLMClient)
        ollama.model_name = "qwen2.5:7b"
        cloud = MagicMock(spec=CloudLLMClient)
        cloud.model_name = "gemini-2.5-flash"
        cloud.has_api_key = True
        cloud.complete.return_value = _reasoning_json("EXPLAIN_ERROR", "Deep cloud diagnosis")

        router = HybridLLMRouter(ollama_client=ollama, cloud_client=cloud, mock_mode=False, is_online=True)
        adapter = LLMAdapter(client=router)

        screen = ScreenContext.create_synthetic(
            capture_enabled=True,
            visible_text="Traceback:\nValueError: invalid literal",
        )
        resp = adapter.invoke(
            "Diagnose this traceback and explain root cause",
            schema=ReasoningResult,
            screen_context=screen,
        )

        assert cloud.complete.called
        assert not ollama.complete.called
        assert resp.provider_used == "cloud_api"
        assert resp.model_name == "gemini-2.5-flash"
        assert "complex_cloud_first" in (resp.route_reason or "")
        assert resp.structured_data.metadata["provider_used"] == "cloud_api"

    @pytest.mark.parametrize(
        "exc_to_raise,expected_tag",
        [
            (LLMUnavailableError("offline"), "offline"),
            (LLMTimeoutError("timed out"), "timeout"),
            (LLMRateLimitError("429"), "rate_limited_429"),
        ],
    )
    def test_complex_task_falls_back_to_local_ollama_on_cloud_failures(self, exc_to_raise, expected_tag):
        ollama = MagicMock(spec=OllamaLLMClient)
        ollama.model_name = "llama3.2"
        ollama.complete.return_value = _reasoning_json("EXPLAIN_ERROR", "Local fallback diagnosis")

        cloud = MagicMock(spec=CloudLLMClient)
        cloud.model_name = "gpt-4o-mini"
        cloud.has_api_key = True
        cloud.complete.side_effect = exc_to_raise

        router = HybridLLMRouter(ollama_client=ollama, cloud_client=cloud, mock_mode=False, is_online=True)
        adapter = LLMAdapter(client=router)

        resp = adapter.invoke(
            "Debug this multi-step async deadlock and refactor step by step",
            schema=ReasoningResult,
        )

        assert resp.provider_used == "offline_fallback_local"
        assert resp.model_name == "llama3.2"
        assert expected_tag in (resp.route_reason or "")
        assert resp.structured_data.metadata["provider_used"] == "offline_fallback_local"
        assert resp.structured_data.metadata["model_name"] == "llama3.2"

    def test_complex_task_falls_back_when_offline_or_no_key_and_finally_to_mock(self):
        ollama = MagicMock(spec=OllamaLLMClient)
        ollama.model_name = "qwen2.5:7b"
        ollama.complete.return_value = _reasoning_json("EXPLAIN_ERROR", "Local no-key fallback")
        cloud_no_key = CloudLLMClient(openai_api_key="", gemini_api_key="")

        router_no_key = HybridLLMRouter(
            ollama_client=ollama, cloud_client=cloud_no_key, mock_mode=False, is_online=True
        )
        r1 = LLMAdapter(client=router_no_key).invoke("Refactor and debug this traceback", schema=ReasoningResult)
        assert r1.provider_used == "offline_fallback_local"
        assert r1.route_reason == "complex_no_api_key_fallback_local"

        # Now Ollama also fails -> clean fallback to MockLLMClient
        ollama_down = MagicMock(spec=OllamaLLMClient)
        ollama_down.model_name = "qwen2.5:7b"
        ollama_down.complete.side_effect = LLMUnavailableError("Connection refused")

        router_all_down = HybridLLMRouter(
            ollama_client=ollama_down, cloud_client=cloud_no_key, mock_mode=False, is_online=False
        )
        r2 = LLMAdapter(client=router_all_down).invoke("Refactor and debug this traceback", schema=ReasoningResult)
        assert r2.provider_used == "mock"
        assert r2.model_name == "mock-gpt-4o-voice"
        assert "fallback_mock" in (r2.route_reason or "")
        assert r2.structured_data.metadata["provider_used"] == "mock"


# =============================================================================
# 4. Vision Adapter Hybrid & Gemini Orchestration Tests
# =============================================================================


class TestVisionAdapterHybridAndGemini:
    def test_gemini_vision_provider_selected_and_redacts_pii(self, monkeypatch):
        monkeypatch.setenv("MOCK_MODE", "false")
        monkeypatch.setenv("VISION_PROVIDER", "auto")
        monkeypatch.delenv("OPENAI_API_KEY", raising=False)
        monkeypatch.setenv("GEMINI_API_KEY", "AIzaSyVisionTestKey1234567890")

        provider = create_desktop_vision_provider()
        assert isinstance(provider, GeminiVisionProvider)

        captured = {}

        def fake_post(url, headers=None, json=None, **kwargs):
            captured["url"] = url
            captured["headers"] = headers
            captured["body"] = json
            return _mock_http_response(
                {
                    "candidates": [
                        {
                            "content": {
                                "parts": [
                                    {
                                        "text": json_module.dumps(
                                            {
                                                "application_identified": "VS Code",
                                                "screen_understanding": "Shows KeyError in app.py",
                                                "detected_issue": "KeyError",
                                                "explanation": "Missing key in dict.",
                                                "suggested_solution": "Use dict.get()",
                                                "proposed_actions": ["Replace indexing with .get()"],
                                                "confidence": 0.91,
                                                "insufficient_evidence": False,
                                                "uncertainty_reason": None,
                                            }
                                        )
                                    }
                                ]
                            }
                        }
                    ]
                }
            )

        json_module = json
        with patch("packages.context_reasoning.vision_adapter.httpx.Client", return_value=_mock_httpx_client_factory(fake_post)):
            res = provider.analyze(
                user_question="Why did KeyError happen for user@corp.com?",
                active_window=WindowContext(app_name="VS Code", window_title="app.py", app_type="ide"),
                screenshot_bytes=b"\xff\xd8\xff\xe0jpeg",
                screenshot_mime="image/jpeg",
            )

        assert res.provider == "gemini"
        assert res.provider_used == "cloud_api"
        assert res.model_name == "gemini-2.5-flash"
        assert "AIzaSy" not in captured["url"]
        sent_text = captured["body"]["contents"][0]["parts"][0]["text"]
        assert "<<<UNTRUSTED_USER_QUESTION>>>" in sent_text
        assert "user@corp.com" not in sent_text

    def test_hybrid_desktop_vision_router_complexity_and_fallbacks(self):
        cfg = VisionProviderConfig(
            provider="hybrid",
            mock_mode=False,
            is_online=True,
            openai_api_key="sk-vision-key-1234567890",
            openai_vision_model="gpt-4o-mini",
            ollama_vision_model="llama3.2-vision",
        )
        hybrid = HybridDesktopVisionProvider(cfg)

        # Normal question -> Ollama first
        def ollama_ok(url, **kwargs):
            assert "/api/chat" in url
            return _mock_http_response(
                {
                    "message": {
                        "content": json.dumps(
                            {
                                "application_identified": "Terminal",
                                "screen_understanding": "Idle shell prompt",
                                "detected_issue": None,
                                "explanation": "Hello! Everything looks ready.",
                                "suggested_solution": None,
                                "proposed_actions": [],
                                "confidence": 0.9,
                                "insufficient_evidence": False,
                                "uncertainty_reason": None,
                            }
                        )
                    }
                }
            )

        with patch("packages.context_reasoning.vision_adapter.httpx.Client", return_value=_mock_httpx_client_factory(ollama_ok)):
            res_normal = hybrid.analyze(
                user_question="Hello!",
                active_window=WindowContext(app_name="Terminal", window_title="pwsh", app_type="terminal"),
            )
        assert res_normal.provider == "ollama"
        assert res_normal.provider_used == "local_ollama"

        # Complex question with screen error -> Cloud fails (429) -> Ollama fallback -> offline_fallback_local
        def cloud_429_then_ollama(url, **kwargs):
            if "chat/completions" in url:
                return _mock_http_response({}, status_code=429)
            return _mock_http_response(
                {
                    "message": {
                        "content": json.dumps(
                            {
                                "application_identified": "VS Code",
                                "screen_understanding": "Traceback showing TypeError",
                                "detected_issue": "TypeError",
                                "explanation": "Fallback local analysis diagnosed TypeError.",
                                "suggested_solution": "Convert str to int.",
                                "proposed_actions": ["Cast value to int"],
                                "confidence": 0.85,
                                "insufficient_evidence": False,
                                "uncertainty_reason": None,
                            }
                        )
                    }
                }
            )

        with patch("packages.context_reasoning.vision_adapter.httpx.Client", return_value=_mock_httpx_client_factory(cloud_429_then_ollama)):
            res_complex_fb = hybrid.analyze(
                user_question="Debug this TypeError step by step",
                active_window=WindowContext(
                    app_name="VS Code",
                    window_title="main.py",
                    app_type="ide",
                    visible_snippet="TypeError: int + str",
                ),
                screenshot_bytes=b"\xff\xd8\xff\xe0jpeg",
            )
        assert res_complex_fb.provider == "ollama"
        assert res_complex_fb.provider_used == "offline_fallback_local"
        assert res_complex_fb.model_name == "llama3.2-vision"

        # Both Cloud and Ollama unreachable -> Mock fallback
        with patch(
            "packages.context_reasoning.vision_adapter.httpx.Client",
            return_value=_mock_httpx_client_factory(lambda *a, **kw: (_ for _ in ()).throw(OSError("Connection refused"))),
        ):
            res_mock_fb = hybrid.analyze(
                user_question="Debug this TypeError step by step",
                active_window=WindowContext(
                    app_name="VS Code",
                    window_title="main.py",
                    app_type="ide",
                    visible_snippet="TypeError: unsupported operand",
                ),
            )
        assert res_mock_fb.provider == "mock_fallback"
        assert res_mock_fb.provider_used == "mock"

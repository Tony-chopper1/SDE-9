"""Tests for unified Assistant API and intent/vision/hybrid routing."""

from __future__ import annotations

import base64
from unittest.mock import patch

from fastapi.testclient import TestClient

from backend.main import app
from backend.services.assistant_service import (
    _locate_control_via_atspi,
    _polish_vision_explanation,
    needs_visual_context,
    parse_assistant_intent,
)

client = TestClient(app)


def _create_session() -> str:
    res = client.post("/api/v1/sessions", json={"user_id": "assistant-tester"})
    assert res.status_code == 201
    return res.json()["session_id"]


def test_visual_context_recognizes_screen_and_window_visibility_questions():
    assert needs_visual_context("can u see my window?")
    assert needs_visual_context("Can you see this screen?")
    assert not needs_visual_context("Can you open a window?")


def test_parse_assistant_intent_browser_and_app_launches():
    yt_brave = parse_assistant_intent("open youtube in brave")
    assert yt_brave is not None
    assert yt_brave["intent"] == "open_url"
    assert yt_brave["desktop_action"]["app"] == "brave"
    assert yt_brave["desktop_action"]["url"] == "https://www.youtube.com"

    # Typo/phonetic STT tolerance ("breave")
    yt_typo = parse_assistant_intent("Open youtube in breave")
    assert yt_typo is not None
    assert yt_typo["desktop_action"]["app"] == "brave"
    assert yt_typo["desktop_action"]["url"] == "https://www.youtube.com"

    yt_search = parse_assistant_intent("search lo-fi beats on youtube in brave")
    assert yt_search is not None
    assert "youtube.com/results?search_query=" in yt_search["desktop_action"]["url"]

    browser_search = parse_assistant_intent("search for latest React docs in browser")
    assert browser_search is not None
    assert browser_search["desktop_action"]["app"] == "brave"
    assert "google.com/search?q=latest+React+docs" in browser_search["desktop_action"]["url"]

    navigate = parse_assistant_intent("navigate to example.com in browser")
    assert navigate is not None
    assert navigate["desktop_action"]["app"] == "brave"
    assert navigate["desktop_action"]["url"] == "https://example.com"

    click_search = parse_assistant_intent("click the search button in browser")
    assert click_search is not None
    assert click_search["agent_steps"] == [
        {"type": "focus_app", "app": "brave"},
        {"type": "wait", "ms": 200},
        {"type": "click_control", "label": "search", "app": "brave"},
    ]

    type_search = parse_assistant_intent('type "weather today" in browser')
    assert type_search is not None
    assert type_search["agent_steps"] == [
        {"type": "focus_app", "app": "brave", "label": "Brave"},
        {"type": "wait", "ms": 250},
        {"type": "type_text", "text": "weather today"},
    ]

    vscode = parse_assistant_intent("open vs code")
    assert vscode is not None
    assert vscode["intent"] == "launch_app"
    assert vscode["desktop_action"]["app"] == "vscode"

    typo_editor = parse_assistant_intent("opwn texteditor")
    assert typo_editor is not None
    assert typo_editor["intent"] == "launch_app"
    assert typo_editor["desktop_action"]["app"] == "text editor"

    close_brave = parse_assistant_intent("close brave")
    assert close_brave is not None
    assert close_brave["intent"] == "close_app"
    assert close_brave["desktop_action"]["type"] == "close_app"
    assert close_brave["desktop_action"]["app"] == "brave"

    close_tab = parse_assistant_intent("close this tab")
    assert close_tab is not None
    assert close_tab["agent_steps"] == [{"type": "hotkey", "shortcut": "Ctrl+W"}]

    close_file = parse_assistant_intent("close the file")
    assert close_file is not None
    assert close_file["agent_steps"] == [{"type": "hotkey", "shortcut": "Alt+F4"}]

    close_folder = parse_assistant_intent("close folder")
    assert close_folder is not None
    assert close_folder["intent"] == "close_app"
    assert close_folder["desktop_action"]["app"] == "files"

    pause_vid = parse_assistant_intent("pause video")
    assert pause_vid is not None
    assert pause_vid["intent"] == "media_control"
    assert pause_vid["desktop_action"]["app"] == "play_pause"

    mute_cmd = parse_assistant_intent("mute")
    assert mute_cmd is not None
    assert mute_cmd["intent"] == "volume_control"
    assert mute_cmd["desktop_action"]["app"] == "mute"


def test_locate_control_describes_location_without_drawing_annotations():
    located = _locate_control_via_atspi(
        "where is the Export button",
        None,
        [{
            "role": "push button",
            "label": "Export",
            "x": 960,
            "y": 540,
            "width": 120,
            "height": 40,
        }],
        1920,
        1080,
    )

    assert located is not None
    assert located["annotations"] == []
    assert "Export" in located["reply"]

    broad_query = _locate_control_via_atspi(
        "which button is Export",
        None,
        [{
            "role": "push button",
            "label": "Export",
            "x": 960,
            "y": 540,
            "width": 120,
            "height": 40,
        }],
        1920,
        1080,
    )
    assert broad_query is not None
    assert broad_query["annotations"] == []
    assert "Export" in broad_query["reply"]


def test_assistant_turn_executes_fast_browser_intent():
    sid = _create_session()
    res = client.post(
        "/api/v1/assistant/turn",
        json={"session_id": sid, "user_text": "open youtube in brave"},
    )
    assert res.status_code == 200
    data = res.json()["data"]
    assert data["intent"] == "open_url"
    assert data["desktop_action"]["app"] == "brave"
    assert data["desktop_action"]["url"] == "https://www.youtube.com"
    assert "Opening YouTube" in data["speak_text"]


def test_assistant_turn_includes_recent_visual_context_only_when_enabled():
    sid = _create_session()
    captured_turns = []
    visual_context = [{
        "application": "Code",
        "window_title": "main.py",
        "activity": "Editing a Python file.",
        "detected_issue": "SyntaxError is visible.",
        "confidence": 0.9,
        "observed_at": 1_700_000_000,
    }]

    def capture_turn(**kwargs):
        captured_turns.append(kwargs)
        return {"session_id": sid, "intent": "chat", "reply": "I can help."}

    with (
        patch(
            "backend.api.assistant.context_service.get_recent_visual_context",
            return_value=visual_context,
        ),
        patch("backend.api.assistant.assistant_service.handle_turn", side_effect=capture_turn),
    ):
        disabled = client.post(
            "/api/v1/assistant/turn",
            json={"session_id": sid, "user_text": "What happened recently?"},
        )
        enabled = client.post(
            "/api/v1/assistant/turn",
            json={
                "session_id": sid,
                "user_text": "What happened recently?",
                "visual_context_enabled": True,
            },
        )

    assert disabled.status_code == enabled.status_code == 200
    assert "Recent local visual observations" not in (captured_turns[0]["visible_text"] or "")
    assert "SyntaxError is visible." in captured_turns[1]["visible_text"]


def test_assistant_turn_passes_discovered_application_registry():
    sid = _create_session()
    captured_turns = []

    def capture_turn(**kwargs):
        captured_turns.append(kwargs)
        return {"session_id": sid, "intent": "chat", "reply": "I can help."}

    with patch("backend.api.assistant.assistant_service.handle_turn", side_effect=capture_turn):
        response = client.post(
            "/api/v1/assistant/turn",
            json={
                "session_id": sid,
                "user_text": "Open the editor",
                "available_applications": [{
                    "id": "org.example.Editor.desktop",
                    "display_name": "Example Editor",
                    "status": "minimized",
                    "capabilities": ["launch", "focus", "inspect"],
                    "active_task": "Editing the current project",
                    "recent_interactions": ["Opened project.py"],
                }],
            },
        )

    assert response.status_code == 200
    assert captured_turns[0]["available_applications"] == [{
        "id": "org.example.Editor.desktop",
        "display_name": "Example Editor",
        "status": "minimized",
        "capabilities": ["launch", "focus", "inspect"],
        "active_task": "Editing the current project",
        "recent_interactions": ["Opened project.py"],
    }]


def test_assistant_turn_visual_question_returns_annotations(monkeypatch):
    monkeypatch.setenv("MOCK_MODE", "false")
    monkeypatch.setenv("VISION_PROVIDER", "ollama")
    monkeypatch.setenv("OLLAMA_VISION_MODEL", "qwen2.5vl:3b")

    sid = _create_session()
    jpeg_b64 = base64.b64encode(b"\xff\xd8\xff\xe0" + b"\x00" * 64).decode("ascii")

    mock_ollama_payload = {
        "message": {
            "content": (
                '{"application_identified":"Brave Browser",'
                '"screen_understanding":"YouTube page open in Brave",'
                '"detected_issue":null,'
                '"explanation":"The Subscribe button is highlighted below the video.",'
                '"suggested_solution":"Click the highlighted Subscribe button.",'
                '"proposed_actions":["Click Subscribe"],'
                '"annotations":[{"kind":"circle","x":420,"y":640,"width":110,"height":48,"label":"Subscribe button","color":"#10b981"},'
                '{"kind":"arrow","from_x":520,"from_y":740,"x":440,"y":655,"width":40,"height":40,"label":"Click here"}],'
                '"confidence":0.93,"insufficient_evidence":false,"uncertainty_reason":null}'
            )
        }
    }

    with patch("packages.context_reasoning.vision_adapter.httpx.Client") as mock_http:
        inst = mock_http.return_value.__enter__.return_value
        inst.post.return_value.raise_for_status = lambda: None
        inst.post.return_value.json.return_value = mock_ollama_payload

        res = client.post(
            "/api/v1/assistant/turn",
            json={
                "session_id": sid,
                "user_text": "where is the subscribe button?",
                "screenshot_base64": jpeg_b64,
                "screenshot_mime_type": "image/jpeg",
                "screenshot_consent_granted": True,
                "active_application": {
                    "app_name": "Brave Browser",
                    "window_title": "YouTube - Brave",
                    "app_type": "browser",
                },
            },
        )

    assert res.status_code == 200
    data = res.json()["data"]
    assert data["intent"] == "screen_help"
    assert data["annotations"] == []
    assert "Subscribe" in data["reply"]


def test_assistant_turn_chat_uses_hybrid_router_with_local_fallback(monkeypatch):
    monkeypatch.setenv("MOCK_MODE", "false")
    monkeypatch.setenv("OLLAMA_MODEL", "qwen2.5vl:3b")
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)

    sid = _create_session()
    with patch(
        "packages.context_reasoning.llm_adapter.OllamaLLMClient.complete",
        return_value="Binary search runs in O(log n) time.",
    ):
        res = client.post(
            "/api/v1/assistant/turn",
            json={"session_id": sid, "user_text": "explain binary search quickly"},
        )

    assert res.status_code == 200
    data = res.json()["data"]
    assert data["intent"] == "chat"
    assert "O(log n)" in data["reply"]
    assert data["provider_used"] == "local_ollama"


def test_parse_assistant_intent_third_party_apps_and_workflows():
    obs = parse_assistant_intent("open obs studio")
    assert obs is not None
    assert obs["intent"] == "launch_app"
    assert obs["desktop_action"]["app"] == "obs studio"
    assert obs["agent_steps"] == [{"type": "launch_app", "app": "obs studio", "label": "Obs Studio"}]

    compound = parse_assistant_intent("open libreoffice writer and write hello world")
    assert compound is not None
    assert compound["intent"] == "agent_workflow"
    assert [s["type"] for s in compound["agent_steps"]] == ["launch_app", "wait", "type_text"]
    assert compound["agent_steps"][2]["text"] == "hello world"

    click_cmd = parse_assistant_intent("click Export button in gimp")
    assert click_cmd is not None
    assert click_cmd["intent"] == "agent_workflow"
    assert click_cmd["agent_steps"][-1] == {"type": "click_control", "label": "Export", "app": "gimp"}

    hotkey_cmd = parse_assistant_intent("press ctrl+s in vs code")
    assert hotkey_cmd is not None
    assert hotkey_cmd["agent_steps"][-1] == {"type": "hotkey", "shortcut": "ctrl+s"}


def test_assistant_turn_reads_third_party_app_context_and_extracts_agent_steps(monkeypatch):
    monkeypatch.setenv("MOCK_MODE", "false")
    monkeypatch.setenv("OLLAMA_MODEL", "qwen2.5vl:3b")
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)

    sid = _create_session()
    llm_reply = (
        'I can see "Save Draft" in LibreOffice Writer. Saving your document now.\n'
        '<AGENT_STEPS>[{"type":"focus_app","app":"libreoffice"},{"type":"click_control","label":"Save Draft","app":"libreoffice"}]</AGENT_STEPS>'
    )
    with patch(
        "packages.context_reasoning.llm_adapter.OllamaLLMClient.complete",
        return_value=llm_reply,
    ) as mock_complete:
        res = client.post(
            "/api/v1/assistant/turn",
            json={
                "session_id": sid,
                "user_text": "read libreoffice and save the draft",
                "app_context": {
                    "app_name": "LibreOffice Writer",
                    "window_title": "notes.odt - LibreOffice Writer",
                    "app_type": "document",
                    "visible_text": "Quarterly notes ready to save.",
                    "controls": [
                        {"role": "push button", "label": "Save Draft", "x": 120, "y": 80, "width": 90, "height": 32}
                    ],
                },
            },
        )

    assert res.status_code == 200
    data = res.json()["data"]
    assert data["intent"] == "agent_workflow"
    assert "<AGENT_STEPS>" not in data["reply"]
    assert "Saving your document now." in data["reply"]
    assert data["agent_steps"] == [
        {"type": "focus_app", "app": "libreoffice"},
        {"type": "click_control", "label": "Save Draft", "app": "libreoffice"},
    ]
    called_prompt = mock_complete.call_args[0][0]
    assert "Quarterly notes ready to save." in called_prompt
    assert "Save Draft" in called_prompt


def test_assistant_turn_strips_malformed_and_invisible_control_markup(monkeypatch):
    monkeypatch.setenv("MOCK_MODE", "false")
    monkeypatch.setenv("OLLAMA_MODEL", "qwen2.5vl:3b")
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)

    sid = _create_session()
    llm_reply = (
        "Opening Brave for you.\n"
        '<AGENT_STEPS\u200b>[{"type":"launch_app","app":"Brave"}]</AGENT_STEPS\u200b>\n'
        "<AGENT_STEPS>not valid json</AGENT_STEPS>"
    )
    with patch(
        "packages.context_reasoning.llm_adapter.OllamaLLMClient.complete",
        return_value=llm_reply,
    ):
        res = client.post(
            "/api/v1/assistant/turn",
            json={"session_id": sid, "user_text": "prepare my workspace layout please"},
        )

    assert res.status_code == 200
    data = res.json()["data"]
    assert "AGENT_STEPS" not in data["reply"]
    assert "not valid json" not in data["reply"]
    assert data["reply"] == "Opening Brave for you."
    assert data["agent_steps"] == [{"type": "launch_app", "app": "Brave"}]


def test_assistant_turn_removes_unclosed_control_block(monkeypatch):
    monkeypatch.setenv("MOCK_MODE", "false")
    monkeypatch.setenv("OLLAMA_MODEL", "qwen2.5vl:3b")
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)

    sid = _create_session()
    llm_reply = 'Sure thing.\n<AGENT_STEPS>[{"type":"focus_app","app":"brave"}]'
    with patch(
        "packages.context_reasoning.llm_adapter.OllamaLLMClient.complete",
        return_value=llm_reply,
    ):
        res = client.post(
            "/api/v1/assistant/turn",
            json={"session_id": sid, "user_text": "focus brave"},
        )

    assert res.status_code == 200
    data = res.json()["data"]
    assert data["reply"] == "Sure thing."
    assert "AGENT_STEPS" not in data["reply"]
    assert data["agent_steps"] == [{"type": "focus_app", "app": "brave"}]


def test_polish_vision_explanation_answers_visibility_questions_directly():
    assert _polish_vision_explanation(
        "The user is asking if the assistant can see their screen.",
        "Brave is open to YouTube.",
        "can you see the screen?",
    ) == "Yes, I can see your screen. Brave is open to YouTube."
    assert _polish_vision_explanation(
        "Yes, I can see your screen. It shows a terminal.",
        "A terminal is visible.",
        "can you see the screen?",
    ) == "Yes, I can see your screen. It shows a terminal."
    assert _polish_vision_explanation(
        "The user is asking where Save is.",
        "The Save button is top-left.",
        "where is save?",
    ) == "The Save button is top-left."


def test_parse_assistant_intent_files_folders_and_third_party_apps():
    open_dir = parse_assistant_intent("open sdk-9 folder")
    assert open_dir is not None
    assert open_dir["intent"] == "file_operation"
    assert open_dir["file_action"] == {"type": "open_path", "path_query": "sdk-9"}

    mk_dir = parse_assistant_intent("create folder demo_notes in Desktop")
    assert mk_dir is not None
    assert mk_dir["file_action"] == {
        "type": "create_folder",
        "path_query": "demo_notes",
        "parent_dir": "Desktop",
    }

    mk_file = parse_assistant_intent("create file hello.txt and write welcome")
    assert mk_file is not None
    assert mk_file["file_action"] == {
        "type": "create_file",
        "path_query": "hello.txt",
        "parent_dir": None,
        "content": "welcome",
    }

    write_file = parse_assistant_intent("write hello world in notes.txt")
    assert write_file is not None
    assert write_file["file_action"]["type"] == "write_file"
    assert write_file["file_action"]["path_query"] == "notes.txt"
    assert write_file["file_action"]["content"] == "hello world"

    edit_file = parse_assistant_intent("edit notes.txt to say updated hello")
    assert edit_file is not None
    assert edit_file["file_action"]["type"] == "write_file"
    assert edit_file["file_action"]["path_query"] == "notes.txt"
    assert edit_file["file_action"]["content"] == "updated hello"
    assert edit_file["file_action"]["append"] is False

    del_file = parse_assistant_intent("delete file notes.txt")
    assert del_file is not None
    assert del_file["intent"] == "file_delete_request"
    assert del_file["file_action"]["type"] == "delete_path"
    assert del_file["file_action"]["path_query"] == "notes.txt"

    # Third-party app workflow remains intact alongside file intents
    app_cmd = parse_assistant_intent("open antigravity and type hello")
    assert app_cmd is not None
    assert app_cmd["intent"] == "agent_workflow"
    assert app_cmd["agent_steps"] == [
        {"type": "launch_app", "app": "antigravity", "label": "Antigravity"},
        {"type": "wait", "ms": 800},
        {"type": "type_text", "text": "hello"},
    ]

    c_program = parse_assistant_intent(
        "open antigravity IDE and write hello world c program and execute it"
    )
    assert c_program is not None
    assert c_program["intent"] == "code_task"
    assert c_program["code_task"] == {"kind": "hello_world_c", "app": "antigravity", "target_dir": "desktop"}
    assert "hello_world.c" in c_program["reply"]

    # "open browser" maps cleanly to brave
    browser_open = parse_assistant_intent("open browser")
    assert browser_open is not None
    assert browser_open["desktop_action"]["app"] == "brave"


def test_hello_world_c_task_is_returned_as_a_fast_local_intent():
    sid = _create_session()
    res = client.post(
        "/api/v1/assistant/turn",
        json={
            "session_id": sid,
            "user_text": "open antigravity IDE and write hello world c program and execute it",
        },
    )

    assert res.status_code == 200
    data = res.json()["data"]
    assert data["intent"] == "code_task"
    assert data["code_task"] == {"kind": "hello_world_c", "app": "antigravity", "target_dir": "desktop"}
    assert data["provider_used"] == "local_intent"


def test_non_visual_chat_is_not_hijacked_when_screenshot_attached():
    import base64

    sid = _create_session()
    fake_jpeg_b64 = base64.b64encode(b"\xff\xd8\xff\xe0testjpegpayload").decode("ascii")
    res = client.post(
        "/api/v1/assistant/turn",
        json={
            "session_id": sid,
            "user_text": "hello, how are you doing today?",
            "screenshot_base64": fake_jpeg_b64,
            "screenshot_mime_type": "image/jpeg",
            "screenshot_consent_granted": True,
        },
    )

    assert res.status_code == 200
    data = res.json()["data"]
    assert data["intent"] == "chat"
    assert data["provider_used"] != "qwen2.5vl:3b"


def test_extract_code_task_from_llm_reply():
    from backend.services.assistant_service import _extract_code_task_from_reply

    raw = (
        "Writing a Fibonacci script in Python and running it now.\n"
        '<CODE_TASK>{"language":"python","filename":"fib.py","app":"antigravity ide",'
        '"target_dir":"desktop","run":true,"code":"print(sum(range(5)))"}</CODE_TASK>'
    )
    visible, task = _extract_code_task_from_reply(raw)
    assert "Fibonacci" in visible
    assert task == {
        "kind": "execute_code",
        "app": "antigravity ide",
        "language": "python",
        "filename": "fib.py",
        "code": "print(sum(range(5)))",
        "target_dir": "desktop",
        "run": True,
    }


def test_code_task_without_an_app_lets_the_desktop_choose_the_ide():
    from backend.services.assistant_service import _extract_code_task_from_reply

    raw = (
        "Running it now.\n"
        '<CODE_TASK>{"language":"c","filename":"hello.c",'
        '"code":"int main(void){return 0;}"}</CODE_TASK>'
    )
    _, task = _extract_code_task_from_reply(raw)
    assert task is not None
    assert task["app"] == ""
    assert task["filename"] == "hello.c"


def test_agent_steps_accept_universal_desktop_actions():
    from backend.services.assistant_service import _sanitize_agent_steps

    steps = _sanitize_agent_steps(
        [
            {"type": "app_action", "app": "Files", "action": "open_terminal", "params": {"cwd": "/tmp"}},
            {"type": "app_action", "app": "Files", "action": "set_cwd", "params": {"path": "/tmp"}},
            {"type": "app_action", "app": "Files", "action": "read_output", "params": {}},
            {"type": "app_action", "app": "VLC", "action": "media_control", "params": {"command": "play"}},
            {"type": "file_operation", "operation": {"type": "create_file", "pathQuery": "a.txt"}},
            {"type": "switch_app", "from": "Files", "app": "Editor"},
            {"type": "run_command", "command": "ls"},
            {"type": "app_action", "app": "Files", "action": "delete_everything", "params": {}},
            {"type": "run_command", "command": ""},
        ]
    )

    assert [step["action"] for step in steps if step["type"] == "app_action"] == [
        "open_terminal",
        "set_cwd",
        "read_output",
        "media_control",
    ]
    assert [step["type"] for step in steps] == [
        "app_action",
        "app_action",
        "app_action",
        "app_action",
        "file_operation",
        "switch_app",
        "run_command",
    ]
    file_step = next(step for step in steps if step["type"] == "file_operation")
    assert file_step["operation"] == {"type": "create_file", "pathQuery": "a.txt"}


def test_assistant_turn_locates_control_instantly_via_atspi_without_vision_timeout():
    sid = _create_session()
    res = client.post(
        "/api/v1/assistant/turn",
        json={
            "session_id": sid,
            "user_text": "locate home folder in my window",
            "app_context": {
                "app_name": "Files",
                "window_title": "Home",
                "app_type": "other",
                "screen_width": 1920,
                "screen_height": 1080,
                "controls": [
                    {"role": "push button", "label": "Recent", "x": 40, "y": 120, "width": 140, "height": 36},
                    {"role": "push button", "label": "Home", "x": 40, "y": 168, "width": 140, "height": 36},
                ],
            },
        },
    )
    assert res.status_code == 200
    data = res.json()["data"]
    assert data["intent"] == "locate_on_screen"
    assert data["provider_used"] == "atspi_locator"
    assert data["annotations"] == []
    assert "Home" in data["reply"]


def test_parse_assistant_intent_understands_casual_spoken_fillers():
    intent = parse_assistant_intent("Hey Tony, um could you please pull up youtube in brave?")
    assert intent is not None
    assert intent["intent"] == "open_url"
    assert intent["desktop_action"]["app"] == "brave"
    assert "youtube.com" in intent["desktop_action"]["url"]


def test_assistant_tracks_pending_clarifying_question_across_turns(monkeypatch):
    from types import SimpleNamespace
    from unittest.mock import MagicMock
    from backend.services.assistant_service import AssistantService

    svc = AssistantService()
    sid = _create_session()
    captured_prompts = []

    fake_router = MagicMock()

    def _complete(prompt, **_kwargs):
        captured_prompts.append(prompt)
        if len(captured_prompts) == 1:
            return SimpleNamespace(
                content="Sure — which folder should I save your script in, Desktop or Documents?",
                provider_used="ollama",
                model_name="qwen2.5vl:3b",
                route_reason="local",
            )
        return SimpleNamespace(
            content='Creating app.py in Desktop now. <FILE_ACTION>{"type":"create_file","path_query":"app.py","parent_dir":"desktop","content":"print(1)"}</FILE_ACTION>',
            provider_used="ollama",
            model_name="qwen2.5vl:3b",
            route_reason="local",
        )

    fake_router.complete_with_metadata.side_effect = _complete
    svc._build_llm_router = MagicMock(return_value=fake_router)  # type: ignore[method-assign]

    from uuid import UUID
    turn1 = svc.handle_turn(session_id=UUID(sid), user_text="hey can you create a python script for me")
    assert "?" in turn1["reply"]

    turn2 = svc.handle_turn(session_id=UUID(sid), user_text="desktop please")
    assert turn2["intent"] == "file_operation"
    assert turn2["file_action"]["parent_dir"] == "desktop"
    assert "Continuing active task" in captured_prompts[1]


def test_assistant_general_question_drops_unrelated_pending_folder_task():
    from types import SimpleNamespace
    from unittest.mock import MagicMock
    from uuid import UUID
    from backend.services.assistant_service import AssistantService

    svc = AssistantService()
    sid = _create_session()
    captured_prompts = []

    fake_router = MagicMock()

    def _complete(prompt, **_kwargs):
        captured_prompts.append(prompt)
        if len(captured_prompts) == 1:
            return SimpleNamespace(
                content="Sure, should I create a folder called 'permanent' on your Desktop?",
                provider_used="ollama",
                model_name="qwen2.5vl:3b",
                route_reason="local",
            )
        return SimpleNamespace(
            content="Matter is anything that has mass and takes up space.",
            provider_used="ollama",
            model_name="qwen2.5vl:3b",
            route_reason="local",
        )

    fake_router.complete_with_metadata.side_effect = _complete
    svc._build_llm_router = MagicMock(return_value=fake_router)  # type: ignore[method-assign]

    svc.handle_turn(session_id=UUID(sid), user_text="hey can you help me set up a permanent workspace folder")
    turn2 = svc.handle_turn(session_id=UUID(sid), user_text="What is matter?")

    assert len(captured_prompts) == 2
    assert turn2["intent"] == "chat"
    assert "mass" in turn2["reply"].lower()
    assert "Continuing active task" not in captured_prompts[1]
    assert "permanent" not in captured_prompts[1].lower()


def test_screen_observation_phrases_route_to_vision_analysis():
    from backend.services.assistant_service import AssistantService, needs_visual_context
    from uuid import UUID

    for phrase in (
        "what i am seeing",
        "what am i seeing",
        "what do you see",
        "can you see my screen",
        "describe this window",
        "whats inside the screen",
        "tell me about the current screen",
    ):
        assert needs_visual_context(phrase) is True

    svc = AssistantService()
    sid = _create_session()
    res = svc.handle_turn(
        session_id=UUID(sid),
        user_text="what i am seeing",
        screenshot_consent_granted=True,
        screenshot_bytes=None,
    )
    assert res["intent"] == "screen_help"
    assert res["route_reason"] == "screen_frame_unavailable"


def test_polish_vision_expands_generic_visibility_placeholder():
    from backend.services.assistant_service import _polish_vision_explanation

    polished = _polish_vision_explanation(
        "The screen is visible.",
        "You have a terminal open running npm run desktop:start on Ubuntu.",
        "can u see the screen",
        insufficient_evidence=False,
    )
    assert "yes, i can see your screen" in polished.lower()
    assert "terminal" in polished.lower()


def test_sight_question_with_atspi_text_requires_screenshot_frame():
    from backend.services.assistant_service import AssistantService, _polish_vision_explanation
    from uuid import UUID

    svc = AssistantService()
    sid = _create_session()
    res = svc.handle_turn(
        session_id=UUID(sid),
        user_text="canu see the screen?",
        screenshot_consent_granted=True,
        screenshot_bytes=None,
        visible_text="Brave Browser - YouTube",
    )
    assert res["intent"] == "screen_help"
    assert res["route_reason"] == "screen_frame_unavailable"

    polished = _polish_vision_explanation(
        "You can see the screen, but the screen is not visible in the screenshot.",
        "The screen is not visible in the screenshot.",
        "can u see the screen",
        insufficient_evidence=True,
    )
    assert "yes, i can see" not in polished.lower()


def test_strip_delimiters_play_media_and_copy_story_to_text_editor():
    from backend.services.assistant_service import (
        AssistantService,
        _strip_control_markup,
        parse_assistant_intent,
    )
    from uuid import UUID

    cleaned = _strip_control_markup("Opening YouTube in Brave. <<<END_UNTRUSTED_HISTORY>>>")
    assert "UNTRUSTED" not in cleaned
    assert cleaned == "Opening YouTube in Brave."

    play_intent = parse_assistant_intent("play jaane na tu song")
    assert play_intent is not None
    assert play_intent["intent"] == "open_url"
    assert play_intent["desktop_action"]["app"] == "brave"
    assert "youtube.com/results?search_query=jaane+na+tu+song" in play_intent["desktop_action"]["url"]

    svc = AssistantService()
    sid = _create_session()
    res = svc.handle_turn(
        session_id=UUID(sid),
        user_text="its good copy the story and paste it in text editor",
        conversation_history=[
            {"role": "user", "content": "tell me a short story"},
            {"role": "assistant", "content": "Once upon a time, a curious coder built an AI companion."},
        ],
    )
    assert res["intent"] == "agent_workflow"
    assert res["code_task"] is None
    assert res["agent_steps"][0]["operation"]["type"] == "create_file"
    assert res["agent_steps"][0]["operation"]["pathQuery"] == "story.txt"
    assert "curious coder" in res["agent_steps"][0]["operation"]["content"]
    assert res["agent_steps"][1]["operation"]["type"] == "open_with_default"


def test_generative_write_request_does_not_literal_type_and_asks_existing_vs_new_app():
    from types import SimpleNamespace
    from unittest.mock import MagicMock
    from uuid import UUID
    from backend.services.assistant_service import AssistantService, parse_assistant_intent

    # Must NEVER type the prompt string literally when asked to generate a story
    assert parse_assistant_intent("write a simple 20 line dog story in text editor") is None
    assert parse_assistant_intent("in text editor write a short poem about rain") is None

    # Literal typing still works fast
    lit = parse_assistant_intent('write "hello world" in text editor')
    assert lit is not None
    assert lit["agent_steps"][2]["text"] == "hello world"

    svc = AssistantService()
    sid = _create_session()

    captured = []
    fake_router = MagicMock()

    def _complete(prompt, **kwargs):
        captured.append((prompt, kwargs.get("complexity_override")))
        return SimpleNamespace(
            content=(
                "Writing your 20-line dog story in Text Editor now. "
                '<AGENT_STEPS>[{"type":"focus_app","app":"text editor"},'
                '{"type":"wait","ms":300},'
                '{"type":"type_text","text":"Line 1: Barnaby wagged his tail."}]</AGENT_STEPS>'
            ),
            provider_used="cloud_api",
            model_name="gemini-2.5-flash",
            route_reason="complex_cloud_first",
        )

    fake_router.complete_with_metadata.side_effect = _complete
    svc._build_llm_router = MagicMock(return_value=fake_router)  # type: ignore[method-assign]

    # Step 1: open text editor
    opened = svc.handle_turn(session_id=UUID(sid), user_text="open text editor")
    assert opened["intent"] == "launch_app"

    # Step 2: write a 20-line story -> should ask whether to reuse open Text Editor or open a new one
    ask = svc.handle_turn(
        session_id=UUID(sid),
        user_text="write a simple 20 line dog story in text editor",
        available_applications=[
            {
                "id": "org.gnome.TextEditor.desktop",
                "display_name": "Text Editor",
                "status": "running",
                "capabilities": ["launch", "focus", "write"],
                "recent_interactions": ["Opened Text Editor"],
            }
        ],
    )
    assert ask["route_reason"] == "open_app_reuse_clarification"
    assert "already open" in ask["reply"].lower()
    assert "?" in ask["reply"]

    # Step 3: choose existing open window -> complex routing + focus_app directive
    done = svc.handle_turn(session_id=UUID(sid), user_text="work on the opened text editor")
    assert len(captured) == 1
    assert captured[0][1] == "complex"
    assert "ALREADY-OPEN" in captured[0][0]
    assert done["agent_steps"][0]["type"] == "focus_app"


def test_extract_agent_steps_recovers_bare_and_truncated_step_json():
    from backend.services.assistant_service import _extract_agent_steps_from_reply

    raw = (
        '{"type":"focus_app","app":"text editor"},{"type":"wait","ms":350},'
        '{"type":"type_text","text":"Once upon a time, Max found a bone.'
    )
    visible, steps = _extract_agent_steps_from_reply(raw)
    assert visible == ""
    assert len(steps) == 3
    assert steps[0] == {"type": "focus_app", "app": "text editor"}
    assert steps[1] == {"type": "wait", "ms": 350}
    assert steps[2] == {"type": "type_text", "text": "Once upon a time, Max found a bone."}


def test_open_new_tab_and_close_any_application_intents():
    from uuid import UUID
    from backend.services.assistant_service import AssistantService, parse_assistant_intent

    # "open new tab" must open a real tab (Ctrl+T), NEVER search Google for "new tab"
    for phrase in (
        "open new tab",
        "open a new tab",
        "can you open a new tab",
        "new tab",
    ):
        parsed = parse_assistant_intent(phrase)
        assert parsed is not None
        assert parsed["intent"] == "new_tab"
        assert parsed["desktop_action"] is None
        assert parsed["agent_steps"] == [
            {"type": "focus_app", "app": "brave"},
            {"type": "wait", "ms": 200},
            {"type": "hotkey", "shortcut": "Ctrl+T"},
        ]

    in_chrome = parse_assistant_intent("open a new tab in chrome")
    assert in_chrome is not None
    assert in_chrome["intent"] == "new_tab"
    assert in_chrome["agent_steps"][0] == {"type": "focus_app", "app": "chrome"}
    assert in_chrome["agent_steps"][-1] == {"type": "hotkey", "shortcut": "Ctrl+T"}

    in_brave = parse_assistant_intent("open new tab in brave")
    assert in_brave is not None
    assert in_brave["intent"] == "new_tab"
    assert in_brave["agent_steps"][0] == {"type": "focus_app", "app": "brave"}

    # Closing any app with natural spoken articles/adjectives/suffixes must resolve to close_app
    for phrase, expected_app in (
        ("close the text editor", "text editor"),
        ("close the opened text editor", "text editor"),
        ("close my currently open text editor window", "text editor"),
        ("please close the text editor app", "text editor"),
        ("can you close vs code", "vscode"),
        ("shut down the terminal", "terminal"),
        ("close the calculator", "calculator"),
        ("close libreoffice writer", "libreoffice writer"),
    ):
        closed = parse_assistant_intent(phrase)
        assert closed is not None
        assert closed["intent"] == "close_app"
        assert closed["desktop_action"]["type"] == "close_app"
        assert closed["desktop_action"]["app"] == expected_app
        assert closed["agent_steps"] == [{"type": "close_app", "app": expected_app}]

    # Context-aware "open new tab" & generic "close the app" via AssistantService.handle_turn
    svc = AssistantService()
    sid = _create_session()

    firefox_tab = svc.handle_turn(
        session_id=UUID(sid),
        user_text="open new tab",
        available_applications=[
            {
                "id": "firefox.desktop",
                "display_name": "Firefox",
                "status": "running",
                "capabilities": ["launch", "focus"],
            }
        ],
    )
    assert firefox_tab["intent"] == "new_tab"
    assert firefox_tab["agent_steps"][0] == {"type": "focus_app", "app": "firefox"}
    assert firefox_tab["agent_steps"][-1] == {"type": "hotkey", "shortcut": "Ctrl+T"}

    no_browser_tab = svc.handle_turn(
        session_id=UUID(sid),
        user_text="open new tab",
        available_applications=[
            {
                "id": "org.gnome.TextEditor.desktop",
                "display_name": "Text Editor",
                "status": "running",
                "capabilities": ["launch", "focus"],
            }
        ],
    )
    assert no_browser_tab["intent"] == "new_tab"
    assert no_browser_tab["agent_steps"] == [{"type": "launch_app", "app": "brave", "label": "Brave"}]

    generic_close = svc.handle_turn(
        session_id=UUID(sid),
        user_text="close the app",
        available_applications=[
            {
                "id": "org.gnome.TextEditor.desktop",
                "display_name": "Text Editor",
                "status": "active",
                "capabilities": ["launch", "focus", "close"],
            }
        ],
    )
    assert generic_close["intent"] == "close_app"
    assert generic_close["agent_steps"] == [{"type": "close_app", "app": "text editor"}]


def test_open_browser_and_search_and_general_info_qa():
    from types import SimpleNamespace
    from unittest.mock import MagicMock
    from uuid import UUID
    from backend.services.assistant_service import AssistantService, parse_assistant_intent

    compound = parse_assistant_intent("open brave and search gta6 mission1")
    assert compound is not None
    assert compound["intent"] == "open_url"
    assert compound["desktop_action"]["app"] == "brave"
    assert compound["desktop_action"]["url"] == "https://www.google.com/search?q=gta6+mission1"

    direct_search = parse_assistant_intent("search gta6 mission1")
    assert direct_search is not None
    assert direct_search["intent"] == "open_url"
    assert direct_search["desktop_action"]["url"] == "https://www.google.com/search?q=gta6+mission1"

    play_yt = parse_assistant_intent("open brave and play lofi beats")
    assert play_yt is not None
    assert play_yt["intent"] == "open_url"
    assert play_yt["desktop_action"]["app"] == "brave"
    assert "youtube.com/results?search_query=lofi+beats" in play_yt["desktop_action"]["url"]

    # Standalone "play <song>" still routes to YouTube rather than Google
    standalone_play = parse_assistant_intent("play jaane na tu song")
    assert standalone_play is not None
    assert "youtube.com/results?search_query=jaane+na+tu+song" in standalone_play["desktop_action"]["url"]

    # "genral finormation about gta 6" after a search turn drops old mission search context
    svc = AssistantService()
    sid = _create_session()
    captured_prompts = []
    fake_router = MagicMock()

    def _complete(prompt, **_kwargs):
        captured_prompts.append(prompt)
        return SimpleNamespace(
            content="Grand Theft Auto VI is set in the state of Leonida, inspired by Florida.",
            provider_used="cloud_api",
            model_name="gemini-3.5-flash-lite",
            route_reason="simple_qa",
        )

    fake_router.complete_with_metadata.side_effect = _complete
    svc._build_llm_router = MagicMock(return_value=fake_router)  # type: ignore[method-assign]

    svc.handle_turn(session_id=UUID(sid), user_text="open brave and search gta6 mission1")
    info_turn = svc.handle_turn(session_id=UUID(sid), user_text="genral finormation about gta 6")
    assert info_turn["intent"] == "chat"
    assert "Leonida" in info_turn["reply"]
    assert len(captured_prompts) == 1
    assert "gta6 mission1" not in captured_prompts[0]

    # Typo site URLs like "open youtbe in brave" resolve cleanly to YouTube instead of searching "youtbe"
    for phrase in ("open youtbe in brave", "open youtbe", "open googel in breave"):
        site_res = parse_assistant_intent(phrase)
        assert site_res is not None
        assert site_res["intent"] == "open_url"
        assert "search?q=" not in site_res["desktop_action"]["url"]
    assert parse_assistant_intent("open youtbe in brave")["desktop_action"]["url"] == "https://www.youtube.com"


def test_gemini_api_key_used_more_often_for_complex_and_online_tasks(monkeypatch):
    from unittest.mock import patch
    from packages.context_reasoning.llm_adapter import (
        CloudLLMClient,
        HybridLLMRouter,
        OllamaLLMClient,
        classify_query_complexity,
    )

    for complex_query in (
        "genral finormation about gta 6",
        "create a python backup script for desktop",
        "compare sqlite and postgres performance",
        "can u see my screen",
        "how do i set up a systemd timer on ubuntu linux today",
    ):
        complexity, _ = classify_query_complexity(query=complex_query)
        assert complexity == "complex", f"Expected complex for: {complex_query}"

    assert classify_query_complexity(query="explain binary search quickly")[0] == "normal"
    assert classify_query_complexity(query="hello")[0] == "normal"

    monkeypatch.setenv("MOCK_MODE", "false")
    monkeypatch.setenv("OFFLINE_MODE", "false")
    monkeypatch.setenv("CLOUD_PROVIDER", "gemini")
    monkeypatch.setenv("CLOUD_MODEL", "gemini-3.5-flash-lite")
    monkeypatch.setenv("GEMINI_API_KEY", "AIza-test-gemini-key")
    monkeypatch.setenv("CLOUD_FIRST_WHEN_KEY_PRESENT", "true")

    router = HybridLLMRouter(
        ollama_client=OllamaLLMClient(model_name="qwen2.5vl:3b"),
        cloud_client=CloudLLMClient(provider="gemini", model_name="gemini-3.5-flash-lite", gemini_api_key="AIza-test-gemini-key"),
        mock_mode=False,
        is_online=True,
    )

    with (
        patch.object(CloudLLMClient, "complete", return_value="Gemini response") as mock_cloud,
        patch.object(OllamaLLMClient, "complete", return_value="Ollama response") as mock_ollama,
    ):
        complex_out = router.complete_with_metadata("Compare sqlite and postgres")
        short_out = router.complete_with_metadata("explain binary search quickly")
        greeting_out = router.complete_with_metadata("hello")

    assert complex_out.provider_used == "cloud_api"
    assert complex_out.model_name == "gemini-3.5-flash-lite"
    assert short_out.provider_used == "cloud_api"
    assert greeting_out.provider_used == "local_ollama"
    assert mock_cloud.call_count == 2
    assert mock_ollama.call_count == 1

    # Offline automatic fallback still uses local Ollama cleanly
    offline_router = HybridLLMRouter(
        ollama_client=OllamaLLMClient(model_name="qwen2.5vl:3b"),
        cloud_client=CloudLLMClient(provider="gemini", model_name="gemini-3.5-flash-lite", gemini_api_key="AIza-test-gemini-key"),
        mock_mode=False,
        is_online=False,
    )
    with patch.object(OllamaLLMClient, "complete", return_value="Offline local answer"):
        offline_out = offline_router.complete_with_metadata("Compare sqlite and postgres")
    assert offline_out.provider_used == "offline_fallback_local"
    assert offline_out.content == "Offline local answer"








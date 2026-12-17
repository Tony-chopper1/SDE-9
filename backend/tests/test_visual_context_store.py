import time

from backend.services.visual_context_store import VisualContextStore


def test_observations_are_session_scoped_and_revocable(tmp_path):
    store = VisualContextStore(str(tmp_path / "visual.sqlite3"), retention_days=1)
    observed_at = time.time()
    store.record(
        session_id="session-one",
        observed_at=observed_at,
        application="Code",
        window_title="main.py",
        activity="Editing a Python file",
        detected_issue=None,
        confidence=0.8,
    )
    store.record(
        session_id="session-two",
        observed_at=observed_at + 1,
        application="Browser",
        window_title="Docs",
        activity="Reading documentation",
        detected_issue=None,
        confidence=0.9,
    )

    assert [row["application"] for row in store.get_recent("session-one")] == ["Code"]
    assert store.history_turns("session-one")[0]["role"] == "assistant"

    store.delete_session("session-one")
    assert store.get_recent("session-one") == []
    assert [row["application"] for row in store.get_recent("session-two")] == ["Browser"]


def test_zero_retention_disables_and_clears_observations(tmp_path):
    path = tmp_path / "visual.sqlite3"
    store = VisualContextStore(str(path), retention_days=1)
    store.record(
        session_id="session-one",
        observed_at=time.time(),
        application="Code",
        window_title="main.py",
        activity="Editing",
        detected_issue=None,
        confidence=0.8,
    )

    disabled_store = VisualContextStore(str(path), retention_days=0)
    assert disabled_store.get_recent("session-one") == []
    assert VisualContextStore(str(path), retention_days=1).get_recent("session-one") == []

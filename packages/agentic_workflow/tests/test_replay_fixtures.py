"""
Week 4 (D25-27) Deterministic Replay Fixture Tests.

Loads all JSON replay fixtures from tests/fixtures/ and verifies that
WorkflowReplayRunner reproduces identical statuses, outputs, and audit trails.
"""

from __future__ import annotations

from pathlib import Path
import pytest

from packages.agentic_workflow import (
    AgentState,
    WorkflowReplayRunner,
    WorkflowStep,
    SafetyLevel,
    WorkflowPlan,
)

FIXTURES_DIR = Path(__file__).parent / "fixtures"


class TestDeterministicReplayFixtures:
    """Verify deterministic replay across normal and failure scenarios."""

    @pytest.mark.parametrize(
        "fixture_file",
        sorted(FIXTURES_DIR.glob("replay_*.json")),
        ids=lambda p: p.stem,
    )
    def test_replay_fixture_is_deterministic(self, fixture_file: Path):
        runner = WorkflowReplayRunner()
        fixture = runner.load_fixture(fixture_file)

        first = runner.replay(fixture)
        second = runner.replay(fixture)

        assert first.passed, f"Replay {first.fixture_id} failed: {first.mismatches}"
        assert second.passed, f"Second replay {second.fixture_id} failed: {second.mismatches}"
        assert first.step_statuses == second.step_statuses
        assert first.step_outputs == second.step_outputs
        assert first.real_execution_count == second.real_execution_count

    def test_record_plan_as_fixture_round_trip(self):
        runner = WorkflowReplayRunner()
        step = WorkflowStep(
            id="s-rec",
            step_number=1,
            description="Recorded calc",
            tool_name="calc.evaluate",
            parameters={"expression": "7 * 6"},
            safety_level=SafetyLevel.A,
            status="completed",
            result={"expression": "7 * 6", "result": 42.0},
        )
        plan = WorkflowPlan(
            session_id="sess-rec",
            goal="Round trip recording",
            steps=[step],
            status="COMPLETED",
        )
        fixture = runner.record_plan_as_fixture(
            fixture_id="recorded_round_trip",
            description="Recorded round-trip test",
            plan=plan,
            final_state=AgentState.IDLE,
            real_execution_count=1,
        )
        result = runner.replay(fixture)
        assert result.passed, f"Round-trip replay failed: {result.mismatches}"

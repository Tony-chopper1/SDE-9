"""
Canonical Policy Matrix for the Agentic Workflow Engine.

Codifies the tool x risk level x permission scope x approval-required matrix
and provides programmatic verification against :class:`ToolRegistry` and
:class:`MockToolExecutor`. Reuses existing domain models without duplication.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Dict, List, Optional

from packages.agentic_workflow.models import PermissionScope, SafetyLevel


@dataclass(frozen=True)
class PolicyMatrixEntry:
    """Single row in the canonical workflow tool policy matrix."""

    tool_name: str
    safety_level: SafetyLevel
    permission_scope: PermissionScope
    requires_approval: bool
    is_idempotent: bool
    allowed_in_mock: bool
    description: str


SAFETY_LEVEL_POLICY: Dict[SafetyLevel, Dict[str, Any]] = {
    SafetyLevel.A: {
        "name": "Informational",
        "requires_approval": False,
        "auto_execute": True,
        "audit_required": False,
        "summary": "Read-only inspection; zero side-effects.",
    },
    SafetyLevel.B: {
        "name": "Low Risk",
        "requires_approval": False,
        "auto_execute": True,
        "audit_required": True,
        "summary": "Minor writes or notifications; auto-approved with audit log.",
    },
    SafetyLevel.C: {
        "name": "Sensitive",
        "requires_approval": True,
        "auto_execute": False,
        "audit_required": True,
        "summary": "Modifies workspace or sensitive state; explicit human approval required.",
    },
    SafetyLevel.D: {
        "name": "Destructive",
        "requires_approval": True,
        "auto_execute": False,
        "audit_required": True,
        "summary": "Irreversible or high-impact action; explicit human approval required.",
    },
}


POLICY_MATRIX: Dict[str, PolicyMatrixEntry] = {
    "file.search": PolicyMatrixEntry(
        tool_name="file.search",
        safety_level=SafetyLevel.A,
        permission_scope=PermissionScope.READ_ONLY,
        requires_approval=False,
        is_idempotent=True,
        allowed_in_mock=True,
        description="Simulates directory scanning and file searching.",
    ),
    "calc.evaluate": PolicyMatrixEntry(
        tool_name="calc.evaluate",
        safety_level=SafetyLevel.A,
        permission_scope=PermissionScope.READ_ONLY,
        requires_approval=False,
        is_idempotent=True,
        allowed_in_mock=True,
        description="Safely evaluates basic arithmetic expressions.",
    ),
    "file.move": PolicyMatrixEntry(
        tool_name="file.move",
        safety_level=SafetyLevel.C,
        permission_scope=PermissionScope.WORKSPACE_WRITE,
        requires_approval=True,
        is_idempotent=False,
        allowed_in_mock=False,
        description="Moves or renames files within workspace (gated by human approval).",
    ),
}


def requires_human_approval(level: SafetyLevel) -> bool:
    """Return True if *level* requires explicit human approval before execution."""
    return bool(SAFETY_LEVEL_POLICY[level]["requires_approval"])


def verify_policy_matrix(
    registry: Any,
    executor: Optional[Any] = None,
) -> List[str]:
    """Verify that *registry* and *executor* strictly conform to :data:`POLICY_MATRIX`.

    Returns:
        A list of human-readable violation strings (empty when fully compliant).
    """
    violations: List[str] = []

    registered_names = set(registry.list_tools())
    matrix_names = set(POLICY_MATRIX.keys())

    for unknown_tool in sorted(registered_names - matrix_names):
        violations.append(
            f"Registered tool '{unknown_tool}' is missing from POLICY_MATRIX."
        )

    for tool_name, entry in sorted(POLICY_MATRIX.items()):
        expected_approval = requires_human_approval(entry.safety_level)
        if entry.requires_approval != expected_approval:
            violations.append(
                f"Policy mismatch for '{tool_name}': requires_approval={entry.requires_approval} "
                f"does not match SafetyLevel.{entry.safety_level.value} ({expected_approval})."
            )

        if not registry.is_registered(tool_name):
            violations.append(f"Policy tool '{tool_name}' is not registered in ToolRegistry.")
            continue

        spec = registry.get_spec(tool_name)
        if spec.safety_level != entry.safety_level:
            violations.append(
                f"SafetyLevel mismatch for '{tool_name}': registry={spec.safety_level}, "
                f"matrix={entry.safety_level}."
            )
        if spec.permission_scope != entry.permission_scope:
            violations.append(
                f"PermissionScope mismatch for '{tool_name}': registry={spec.permission_scope}, "
                f"matrix={entry.permission_scope}."
            )
        if spec.is_idempotent != entry.is_idempotent:
            violations.append(
                f"Idempotency mismatch for '{tool_name}': registry={spec.is_idempotent}, "
                f"matrix={entry.is_idempotent}."
            )

    if executor is not None:
        executor_tools = set(executor.get_registered_tools())
        expected_mock_tools = {
            name for name, entry in POLICY_MATRIX.items() if entry.allowed_in_mock
        }
        if executor_tools != expected_mock_tools:
            violations.append(
                f"MockToolExecutor tools {sorted(executor_tools)} do not match "
                f"allowed_in_mock matrix tools {sorted(expected_mock_tools)}."
            )

    return violations


def format_policy_matrix_markdown() -> str:
    """Render :data:`POLICY_MATRIX` as a GitHub-flavored Markdown table."""
    lines = [
        "| Tool Name | Risk Level | Permission Scope | Approval Required | Idempotent | Mock Executor |",
        "|---|:---:|---|:---:|:---:|:---:|",
    ]
    for entry in POLICY_MATRIX.values():
        approval_str = "**Yes**" if entry.requires_approval else "No"
        idem_str = "Yes" if entry.is_idempotent else "No"
        mock_str = "Yes" if entry.allowed_in_mock else "Gated (Registry Only)"
        lines.append(
            f"| `{entry.tool_name}` | `{entry.safety_level.value}` | "
            f"`{entry.permission_scope.value}` | {approval_str} | {idem_str} | {mock_str} |"
        )
    return "\n".join(lines)

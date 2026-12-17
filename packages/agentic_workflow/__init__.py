"""
Agentic Workflow & Tool Executor module.

Provides models, finite state machine, DAG dependency validation, allow-listed
tool registry, approval management, safe audit trails, and resilient mock execution for agentic tasks.
"""

from packages.agentic_workflow.approval import (
    ApprovalAlreadyDecidedError,
    ApprovalError,
    ApprovalExpiredError,
    ApprovalManager,
    ApprovalNotFoundError,
)
from packages.agentic_workflow.checkpoint import (
    CheckpointError,
    CheckpointNotFoundError,
    CheckpointStore,
    FileCheckpointStore,
    InMemoryCheckpointStore,
    WorkflowRecoveryManager,
)
from packages.agentic_workflow.mock_executor import (
    DEFAULT_TOOL_SPECS,
    ExecutionCancelledError,
    MockToolExecutor,
    ToolExecutionTimeoutError,
)
from packages.agentic_workflow.models import (
    ActionCategory,
    ActionPlan,
    AgentState,
    ApprovalRequest,
    ApprovalStatus,
    AuditEvent,
    ClarificationOption,
    ClarificationRequest,
    PermissionScope,
    PlanStatus,
    SafetyLevel,
    StepAuditEvent,
    ToolResult,
    ToolSpec,
    WorkflowCheckpoint,
    WorkflowPlan,
    WorkflowResult,
    WorkflowStep,
    highest_safety_level,
)
from packages.agentic_workflow.policy import (
    POLICY_MATRIX,
    SAFETY_LEVEL_POLICY,
    PolicyMatrixEntry,
    format_policy_matrix_markdown,
    requires_human_approval,
    verify_policy_matrix,
)
from packages.agentic_workflow.reasoning_bridge import (
    ReasoningBridgeResult,
    ReasoningWorkflowBridge,
)
from packages.agentic_workflow.replay import (
    ReplayVerificationResult,
    WorkflowReplayRunner,
)
from packages.agentic_workflow.registry import (
    PermissionDeniedError,
    ToolNotFoundError,
    ToolParameterError,
    ToolRegistry,
)
from packages.agentic_workflow.state_machine import (
    AgentStateMachine,
    InvalidTransitionError,
    StateTransitionRecord,
)
from packages.agentic_workflow.validator import (
    CircularDependencyError,
    MissingDependencyError,
    PlanValidationError,
    PlanValidator,
    PolicyViolationError,
)

__all__ = [
    # Models & Enums
    "ActionCategory",
    "ClarificationOption",
    "ClarificationRequest",
    "SafetyLevel",
    "AgentState",
    "PermissionScope",
    "ApprovalStatus",
    "PlanStatus",
    "WorkflowStep",
    "WorkflowPlan",
    "ActionPlan",
    "ToolSpec",
    "DEFAULT_TOOL_SPECS",
    "ApprovalRequest",
    "AuditEvent",
    "StepAuditEvent",
    "WorkflowCheckpoint",
    "WorkflowResult",
    "ToolResult",
    "highest_safety_level",
    # Checkpointing & Recovery
    "CheckpointStore",
    "InMemoryCheckpointStore",
    "FileCheckpointStore",
    "WorkflowRecoveryManager",
    "CheckpointError",
    "CheckpointNotFoundError",
    # State Machine
    "AgentStateMachine",
    "InvalidTransitionError",
    "StateTransitionRecord",
    # Validation & DAG
    "PlanValidator",
    "PlanValidationError",
    "CircularDependencyError",
    "MissingDependencyError",
    "PolicyViolationError",
    # Tool Registry & Permissions
    "ToolRegistry",
    "ToolNotFoundError",
    "ToolParameterError",
    "PermissionDeniedError",
    # Approval Manager
    "ApprovalManager",
    "ApprovalError",
    "ApprovalAlreadyDecidedError",
    "ApprovalNotFoundError",
    "ApprovalExpiredError",
    # Executor
    "MockToolExecutor",
    "ExecutionCancelledError",
    "ToolExecutionTimeoutError",
    # Reasoning Bridge
    "ReasoningWorkflowBridge",
    "ReasoningBridgeResult",
    # Policy Matrix
    "POLICY_MATRIX",
    "SAFETY_LEVEL_POLICY",
    "PolicyMatrixEntry",
    "requires_human_approval",
    "verify_policy_matrix",
    "format_policy_matrix_markdown",
    # Deterministic Replay
    "WorkflowReplayRunner",
    "ReplayVerificationResult",
]

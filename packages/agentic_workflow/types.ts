/**
 * TypeScript interfaces for the Agentic Workflow & Tool Executor module.
 *
 * Mirrors the Pydantic models defined in `packages/agentic_workflow/models.py`,
 * validator contracts, safe audit trails, and approval requests for frontend and API consumer parity.
 *
 * @module agentic_workflow/types
 */

// ---------------------------------------------------------------------------
// Enumerations
// ---------------------------------------------------------------------------

/**
 * Risk classification of a workflow action.
 *
 * | Level | Label       | Approval Required |
 * |-------|-------------|-------------------|
 * | A     | Informational | No – auto-approved |
 * | B     | Low Risk    | No – auto-approved, audit logged |
 * | C     | Sensitive   | Yes – explicit human approval |
 * | D     | Destructive | Yes – explicit human approval |
 */
export type SafetyLevel = "A" | "B" | "C" | "D";

/**
 * Finite states of the agentic decision loop.
 */
export type AgentState =
  | "IDLE"
  | "LISTENING"
  | "PLANNING"
  | "AWAITING_APPROVAL"
  | "EXECUTING"
  | "VERIFYING"
  | "RESPONDING"
  | "ERROR";

/**
 * Permission boundary required to invoke specific tools.
 */
export type PermissionScope =
  | "READ_ONLY"
  | "WORKSPACE_WRITE"
  | "SYSTEM_EXEC";

/**
 * Lifecycle status of a human-in-the-loop approval request.
 */
export type ApprovalStatus =
  | "PENDING"
  | "APPROVED"
  | "REJECTED"
  | "EXPIRED";

/**
 * Execution status of a workflow plan.
 */
export type PlanStatus =
  | "PENDING"
  | "PLANNING"
  | "AWAITING_APPROVAL"
  | "APPROVED"
  | "REJECTED"
  | "EXPIRED"
  | "EXECUTING"
  | "COMPLETED"
  | "FAILED"
  | "CANCELLED";

/**
 * Lifecycle status of an individual workflow step.
 */
export type StepStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "rejected"
  | "cancelled";

// ---------------------------------------------------------------------------
// Workflow Data Interfaces
// ---------------------------------------------------------------------------

/**
 * Safe audit event recording human-in-the-loop decisions.
 * Contains no sensitive arguments or parameters.
 */
export interface AuditEvent {
  /** Identifier of the workflow step associated with the decision (if any). */
  step_id?: string;
  /** Decision rendered ('APPROVED' | 'REJECTED' | 'EXPIRED' | 'RESUMED'). */
  decision: string;
  /** Optional human- or system-supplied rationale for the decision. */
  reason?: string;
  /** Unix timestamp (seconds) when the event occurred. */
  timestamp: number;
  /** Optional approval request ID. */
  request_id?: string;
  /** Optional plan ID. */
  plan_id?: string;
}

/**
 * Safe step-level audit record for progress tracking, recovery, and observability.
 * Contains no sensitive arguments or tool parameters.
 */
export interface StepAuditEvent {
  step_id: string;
  plan_id: string;
  tool_name: string;
  event_type: string;
  status: string;
  reason?: string;
  duration_ms?: number;
  idempotency_key?: string;
  step_index?: number;
  timestamp: number;
}

/**
 * A single discrete action within a {@link WorkflowPlan}.
 */
export interface WorkflowStep {
  /** Unique identifier for this step (UUID string). */
  id: string;
  /** 1-based ordering index within the plan. */
  step_number: number;
  /** Human-readable description of the action. */
  description: string;
  /** Dot-namespaced tool identifier (e.g. `"file.search"`). */
  tool_name: string;
  /** Key-value arguments forwarded to the tool executor. */
  parameters: Record<string, unknown>;
  /** Risk classification governing approval requirements. */
  safety_level: SafetyLevel;
  /** Current lifecycle status of this step. */
  status: StepStatus;
  /** Arbitrary output returned by the tool executor on success. */
  result?: unknown;
  /** Error message on failure. */
  error?: string;
  /** Number of execution attempts made for this step. */
  retry_count: number;
  /** Unix timestamp (seconds) when execution began. */
  started_at?: number;
  /** Unix timestamp (seconds) when execution ended. */
  completed_at?: number;
  /** Ordered list of log entries emitted during execution. */
  execution_logs: string[];
  /** IDs of prerequisite steps that must complete before this step can execute. */
  depends_on?: string[];
  /** Maximum execution duration in seconds before timing out. */
  timeout_seconds?: number;
  /** Whether the tool action is idempotent and safe to retry on failure. */
  is_idempotent?: boolean;
  /** Optional deterministic idempotency key for deduplication and replay protection. */
  idempotency_key?: string;
}

/**
  * Snapshot of a workflow execution state for durability, recovery, and resumption.
  */
export interface WorkflowCheckpoint {
  checkpoint_id: string;
  plan_id: string;
  session_id: string;
  step_index: number;
  completed_step_ids: string[];
  step_results: Record<string, unknown>;
  plan_status: PlanStatus;
  agent_state: AgentState;
  idempotency_keys: Record<string, string>;
  plan_snapshot: Record<string, unknown>;
  created_at: number;
  metadata?: Record<string, unknown>;
}

/**
 * An ordered collection of {@link WorkflowStep} objects representing a multi-step goal.
 */
export interface WorkflowPlan {
  /** Unique plan identifier (UUID string). */
  plan_id: string;
  /** Identifier of the user session that triggered this plan. */
  session_id: string;
  /** Natural-language description of the overall objective. */
  goal: string;
  /** Ordered list of workflow steps to execute. */
  steps: WorkflowStep[];
  /** Zero-based index of the currently active step. */
  current_step_index: number;
  /** Highest {@link SafetyLevel} across all steps. */
  overall_safety_level: SafetyLevel;
  /** `true` when at least one step is level C or D. */
  requires_approval: boolean;
  /** Current lifecycle status of the overall plan. */
  status: PlanStatus | string;
  /** Unix timestamp (seconds) of plan creation. */
  created_at: number;
  /** Unix timestamp (seconds) when the plan was approved. */
  approved_at?: number;
  /** Unix timestamp (seconds) when the plan was rejected. */
  rejected_at?: number;
  /** Operator-supplied reason for rejection. */
  rejection_reason?: string;
  /** Top-level log entries for the overall plan lifecycle. */
  execution_logs: string[];
  /** Safe audit events recorded during decision gates. */
  audit_trail?: AuditEvent[];
  /** Step-level safe execution audit trail. */
  step_audit_trail?: StepAuditEvent[];
}

/**
 * Backward compatibility alias for {@link WorkflowPlan}.
 */
export type ActionPlan = WorkflowPlan;

/**
 * Formal request for human approval before executing sensitive workflow steps.
 */
export interface ApprovalRequest {
  /** Unique request identifier (UUID string). */
  request_id: string;
  /** Identifier of the plan requiring approval. */
  plan_id: string;
  /** Identifier of the originating session. */
  session_id: string;
  /** Severity level requiring human sign-off. */
  safety_level: SafetyLevel;
  /** Current status of the request. */
  status: ApprovalStatus | string;
  /** Unix timestamp when this request expires. */
  expires_at?: number;
  /** Unix timestamp when a decision was rendered. */
  decided_at?: number;
  /** Identity or username of the approving/rejecting entity. */
  decided_by?: string;
  /** Human-readable explanation or justification. */
  reason?: string;
  /** Unix timestamp of creation. */
  created_at: number;
  /** Optional identifier of the specific workflow step requiring approval. */
  step_id?: string;
}

/**
 * Result returned by the tool executor after a single tool invocation.
 */
export interface WorkflowResult {
  /** Dot-namespaced tool identifier that was executed. */
  tool_name: string;
  /** `true` if the tool completed without error. */
  success: boolean;
  /** Arbitrary tool output (structured data, strings, etc.). */
  output: unknown;
  /** Wall-clock execution time in milliseconds. */
  duration_ms: number;
  /** Error description when `success` is `false`. */
  error?: string;
  /** Unix timestamp (seconds) of result creation. */
  timestamp: number;
}

/**
 * Backward compatibility alias for {@link WorkflowResult}.
 */
export type ToolResult = WorkflowResult;

/**
 * Specification defining parameters, permissions, and behavior of a registered tool.
 */
export interface ToolSpec {
  name: string;
  description?: string;
  safety_level?: SafetyLevel;
  is_idempotent?: boolean;
  permission_scope?: PermissionScope;
  parameters?: Record<string, unknown>;
  required_parameters?: string[];
}

// ---------------------------------------------------------------------------
// State Machine Supporting Types
// ---------------------------------------------------------------------------

/**
 * A single entry in the agent state transition history.
 */
export interface StateTransitionRecord {
  /** The state transitioned from. */
  from_state: AgentState;
  /** The state transitioned to. */
  to_state: AgentState;
  /** Unix timestamp (seconds) when the transition occurred. */
  timestamp: number;
  /** Optional contextual metadata for the transition. */
  metadata?: Record<string, unknown>;
}

/**
 * Error context attached to an {@link AgentState.ERROR} transition.
 */
export interface ErrorContext {
  /** Human-readable error description. */
  message: string;
  /** The state the agent was in when the error occurred. */
  previous_state: AgentState;
  /** Unix timestamp (seconds) of the error. */
  timestamp: number;
  /** Associated plan ID, if active. */
  plan_id?: string;
}

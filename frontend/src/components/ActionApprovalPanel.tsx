import React, { useEffect, useState } from 'react';
import {
  ActionStepExecutionStatus,
  DesktopActionSequence,
  ExternalWindowInfo,
  SequenceExecutionState,
} from '../types/desktop';

export interface ActionApprovalPanelProps {
  sequence: DesktopActionSequence | null;
  targetCandidates?: ExternalWindowInfo[] | null;
  requestedAppName?: string | null;
  executionState: SequenceExecutionState;
  stepStatuses: Record<string, ActionStepExecutionStatus>;
  statusMessage?: string | null;
  verifiedTargetApp?: string | null;
  compact?: boolean;
  isDesktopRuntime?: boolean;
  onSelectTargetWindow?: (win: ExternalWindowInfo) => void;
  onCancelSelection?: () => void;
  onApprove: (consequentialConfirmed: boolean) => void;
  onReject: () => void;
  onCancel: () => void;
  onEmergencyStop: () => void;
  onDismiss?: () => void;
}

const STATE_LABELS: Record<SequenceExecutionState, string> = {
  idle: 'IDLE',
  awaiting_approval: 'AWAITING APPROVAL',
  executing: 'EXECUTING',
  completed: 'COMPLETED',
  rejected: 'REJECTED',
  cancelled: 'CANCELLED',
  expired: 'EXPIRED',
  halted_window_changed: 'HALTED — WINDOW CHANGED',
  emergency_stopped: 'EMERGENCY STOPPED',
  failed: 'FAILED',
};

export const ActionApprovalPanel: React.FC<ActionApprovalPanelProps> = ({
  sequence,
  targetCandidates = null,
  requestedAppName = null,
  executionState,
  stepStatuses,
  statusMessage = null,
  verifiedTargetApp = null,
  compact = false,
  isDesktopRuntime = false,
  onSelectTargetWindow,
  onCancelSelection,
  onApprove,
  onReject,
  onCancel,
  onEmergencyStop,
  onDismiss,
}) => {
  const [consequentialChecked, setConsequentialChecked] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    setConsequentialChecked(false);
    setNowMs(Date.now());
  }, [sequence?.sequenceId]);

  useEffect(() => {
    if (!sequence || executionState !== 'awaiting_approval') return;
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [sequence, executionState]);

  if (!sequence && targetCandidates && targetCandidates.length > 1) {
    return (
      <section
        className="action-approval-panel state-awaiting_approval"
        role="region"
        aria-label="Select Target Application Window"
      >
        <div className="action-panel-header">
          <div className="action-panel-titles">
            <span className="action-panel-eyebrow">PHASE 5 · MULTIPLE WINDOWS DETECTED</span>
            <h3 className="action-panel-title">
              Select target window for {requestedAppName || 'application'}
            </h3>
          </div>
          <span className="action-state-pill pill-awaiting_approval" role="status">
            SELECT TARGET
          </span>
        </div>

        <p className="action-status-message">
          Multiple matching windows are open. Choose the exact window before reviewing and approving the action:
        </p>

        <ul className="action-window-picker-list" aria-label="Matching open windows">
          {targetCandidates.map((win, idx) => (
            <li
              key={win.windowId || win.hwnd || `${win.pid ?? idx}-${win.windowTitle}`}
              className="action-window-candidate-item"
            >
              <div className="candidate-window-meta">
                <strong className="candidate-app-name">{win.appName}</strong>
                <span className="candidate-window-title">{win.windowTitle}</span>
                <span className="candidate-window-id">
                  {win.processName
                    ? typeof window !== 'undefined' &&
                      window.desktopAPI?.platform &&
                      window.desktopAPI.platform !== 'win32'
                      ? win.processName
                      : `${win.processName}.exe`
                    : 'process'}
                  {win.pid !== undefined ? ` · PID ${win.pid}` : ''}
                  {win.hwnd ? ` · HWND ${win.hwnd}` : win.windowId ? ` · ID ${win.windowId}` : ''}
                </span>
              </div>
              {onSelectTargetWindow && (
                <button
                  type="button"
                  className="action-btn btn-approve"
                  onClick={() => onSelectTargetWindow(win)}
                  aria-label={`Select window ${win.windowTitle}`}
                >
                  Select
                </button>
              )}
            </li>
          ))}
        </ul>

        {onCancelSelection && (
          <div className="action-controls-bar">
            <button
              type="button"
              className="action-btn btn-cancel"
              onClick={onCancelSelection}
              aria-label="Cancel target window selection"
            >
              Cancel
            </button>
          </div>
        )}
      </section>
    );
  }

  if (!sequence) {
    return null;
  }

  const remainingSeconds = Math.max(0, Math.ceil((sequence.expiresAt - nowMs) / 1000));
  const isExpired = executionState === 'expired' || (executionState === 'awaiting_approval' && remainingSeconds === 0);
  const isAwaiting = executionState === 'awaiting_approval' && !isExpired;
  const isExecuting = executionState === 'executing';
  const isTerminal =
    executionState === 'completed' ||
    executionState === 'rejected' ||
    executionState === 'cancelled' ||
    executionState === 'halted_window_changed' ||
    executionState === 'emergency_stopped' ||
    executionState === 'failed' ||
    isExpired;

  const displayedState: SequenceExecutionState = isExpired ? 'expired' : executionState;
  const completedCount = sequence.steps.filter((s) => stepStatuses[s.stepId] === 'completed').length;
  const approveDisabled =
    !isAwaiting || (sequence.requiresActionSpecificConfirm && !consequentialChecked);

  return (
    <section
      className={`action-approval-panel ${compact ? 'is-compact' : ''} state-${displayedState}`}
      role="region"
      aria-label="Controlled Desktop Action Approval"
    >
      <div className="action-panel-header">
        <div className="action-panel-titles">
          <span className="action-panel-eyebrow">PHASE 5 · CONTROLLED DESKTOP INTERACTION</span>
          <h3 className="action-panel-title">{sequence.title}</h3>
        </div>
        <div className="action-panel-badges">
          <span
            className={`action-state-pill pill-${displayedState}`}
            role="status"
            aria-label={`Execution state: ${STATE_LABELS[displayedState]}`}
          >
            {STATE_LABELS[displayedState]}
          </span>
          {!isDesktopRuntime && (
            <span className="action-preview-pill" title="Simulated preview outside Electron">
              PREVIEW MODE
            </span>
          )}
        </div>
      </div>

      {/* Target Application & Intended Action */}
      <div className="action-target-summary">
        <div className="action-meta-item">
          <span className="action-meta-key">Target App & Window:</span>
          <span className="action-meta-val">
            {verifiedTargetApp || sequence.targetWindow.appName} — {sequence.targetWindow.windowTitle}
            {(sequence.targetWindow.processName || sequence.targetWindow.pid || sequence.targetWindow.hwnd) && (
              <span className="action-identity-chip">
                {' '}
                (
                {[
                  sequence.targetWindow.processName ? `${sequence.targetWindow.processName}.exe` : null,
                  sequence.targetWindow.pid !== undefined ? `PID ${sequence.targetWindow.pid}` : null,
                  sequence.targetWindow.hwnd ? `HWND ${sequence.targetWindow.hwnd}` : null,
                ]
                  .filter(Boolean)
                  .join(' · ')}
                )
              </span>
            )}
          </span>
        </div>
        <div className="action-meta-item">
          <span className="action-meta-key">Intended Behavior:</span>
          <span className="action-meta-val">{sequence.intentSummary}</span>
        </div>
        <div className="action-meta-item">
          <span className="action-meta-key">Progress:</span>
          <span className="action-meta-val">
            {completedCount} / {sequence.steps.length} steps
            {isAwaiting && ` · Approval expires in ${remainingSeconds}s`}
          </span>
        </div>
      </div>

      {/* Explicit Step Details */}
      <ol className="action-steps-preview-list" aria-label="Proposed desktop action steps">
        {sequence.steps.map((step, idx) => {
          const stepStatus = stepStatuses[step.stepId] || 'pending';
          return (
            <li key={step.stepId} className={`action-step-card status-${stepStatus}`}>
              <div className="action-step-top">
                <span className="action-step-num">#{idx + 1}</span>
                <span className="action-kind-tag">{step.kind.replace('_', ' ').toUpperCase()}</span>
                <span className="action-step-desc">{step.description}</span>
                <span className={`action-step-status st-${stepStatus}`}>{stepStatus.toUpperCase()}</span>
              </div>

              <div className="action-step-details-grid">
                <div>
                  <strong>Target Control:</strong> <span>{step.targetLabel}</span>
                </div>
                {step.text !== undefined && (
                  <div>
                    <strong>Text to Enter:</strong>{' '}
                    <code className="action-mono-snippet">{step.text}</code>
                  </div>
                )}
                {step.shortcut && (
                  <div>
                    <strong>Shortcut:</strong>{' '}
                    <kbd className="action-shortcut-kbd">{step.shortcut}</kbd>
                  </div>
                )}
                {step.kind === 'click' && step.x !== undefined && step.y !== undefined && (
                  <div>
                    <strong>Coordinates:</strong>{' '}
                    <code className="action-mono-snippet">
                      ({step.x}, {step.y}) [{step.button || 'left'}]
                    </code>
                  </div>
                )}
                {step.kind === 'scroll' && (
                  <div>
                    <strong>Scroll:</strong>{' '}
                    <span>
                      {step.direction || 'down'} ({step.amount ?? 3} ticks)
                    </span>
                  </div>
                )}
                <div>
                  <strong>Expected Result:</strong> <span>{step.expectedResult}</span>
                </div>
              </div>
            </li>
          );
        })}
      </ol>

      {/* Safeguard #10: Explicit confirmation for consequential/destructive actions */}
      {sequence.requiresActionSpecificConfirm && isAwaiting && (
        <div className="action-consequential-box" role="alert">
          <p className="action-consequential-warning">
            Consequential Action Gate: This sequence includes sensitive actions (e.g., file deletion,
            form submission, messaging, or external state changes). Review every field carefully.
          </p>
          <label className="action-consequential-check">
            <input
              type="checkbox"
              checked={consequentialChecked}
              onChange={(e) => setConsequentialChecked(e.target.checked)}
              aria-label="Confirm consequential action execution"
            />
            <span>I confirm this specific consequential action sequence.</span>
          </label>
        </div>
      )}

      {statusMessage && (
        <div className="action-status-message" role="status" aria-live="polite">
          {statusMessage}
        </div>
      )}

      {/* Action Controls + Always-Accessible Emergency Stop */}
      <div className="action-controls-bar">
        {isAwaiting && (
          <>
            <button
              type="button"
              className="action-btn btn-approve"
              disabled={approveDisabled}
              onClick={() => onApprove(consequentialChecked)}
              aria-label="Approve and execute desktop action sequence"
            >
              Approve
            </button>
            <button
              type="button"
              className="action-btn btn-reject"
              onClick={onReject}
              aria-label="Reject desktop action sequence"
            >
              Reject
            </button>
          </>
        )}

        {(isAwaiting || isExecuting) && (
          <button
            type="button"
            className="action-btn btn-cancel"
            onClick={onCancel}
            aria-label="Cancel desktop action sequence"
          >
            Cancel
          </button>
        )}

        <button
          type="button"
          className="action-btn btn-emergency-stop"
          onClick={onEmergencyStop}
          aria-label="Emergency Stop all desktop actions"
          title={
            typeof window !== 'undefined' && window.desktopAPI?.platform === 'darwin'
              ? 'Immediately halt all automation (Cmd+Shift+X)'
              : 'Immediately halt all automation (Ctrl+Shift+X)'
          }
        >
          Emergency Stop
        </button>

        {isTerminal && onDismiss && (
          <button
            type="button"
            className="action-btn btn-dismiss-action"
            onClick={onDismiss}
            aria-label="Dismiss desktop action panel"
          >
            Dismiss
          </button>
        )}
      </div>
    </section>
  );
};

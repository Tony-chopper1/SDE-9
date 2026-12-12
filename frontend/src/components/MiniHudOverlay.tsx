import React, { useState, useEffect, useRef, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { RecordingState } from '../types/speech';
import { ActionPlan, ApprovalRequest } from '../types/workflow';
import {
  ActionStepExecutionStatus,
  DesktopActionSequence,
  ExternalWindowInfo,
  SequenceExecutionState,
} from '../types/desktop';
import { EmeraldVortexOrb, VortexOrbState } from './EmeraldVortexOrb';

interface DocumentPictureInPictureApi {
  requestWindow: (options?: { width?: number; height?: number }) => Promise<Window>;
  window?: Window | null;
}

interface WindowWithDocPiP extends Window {
  documentPictureInPicture?: DocumentPictureInPictureApi;
}

export interface MiniHudOverlayProps {
  isOpen: boolean;
  recordingState: RecordingState;
  micAmplitude?: number;
  liveText: string;
  latestConfidence?: number;
  assistantReply?: string | null;
  activePlan?: ActionPlan | null;
  pendingApproval?: ApprovalRequest | null;
  isScreenContextEnabled: boolean;
  activeAppName?: string | null;
  contextIssue?: string | null;
  suggestedSolution?: string | null;
  hasRetryableCommand?: boolean;
  voiceReplyEnabled: boolean;
  isSpeaking?: boolean;
  isMockMode?: boolean;
  errorMessage?: string;
  isSubmittingCommand?: boolean;
  onToggleMic: () => void;
  onToggleVoiceReply: () => void;
  onStopSpeaking?: () => void;
  onToggleScreenContext: () => void;
  onSubmitCommand: (text: string) => void;
  onRetryLastCommand?: () => void;
  onClearConversation?: () => void;
  onApprove?: (requestId: string) => void;
  onReject?: (requestId: string) => void;
  onOpenApprovalDetails?: () => void;
  desktopActionSequence?: DesktopActionSequence | null;
  desktopTargetCandidates?: ExternalWindowInfo[] | null;
  desktopActionState?: SequenceExecutionState;
  desktopStepStatuses?: Record<string, ActionStepExecutionStatus>;
  onSelectDesktopTargetWindow?: (win: ExternalWindowInfo) => void;
  onCancelDesktopTargetSelection?: () => void;
  onApproveDesktopSequence?: (consequentialConfirmed: boolean) => void;
  onRejectDesktopSequence?: () => void;
  onCancelDesktopSequence?: () => void;
  onEmergencyStopDesktopActions?: () => void;
  onExpandToStudio: () => void;
  onCloseHud: () => void;
}

export const MiniHudOverlay: React.FC<MiniHudOverlayProps> = ({
  isOpen,
  recordingState,
  micAmplitude = 0,
  liveText,
  latestConfidence,
  assistantReply = null,
  activePlan = null,
  pendingApproval = null,
  isScreenContextEnabled,
  activeAppName = null,
  contextIssue = null,
  suggestedSolution = null,
  hasRetryableCommand = false,
  voiceReplyEnabled,
  isSpeaking = false,
  isMockMode = false,
  errorMessage = '',
  isSubmittingCommand = false,
  onToggleMic,
  onToggleVoiceReply,
  onStopSpeaking,
  onToggleScreenContext,
  onSubmitCommand,
  onRetryLastCommand,
  onClearConversation,
  onApprove,
  onReject,
  onOpenApprovalDetails,
  desktopActionSequence = null,
  desktopTargetCandidates = null,
  desktopActionState = 'idle',
  desktopStepStatuses = {},
  onSelectDesktopTargetWindow,
  onCancelDesktopTargetSelection,
  onApproveDesktopSequence,
  onRejectDesktopSequence,
  onCancelDesktopSequence,
  onEmergencyStopDesktopActions,
  onExpandToStudio,
  onCloseHud,
}) => {
  const [isOrbOnly, setIsOrbOnly] = useState(false);
  const [promptInput, setPromptInput] = useState('');
  const [dragOffset, setDragOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const dragStartRef = useRef<{
    mouseX: number;
    mouseY: number;
    lastScreenX: number;
    lastScreenY: number;
    origX: number;
    origY: number;
  } | null>(null);

  // Document Picture-in-Picture desktop float host window state
  const [pipContainer, setPipContainer] = useState<HTMLElement | null>(null);
  const pipWindowRef = useRef<Window | null>(null);

  const isDesktopApp =
    typeof window !== 'undefined' && Boolean(window.desktopAPI?.isDesktop);

  const supportsDocPiP =
    !isDesktopApp &&
    typeof window !== 'undefined' &&
    Boolean((window as unknown as WindowWithDocPiP).documentPictureInPicture?.requestWindow);

  const closePipWindow = useCallback(() => {
    if (pipWindowRef.current && !pipWindowRef.current.closed) {
      pipWindowRef.current.close();
    }
    pipWindowRef.current = null;
    setPipContainer(null);
  }, []);

  useEffect(() => {
    if (!isOpen) {
      closePipWindow();
      setDragOffset({ x: 0, y: 0 });
      setIsOrbOnly(false);
    }
  }, [isOpen, closePipWindow]);

  useEffect(() => {
    return () => {
      closePipWindow();
    };
  }, [closePipWindow]);

  const handleToggleDesktopPopout = useCallback(async () => {
    if (pipWindowRef.current && !pipWindowRef.current.closed) {
      closePipWindow();
      return;
    }

    const win = window as unknown as WindowWithDocPiP;
    if (!win.documentPictureInPicture?.requestWindow) {
      return;
    }

    try {
      const pipWin = await win.documentPictureInPicture.requestWindow({
        width: 470,
        height: 230,
      });

      // Clone document stylesheets into the floating desktop PiP window
      Array.from(document.styleSheets).forEach((sheet) => {
        try {
          if (sheet.href) {
            const link = pipWin.document.createElement('link');
            link.rel = 'stylesheet';
            link.href = sheet.href;
            pipWin.document.head.appendChild(link);
          } else if (sheet.cssRules) {
            const style = pipWin.document.createElement('style');
            style.textContent = Array.from(sheet.cssRules)
              .map((rule) => rule.cssText)
              .join('\n');
            pipWin.document.head.appendChild(style);
          }
        } catch {
          // Ignore cross-origin stylesheet clone errors
        }
      });

      pipWin.document.body.className = 'mini-hud-pip-body';
      const mountNode = pipWin.document.createElement('div');
      mountNode.className = 'mini-hud-pip-root';
      pipWin.document.body.appendChild(mountNode);

      pipWin.addEventListener('pagehide', () => {
        pipWindowRef.current = null;
        setPipContainer(null);
      });

      pipWindowRef.current = pipWin;
      setPipContainer(mountNode);
    } catch {
      // Fallback cleanly to in-viewport draggable HUD overlay
      pipWindowRef.current = null;
      setPipContainer(null);
    }
  }, [closePipWindow]);

  const handleHeaderPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('button')) return;
    const initScreenX = Number.isFinite(e.screenX) ? e.screenX : e.clientX;
    const initScreenY = Number.isFinite(e.screenY) ? e.screenY : e.clientY;
    dragStartRef.current = {
      mouseX: e.clientX,
      mouseY: e.clientY,
      lastScreenX: Number.isFinite(initScreenX) ? initScreenX : 0,
      lastScreenY: Number.isFinite(initScreenY) ? initScreenY : 0,
      origX: dragOffset.x,
      origY: dragOffset.y,
    };

    const handleMove = (moveEvt: PointerEvent) => {
      if (!dragStartRef.current) return;
      if (isDesktopApp && window.desktopAPI) {
        const curX = Number.isFinite(moveEvt.screenX)
          ? moveEvt.screenX
          : Number.isFinite(moveEvt.clientX)
            ? moveEvt.clientX
            : dragStartRef.current.lastScreenX;
        const curY = Number.isFinite(moveEvt.screenY)
          ? moveEvt.screenY
          : Number.isFinite(moveEvt.clientY)
            ? moveEvt.clientY
            : dragStartRef.current.lastScreenY;
        const stepX = Number.isFinite(moveEvt.movementX)
          ? moveEvt.movementX
          : curX - dragStartRef.current.lastScreenX;
        const stepY = Number.isFinite(moveEvt.movementY)
          ? moveEvt.movementY
          : curY - dragStartRef.current.lastScreenY;
        dragStartRef.current.lastScreenX = curX;
        dragStartRef.current.lastScreenY = curY;
        if (Number.isFinite(stepX) && Number.isFinite(stepY) && (stepX !== 0 || stepY !== 0)) {
          void window.desktopAPI.moveWindowBy(stepX, stepY);
        }
        return;
      }
      const dx = moveEvt.clientX - dragStartRef.current.mouseX;
      const dy = moveEvt.clientY - dragStartRef.current.mouseY;
      setDragOffset({
        x: Math.max(-600, Math.min(40, dragStartRef.current.origX + dx)),
        y: Math.max(-500, Math.min(40, dragStartRef.current.origY + dy)),
      });
    };

    const handleUp = () => {
      dragStartRef.current = null;
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleUp);
    };

    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', handleUp);
  };

  if (!isOpen) {
    return null;
  }

  const isCapturing = recordingState === 'recording';
  const isPaused = recordingState === 'paused';
  const hasActiveDesktopApproval =
    Boolean(desktopActionSequence) && desktopActionState === 'awaiting_approval';
  const isExecutingDesktopAction =
    Boolean(desktopActionSequence) && desktopActionState === 'executing';

  const isPlanning =
    isSubmittingCommand ||
    isExecutingDesktopAction ||
    activePlan?.status === 'PLANNING' ||
    activePlan?.status === 'EXECUTING';
  const hasActiveApproval = Boolean(pendingApproval && pendingApproval.status === 'PENDING');

  let orbState: VortexOrbState = 'idle';
  if (errorMessage || desktopActionState === 'emergency_stopped' || desktopActionState === 'halted_window_changed') {
    orbState = 'error';
  } else if (hasActiveApproval || hasActiveDesktopApproval || activePlan?.status === 'AWAITING_APPROVAL') {
    orbState = 'awaiting_approval';
  } else if (isPaused) {
    orbState = 'paused';
  } else if (isPlanning) {
    orbState = 'planning';
  } else if (isCapturing) {
    orbState = 'recording';
  }

  let statusHeadline = 'Standby';
  if (hasActiveApproval && pendingApproval) {
    statusHeadline = `Awaiting Approval · Level ${pendingApproval.safety_level}`;
  } else if (hasActiveDesktopApproval && desktopActionSequence) {
    statusHeadline = `Action Gate · ${desktopActionSequence.targetWindow.appName}`;
  } else if (isExecutingDesktopAction) {
    statusHeadline = 'Executing Approved Actions...';
  } else if (isPaused) {
    statusHeadline = 'Paused';
  } else if (isPlanning) {
    statusHeadline = isScreenContextEnabled
      ? 'Planning · Reading screen...'
      : 'Planning workflow...';
  } else if (isCapturing) {
    statusHeadline = isScreenContextEnabled
      ? 'Listening · Reading screen...'
      : 'Listening...';
  }

  const confidencePercent =
    typeof latestConfidence === 'number' && latestConfidence > 0
      ? Math.round(latestConfidence * 100)
      : null;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const clean = promptInput.trim();
    if (!clean || isSubmittingCommand) return;
    onSubmitCommand(clean);
    setPromptInput('');
  };

  const handleVoiceOrBargeClick = () => {
    if (isSpeaking && onStopSpeaking) {
      onStopSpeaking();
    } else {
      onToggleVoiceReply();
    }
  };

  const hudMarkup = (
    <aside
      className={`mini-hud-floating-dock ${isOrbOnly ? 'is-orb-only' : ''} ${
        pipContainer ? 'is-pip-hosted' : ''
      } ${isDesktopApp ? 'is-desktop-window' : ''}`}
      aria-label="Emerald Vortex Mini-HUD"
      style={
        pipContainer || isDesktopApp
          ? undefined
          : { transform: `translate3d(${dragOffset.x}px, ${dragOffset.y}px, 0)` }
      }
    >
      {!isOrbOnly && (
        <div
          className={`mini-hud-pill ${hasActiveApproval ? 'is-awaiting-approval' : ''} ${
            errorMessage ? 'is-error' : ''
          }`}
          role="region"
          aria-label="Mini-HUD live transcript bubble"
        >
          {/* Header Bar */}
          <div
            className="mini-hud-pill-header"
            onPointerDown={handleHeaderPointerDown}
            title="Drag Mini-HUD"
          >
            <div className="mini-hud-status-group">
              <div
                className={`mini-hud-equalizer ${isCapturing ? 'is-active' : ''}`}
                aria-hidden="true"
              >
                <span className="eq-bar" />
                <span className="eq-bar" />
                <span className="eq-bar" />
                <span className="eq-bar" />
              </div>
              <div className="mini-hud-titles">
                <div className="mini-hud-title-row">
                  <span className="mini-hud-status-text">{statusHeadline}</span>
                  {isMockMode && (
                    <span className="mini-hud-demo-tag" aria-label="Mock demo mode active">
                      DEMO
                    </span>
                  )}
                </div>
                <span className="mini-hud-subtitle">AcademiaAI // Emerald Vortex Mini-HUD</span>
              </div>
            </div>

            <div className="mini-hud-window-controls">
              {supportsDocPiP && (
                <button
                  type="button"
                  className={`mini-hud-ctrl-btn ${pipContainer ? 'is-active' : ''}`}
                  onClick={handleToggleDesktopPopout}
                  aria-label={pipContainer ? 'Dock Mini-HUD back in window' : 'Pop out floating desktop window'}
                  title={pipContainer ? 'Dock back in tab' : 'Float always-on-top over desktop'}
                >
                  <span aria-hidden="true">⧉</span>
                </button>
              )}
              <button
                type="button"
                className="mini-hud-ctrl-btn"
                onClick={() => setIsOrbOnly(true)}
                aria-label="Minimize to orb only"
                title="Collapse to orb only"
              >
                <span aria-hidden="true">—</span>
              </button>
              <button
                type="button"
                className="mini-hud-ctrl-btn"
                onClick={onExpandToStudio}
                aria-label="Expand to Full Studio"
                title="Expand to full Console Studio"
              >
                <span aria-hidden="true">□</span>
              </button>
              <button
                type="button"
                className="mini-hud-ctrl-btn ctrl-close"
                onClick={onCloseHud}
                aria-label="Close Mini-HUD"
                title="Return to Studio and close Mini-HUD"
              >
                <span aria-hidden="true">×</span>
              </button>
            </div>
          </div>

          {/* Desktop Context Status Strip (Strict Privacy Indicator) */}
          <div className="mini-hud-context-strip" role="status" aria-label="Screen context privacy indicator">
            {isScreenContextEnabled ? (
              <div className="mini-hud-ctx-active">
                <span className="mini-hud-ctx-badge is-on">SCREEN CONTEXT ACTIVE</span>
                {activeAppName && (
                  <span className="mini-hud-app-name" title={activeAppName}>
                    {activeAppName}
                  </span>
                )}
                <button
                  type="button"
                  className="mini-hud-ctx-disable-btn"
                  onClick={onToggleScreenContext}
                  aria-label="Disable Screen Context immediately"
                  title="Stop screen capture immediately (Alt+C)"
                >
                  Disable
                </button>
              </div>
            ) : (
              <span className="mini-hud-ctx-off">Screen Context OFF · Audio only</span>
            )}

            <div className="mini-hud-mini-actions">
              {hasRetryableCommand && onRetryLastCommand && (
                <button
                  type="button"
                  className="mini-hud-meta-btn"
                  onClick={onRetryLastCommand}
                  disabled={isSubmittingCommand}
                  aria-label="Retry last question"
                >
                  Retry
                </button>
              )}
              {(assistantReply || contextIssue) && onClearConversation && (
                <button
                  type="button"
                  className="mini-hud-meta-btn"
                  onClick={onClearConversation}
                  aria-label="Clear conversation"
                >
                  Clear
                </button>
              )}
            </div>
          </div>

          {/* Live Transcript & Grounded Context Response */}
          <div className="mini-hud-transcript-area" aria-live="polite">
            <p className="mini-hud-transcript-line">
              <span className="mini-hud-speech-text">
                {liveText || 'Ready — speak or type a command below'}
              </span>
              {confidencePercent !== null && (
                <span
                  className="mini-hud-conf-badge"
                  aria-label={`Confidence ${confidencePercent}%`}
                >
                  {confidencePercent}%
                </span>
              )}
              <span className="mini-hud-cursor" aria-hidden="true">|</span>
            </p>

            {isSubmittingCommand && (
              <p className="mini-hud-thinking" role="status">
                <span className="thinking-dot" aria-hidden="true" /> Analyzing{' '}
                {isScreenContextEnabled && activeAppName ? `${activeAppName} context` : 'request'}...
              </p>
            )}

            {contextIssue && !isSubmittingCommand && (
              <p className="mini-hud-issue-line">
                <span className="mini-hud-issue-badge">Issue:</span> {contextIssue}
              </p>
            )}

            {assistantReply && (
              <p className="mini-hud-reply-line">
                <span className="mini-hud-reply-label">AI:</span> {assistantReply}
              </p>
            )}

            {suggestedSolution && !isSubmittingCommand && (
              <p className="mini-hud-solution-line">
                <span className="mini-hud-solution-label">Fix:</span> {suggestedSolution}
              </p>
            )}
          </div>

          {/* Inline Multi-Window Selector when multiple matching target windows exist */}
          {!desktopActionSequence && desktopTargetCandidates && desktopTargetCandidates.length > 1 && (
            <div
              className="mini-hud-desktop-action-bar"
              role="region"
              aria-label="Select target window"
            >
              <div className="mini-hud-approval-meta">
                <span className="mini-hud-approval-level">SELECT WINDOW</span>
              </div>
              <div className="mini-hud-approval-actions">
                {desktopTargetCandidates.slice(0, 3).map((win, idx) => (
                  <button
                    key={win.hwnd || `${win.pid ?? idx}`}
                    type="button"
                    className="mini-hud-appr-btn btn-details"
                    onClick={() => onSelectDesktopTargetWindow?.(win)}
                    aria-label={`Select target ${win.windowTitle}`}
                  >
                    {win.windowTitle}
                  </button>
                ))}
                {onCancelDesktopTargetSelection && (
                  <button
                    type="button"
                    className="mini-hud-appr-btn btn-reject"
                    onClick={onCancelDesktopTargetSelection}
                    aria-label="Cancel window selection"
                  >
                    Cancel
                  </button>
                )}
              </div>
            </div>
          )}

          {/* Inline Desktop Controlled Action Gate & Emergency Stop (Phase 5) */}
          {desktopActionSequence &&
            (desktopActionState === 'awaiting_approval' ||
              desktopActionState === 'executing' ||
              desktopActionState === 'emergency_stopped' ||
              desktopActionState === 'halted_window_changed') && (
              <div
                className="mini-hud-desktop-action-bar"
                role="region"
                aria-label="Mini-HUD controlled desktop action gate"
              >
                <div className="mini-hud-approval-meta">
                  <span className="mini-hud-approval-level">
                    {desktopActionState.toUpperCase()}
                  </span>
                  <span className="mini-hud-approval-tool">
                    {desktopActionSequence.targetWindow.appName} ({desktopActionSequence.targetWindow.windowTitle}) ·{' '}
                    {desktopActionSequence.title} (
                    {
                      desktopActionSequence.steps.filter(
                        (s) => desktopStepStatuses[s.stepId] === 'completed'
                      ).length
                    }
                    /{desktopActionSequence.steps.length})
                  </span>
                </div>
                <div className="mini-hud-approval-actions">
                  {hasActiveDesktopApproval && !desktopActionSequence.requiresActionSpecificConfirm && onApproveDesktopSequence && (
                    <button
                      type="button"
                      className="mini-hud-appr-btn btn-approve"
                      onClick={() => onApproveDesktopSequence(false)}
                      aria-label="Approve desktop action from Mini-HUD"
                    >
                      Approve
                    </button>
                  )}
                  {hasActiveDesktopApproval && onRejectDesktopSequence && (
                    <button
                      type="button"
                      className="mini-hud-appr-btn btn-reject"
                      onClick={onRejectDesktopSequence}
                      aria-label="Reject desktop action from Mini-HUD"
                    >
                      Reject
                    </button>
                  )}
                  {(hasActiveDesktopApproval || isExecutingDesktopAction) && onCancelDesktopSequence && (
                    <button
                      type="button"
                      className="mini-hud-appr-btn btn-details"
                      onClick={onCancelDesktopSequence}
                      aria-label="Cancel desktop action sequence"
                    >
                      Cancel
                    </button>
                  )}
                  {hasActiveDesktopApproval && desktopActionSequence.requiresActionSpecificConfirm && (
                    <button
                      type="button"
                      className="mini-hud-appr-btn btn-details"
                      onClick={onExpandToStudio}
                      aria-label="Review consequential action in Studio"
                    >
                      Review
                    </button>
                  )}
                  {onEmergencyStopDesktopActions && (
                    <button
                      type="button"
                      className="mini-hud-appr-btn btn-emergency-stop-mini"
                      onClick={onEmergencyStopDesktopActions}
                      aria-label="Emergency Stop desktop actions"
                    >
                      Stop
                    </button>
                  )}
                </div>
              </div>
            )}

          {/* Inline Safety Approval Bar when pendingApproval exists */}
          {hasActiveApproval && pendingApproval && (
            <div
              className="mini-hud-approval-bar"
              role="region"
              aria-label="Mini-HUD pending approval action"
            >
              <div className="mini-hud-approval-meta">
                <span className="mini-hud-approval-level">
                  Level {pendingApproval.safety_level}
                </span>
                <span className="mini-hud-approval-tool">
                  {pendingApproval.tool_name || pendingApproval.action || 'Action required'}
                </span>
              </div>
              <div className="mini-hud-approval-actions">
                {onApprove && (
                  <button
                    type="button"
                    className="mini-hud-appr-btn btn-approve"
                    onClick={() => onApprove(pendingApproval.request_id)}
                    aria-label="Approve pending action from Mini-HUD"
                  >
                    Approve
                  </button>
                )}
                {onReject && (
                  <button
                    type="button"
                    className="mini-hud-appr-btn btn-reject"
                    onClick={() => onReject(pendingApproval.request_id)}
                    aria-label="Reject pending action from Mini-HUD"
                  >
                    Reject
                  </button>
                )}
                {onOpenApprovalDetails && (
                  <button
                    type="button"
                    className="mini-hud-appr-btn btn-details"
                    onClick={onOpenApprovalDetails}
                    aria-label="Open full approval details dialog"
                  >
                    Details
                  </button>
                )}
              </div>
            </div>
          )}

          {/* Quick Inline Command Prompt */}
          <form className="mini-hud-prompt-form" onSubmit={handleSubmit}>
            <input
              type="text"
              className="mini-hud-prompt-input"
              value={promptInput}
              onChange={(e) => setPromptInput(e.target.value)}
              placeholder="Ask anything..."
              aria-label="Mini-HUD command prompt"
              disabled={isSubmittingCommand}
            />
            <button
              type="submit"
              className="mini-hud-prompt-send"
              disabled={!promptInput.trim() || isSubmittingCommand}
              aria-label="Send Mini-HUD command"
            >
              {isSubmittingCommand ? '...' : 'Send'}
            </button>
          </form>

          {/* Bottom Flowing Auroral Sine-Wave Ribbon */}
          <div
            className={`mini-hud-ribbon-wrap ${isCapturing || isSpeaking ? 'is-live-wave' : ''}`}
            aria-hidden="true"
          >
            <svg
              className={`mini-hud-ribbon-svg ${
                hasActiveApproval ? 'ribbon-amber' : errorMessage ? 'ribbon-rose' : 'ribbon-emerald'
              }`}
              viewBox="0 0 360 28"
              preserveAspectRatio="none"
            >
              <defs>
                <linearGradient id="mini-ribbon-grad" x1="0%" y1="0%" x2="100%" y2="0%">
                  <stop offset="0%" stopColor="currentColor" stopOpacity="0.18" />
                  <stop offset="32%" stopColor="#6ee7b7" stopOpacity="0.96" />
                  <stop offset="68%" stopColor="currentColor" stopOpacity="0.95" />
                  <stop offset="100%" stopColor="#2dd4bf" stopOpacity="0.45" />
                </linearGradient>
                <linearGradient id="mini-tail-grad" x1="0%" y1="50%" x2="100%" y2="50%">
                  <stop offset="0%" stopColor="currentColor" stopOpacity="0.35" />
                  <stop offset="65%" stopColor="#34d399" stopOpacity="0.88" />
                  <stop offset="100%" stopColor="#a7f3d0" stopOpacity="1" />
                </linearGradient>
              </defs>
              <path
                className="ribbon-wave-aura"
                d="M0 16 Q 45 4, 90 16 T 180 16 T 270 16 T 360 16 L 360 28 L 0 28 Z"
                fill="url(#mini-ribbon-grad)"
                opacity="0.16"
              />
              <path
                className="ribbon-wave-primary"
                d="M0 16 Q 45 3, 90 16 T 180 16 T 270 16 T 360 16"
                fill="none"
                stroke="url(#mini-ribbon-grad)"
                strokeWidth="2.4"
                strokeLinecap="round"
              />
              <path
                className="ribbon-wave-secondary"
                d="M0 18 Q 45 25, 90 16 T 180 16 T 270 16 T 360 16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="round"
                opacity="0.65"
              />
              <path
                className="ribbon-wave-tertiary"
                d="M0 17 Q 30 11, 60 17 T 120 17 T 180 17 T 240 17 T 300 17 T 360 17"
                fill="none"
                stroke="#a7f3d0"
                strokeWidth="0.9"
                strokeLinecap="round"
                opacity="0.42"
              />
            </svg>
          </div>

          {/* Curved Glowing Emerald Liquid Energy Tail linking Pill to Orb */}
          <svg
            className="mini-hud-liquid-tail"
            viewBox="0 0 44 36"
            aria-hidden="true"
          >
            <path
              className="mini-hud-tail-glow"
              d="M0 24 C 16 24, 26 20, 41 13 C 30 23, 18 30, 0 32 Z"
              fill="url(#mini-tail-grad)"
            />
            <circle className="mini-hud-tail-spark" cx="40" cy="14" r="3.2" fill="#a7f3d0" />
          </svg>
        </div>
      )}

      {/* Floating Emerald Vortex Orb + 3 Orbital Satellite Controls */}
      <div
        className="mini-hud-orb-anchor"
        onPointerDown={(e) => {
          const target = e.target as HTMLElement;
          if (!target.closest('button')) {
            handleHeaderPointerDown(e);
          }
        }}
      >
        <EmeraldVortexOrb
          state={orbState}
          size="sm"
          amplitude={micAmplitude}
          interactive={isOrbOnly}
          onCoreClick={isOrbOnly ? () => setIsOrbOnly(false) : undefined}
          coreAriaLabel={isOrbOnly ? 'Open Mini-HUD transcript bubble' : 'Emerald Vortex Orb'}
          showSatellites={true}
          micActive={isCapturing}
          micLabel={
            isCapturing
              ? 'Stop or pause Mini-HUD microphone'
              : isPaused
                ? 'Resume Mini-HUD microphone'
                : 'Start Mini-HUD microphone'
          }
          onToggleMic={onToggleMic}
          voiceReplyEnabled={voiceReplyEnabled}
          isSpeaking={isSpeaking}
          onToggleVoiceReply={handleVoiceOrBargeClick}
          isScreenContextEnabled={isScreenContextEnabled}
          onToggleScreenContext={onToggleScreenContext}
        />
      </div>
    </aside>
  );

  if (pipContainer) {
    return createPortal(hudMarkup, pipContainer);
  }

  return hudMarkup;
};

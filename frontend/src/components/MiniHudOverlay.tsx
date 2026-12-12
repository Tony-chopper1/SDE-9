import React, { useState, useEffect, useRef, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { RecordingState } from '../types/speech';
import { ActionPlan, ApprovalRequest } from '../types/workflow';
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
  onApprove?: (requestId: string) => void;
  onReject?: (requestId: string) => void;
  onOpenApprovalDetails?: () => void;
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
  onApprove,
  onReject,
  onOpenApprovalDetails,
  onExpandToStudio,
  onCloseHud,
}) => {
  const [isOrbOnly, setIsOrbOnly] = useState(false);
  const [promptInput, setPromptInput] = useState('');
  const [dragOffset, setDragOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const dragStartRef = useRef<{ mouseX: number; mouseY: number; origX: number; origY: number } | null>(null);

  // Document Picture-in-Picture desktop float host window state
  const [pipContainer, setPipContainer] = useState<HTMLElement | null>(null);
  const pipWindowRef = useRef<Window | null>(null);

  const supportsDocPiP =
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
    dragStartRef.current = {
      mouseX: e.clientX,
      mouseY: e.clientY,
      origX: dragOffset.x,
      origY: dragOffset.y,
    };

    const handleMove = (moveEvt: PointerEvent) => {
      if (!dragStartRef.current) return;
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
  const isPlanning = activePlan?.status === 'PLANNING' || activePlan?.status === 'EXECUTING';
  const hasActiveApproval = Boolean(pendingApproval && pendingApproval.status === 'PENDING');

  let orbState: VortexOrbState = 'idle';
  if (errorMessage) {
    orbState = 'error';
  } else if (hasActiveApproval || activePlan?.status === 'AWAITING_APPROVAL') {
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
      }`}
      aria-label="Emerald Vortex Mini-HUD"
      style={
        pipContainer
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

          {/* Live Transcript Line (1-3 lines compact) */}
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

            {assistantReply && (
              <p className="mini-hud-reply-line">
                <span className="mini-hud-reply-label">AI:</span> {assistantReply}
              </p>
            )}
          </div>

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
          <div className="mini-hud-ribbon-wrap" aria-hidden="true">
            <svg
              className={`mini-hud-ribbon-svg ${
                hasActiveApproval ? 'ribbon-amber' : errorMessage ? 'ribbon-rose' : 'ribbon-emerald'
              }`}
              viewBox="0 0 360 22"
              preserveAspectRatio="none"
            >
              <path
                className="ribbon-wave-primary"
                d="M0 12 Q 45 2, 90 12 T 180 12 T 270 12 T 360 12"
                fill="none"
                strokeWidth="2.2"
              />
              <path
                className="ribbon-wave-secondary"
                d="M0 14 Q 45 20, 90 14 T 180 14 T 270 14 T 360 14"
                fill="none"
                strokeWidth="1.4"
                opacity="0.65"
              />
            </svg>
          </div>

          {/* Curved Glowing Emerald Liquid Tail linking Pill to Orb */}
          <svg
            className="mini-hud-liquid-tail"
            viewBox="0 0 32 36"
            aria-hidden="true"
          >
            <path
              d="M0 24 C 12 24, 20 18, 32 14 C 22 22, 14 30, 0 32 Z"
              fill="currentColor"
            />
          </svg>
        </div>
      )}

      {/* Floating Emerald Vortex Orb + 3 Orbital Satellite Controls */}
      <div className="mini-hud-orb-anchor">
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

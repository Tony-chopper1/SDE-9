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
import { LiveScreenShareStatus } from '../hooks/useLiveScreenShare';
import { PixelAssistantDock, PixelDockState } from './PixelAssistantDock';

interface DocumentPictureInPictureApi {
  requestWindow: (options?: { width?: number; height?: number }) => Promise<Window>;
  window?: Window | null;
}

interface WindowWithDocPiP extends Window {
  documentPictureInPicture?: DocumentPictureInPictureApi;
}

export interface PendingFileDeleteRequest {
  deleteToken: string;
  resolvedPath: string;
  targetKind: 'file' | 'folder';
  message: string;
  itemCount?: number;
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
  screenCaptureStatus?: LiveScreenShareStatus;
  screenCaptureError?: string | null;
  activeAppName?: string | null;
  contextIssue?: string | null;
  suggestedSolution?: string | null;
  hasRetryableCommand?: boolean;
  voiceReplyEnabled: boolean;
  isSpeaking?: boolean;
  isMockMode?: boolean;
  errorMessage?: string;
  isSubmittingCommand?: boolean;
  onCancelCommand?: () => void;
  onToggleMic: () => void;
  onToggleVoiceReply: () => void;
  onStopSpeaking?: () => void;
  onToggleScreenContext: () => void;
  onSubmitCommand: (text: string) => void;
  onRetryLastCommand?: () => void;
  onClearConversation?: () => void;
  wakeWordEnabled?: boolean;
  onToggleWakeWord?: () => void;
  wakeActivationSeq?: number;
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
  pendingFileDelete?: PendingFileDeleteRequest | null;
  onConfirmFileDelete?: (approve: boolean) => void;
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
  screenCaptureStatus = 'off',
  screenCaptureError = null,
  activeAppName: _activeAppName = null,
  contextIssue = null,
  suggestedSolution = null,
  hasRetryableCommand = false,
  voiceReplyEnabled,
  isSpeaking = false,
  isMockMode = false,
  errorMessage = '',
  isSubmittingCommand = false,
  onCancelCommand,
  onToggleMic,
  onToggleVoiceReply,
  onStopSpeaking,
  onToggleScreenContext,
  onSubmitCommand,
  onRetryLastCommand,
  onClearConversation,
  wakeWordEnabled = false,
  onToggleWakeWord,
  wakeActivationSeq = 0,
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
  pendingFileDelete = null,
  onConfirmFileDelete,
  onExpandToStudio,
  onCloseHud,
}) => {
  const supportsCompactOrb =
    typeof window !== 'undefined' && Boolean(window.desktopAPI?.setCompactOrbMode);
  // In compact desktop mode start collapsed as Pixel Dock only; wake/speech/click expands the glass transcript box.
  const [isOrbOnly, setIsOrbOnly] = useState<boolean>(() => supportsCompactOrb);
  const [promptInput, setPromptInput] = useState('');
  const [dragOffset, setDragOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [dockPlacement, setDockPlacement] = useState<{
    vertical: 'below' | 'above';
    horizontal: 'left' | 'center' | 'right';
  }>({ vertical: 'below', horizontal: 'center' });
  const promptInputRef = useRef<HTMLInputElement | null>(null);
  const suppressNextOrbClickRef = useRef<boolean>(false);
  const lastXKeyTimeRef = useRef<number>(0);
  const dragStartRef = useRef<{
    mouseX: number;
    mouseY: number;
    lastScreenX: number;
    lastScreenY: number;
    origX: number;
    origY: number;
    movedDistance: number;
    ignoreButtons: boolean;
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
    if (!isOpen || !isDesktopApp || !window.desktopAPI?.setCompactOrbMode) return;
    void window.desktopAPI.setCompactOrbMode(isOrbOnly).catch(() => {});
  }, [isOpen, isDesktopApp, isOrbOnly]);

  useEffect(() => {
    if (!isOpen || !isDesktopApp || !window.desktopAPI?.onDockPlacementChanged) return;
    return window.desktopAPI.onDockPlacementChanged((next) => {
      setDockPlacement(next);
    });
  }, [isOpen, isDesktopApp]);

  // Expand pill automatically on wake word, mic capture, thinking, speaking, or approvals
  useEffect(() => {
    if (wakeActivationSeq > 0) {
      setIsOrbOnly(false);
    }
  }, [wakeActivationSeq]);

  const isBusyOrActive =
    recordingState === 'recording' ||
    recordingState === 'paused' ||
    isSubmittingCommand ||
    isSpeaking ||
    Boolean(pendingFileDelete) ||
    Boolean(pendingApproval && pendingApproval.status === 'PENDING') ||
    Boolean(desktopActionSequence && desktopActionState !== 'idle');

  useEffect(() => {
    if (isBusyOrActive) {
      setIsOrbOnly(false);
    }
  }, [isBusyOrActive]);

  // Return automatically to compact Pixel Dock after idle inactivity when nothing is happening
  useEffect(() => {
    if (!isOpen || !supportsCompactOrb || isOrbOnly || isBusyOrActive || promptInput.trim()) {
      return;
    }
    const timer = setTimeout(() => {
      if (document.activeElement !== promptInputRef.current) {
        setIsOrbOnly(true);
      }
    }, 6500);
    return () => clearTimeout(timer);
  }, [
    isOpen,
    supportsCompactOrb,
    isOrbOnly,
    isBusyOrActive,
    promptInput,
    assistantReply,
    liveText,
    errorMessage,
  ]);

  useEffect(() => {
    if (!isOpen) return;
    const handleDoubleXReset = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.key.toLowerCase() !== 'x') {
        return;
      }
      const targetEl = (e.target as HTMLElement | null) ?? (document.activeElement as HTMLElement | null);
      if (
        targetEl &&
        (targetEl.tagName === 'INPUT' ||
          targetEl.tagName === 'TEXTAREA' ||
          targetEl.tagName === 'SELECT' ||
          targetEl.isContentEditable)
      ) {
        return;
      }
      const now = Date.now();
      if (now - lastXKeyTimeRef.current <= 650) {
        lastXKeyTimeRef.current = 0;
        setDragOffset({ x: 0, y: 0 });
        setDockPlacement({ vertical: 'below', horizontal: 'center' });
        if (typeof window !== 'undefined' && window.desktopAPI?.resetHudPosition) {
          void window.desktopAPI.resetHudPosition().catch(() => {});
        }
      } else {
        lastXKeyTimeRef.current = now;
      }
    };
    window.addEventListener('keydown', handleDoubleXReset);
    return () => window.removeEventListener('keydown', handleDoubleXReset);
  }, [isOpen]);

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

  const startWindowDrag = (
    e: React.PointerEvent<HTMLElement>,
    ignoreChildButtons: boolean
  ) => {
    const targetEl = e.target as HTMLElement;
    if (ignoreChildButtons && targetEl.closest('button')) return;
    if (targetEl.closest('.pixel-dock-btn, .mini-hud-ctrl-btn')) return;

    const initScreenX = Number.isFinite(e.screenX) ? e.screenX : e.clientX;
    const initScreenY = Number.isFinite(e.screenY) ? e.screenY : e.clientY;
    suppressNextOrbClickRef.current = false;
    dragStartRef.current = {
      mouseX: e.clientX,
      mouseY: e.clientY,
      lastScreenX: Number.isFinite(initScreenX) ? initScreenX : 0,
      lastScreenY: Number.isFinite(initScreenY) ? initScreenY : 0,
      origX: dragOffset.x,
      origY: dragOffset.y,
      movedDistance: 0,
      ignoreButtons: ignoreChildButtons,
    };

    const handleMove = (moveEvt: PointerEvent) => {
      if (!dragStartRef.current) return;
      const totalDx = moveEvt.clientX - dragStartRef.current.mouseX;
      const totalDy = moveEvt.clientY - dragStartRef.current.mouseY;
      dragStartRef.current.movedDistance = Math.max(
        dragStartRef.current.movedDistance,
        Math.hypot(totalDx, totalDy)
      );
      if (dragStartRef.current.movedDistance > 4) {
        suppressNextOrbClickRef.current = true;
      }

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
      const nextY = Math.max(-20, Math.min(window.innerHeight - 80, dragStartRef.current.origY + totalDy));
      const nextX = Math.max(-Math.floor(window.innerWidth / 2) + 80, Math.min(Math.floor(window.innerWidth / 2) - 80, dragStartRef.current.origX + totalDx));
      setDragOffset({ x: nextX, y: nextY });
      setDockPlacement({
        vertical: nextY > window.innerHeight * 0.48 ? 'above' : 'below',
        horizontal:
          nextX < -window.innerWidth * 0.25
            ? 'left'
            : nextX > window.innerWidth * 0.25
              ? 'right'
              : 'center',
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

  const handleHeaderPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    startWindowDrag(e, true);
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

  let dockState: PixelDockState = 'idle';
  if (errorMessage || desktopActionState === 'emergency_stopped' || desktopActionState === 'halted_window_changed') {
    dockState = 'error';
  } else if (hasActiveApproval || hasActiveDesktopApproval || activePlan?.status === 'AWAITING_APPROVAL') {
    dockState = 'awaiting_approval';
  } else if (isPaused) {
    dockState = 'paused';
  } else if (isPlanning) {
    dockState = 'planning';
  } else if (isCapturing) {
    dockState = 'recording';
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

  const screenCaptureLabel =
    screenCaptureStatus === 'streaming'
      ? 'SCREEN CAPTURE LIVE'
      : screenCaptureStatus === 'connecting'
        ? 'SCREEN CAPTURE STARTING'
        : screenCaptureStatus === 'error'
          ? 'SCREEN CAPTURE ERROR'
          : screenCaptureStatus === 'fallback'
            ? 'SCREEN CAPTURE UNAVAILABLE'
            : 'SCREEN CAPTURE WAITING';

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

  const pixelDockNode = (
    <div
      className="mini-hud-pixel-anchor"
      onPointerDown={(e) => {
        startWindowDrag(e, false);
      }}
      title="Drag black Pixel Dock anywhere · Press X twice to reset to top-center"
    >
      <PixelAssistantDock
        state={dockState}
        amplitude={micAmplitude}
        interactive={isOrbOnly}
        onCoreClick={() => {
          if (suppressNextOrbClickRef.current) {
            suppressNextOrbClickRef.current = false;
            return;
          }
          setIsOrbOnly((prev) => !prev);
        }}
        coreAriaLabel={
          isOrbOnly ? 'Open Mini-HUD transcript bubble' : 'Toggle Mini-HUD transcript bubble'
        }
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
  );

  const hudMarkup = (
    <aside
      className={`mini-hud-floating-dock ${isOrbOnly ? 'is-orb-only' : ''} ${
        pipContainer ? 'is-pip-hosted' : ''
      } ${isDesktopApp ? 'is-desktop-window' : ''} is-place-${dockPlacement.vertical} is-align-${
        dockPlacement.horizontal
      }`}
      aria-label="Emerald Vortex Mini-HUD"
      style={
        pipContainer || isDesktopApp
          ? undefined
          : { transform: `translate3d(calc(-50% + ${dragOffset.x}px), ${dragOffset.y}px, 0)` }
      }
    >
      {dockPlacement.vertical === 'below' && pixelDockNode}

      {!isOrbOnly && (
        <div
          className={`mini-hud-pill mini-hud-glass ${hasActiveApproval ? 'is-awaiting-approval' : ''} ${
            isCapturing ? 'is-listening' : isPlanning ? 'is-planning' : isSpeaking ? 'is-speaking' : ''
          } ${errorMessage ? 'is-error' : ''}`}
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
                <span className="mini-hud-subtitle">AcademiaAI // TONY Prism HUD</span>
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
                aria-label="Minimize to pixel dock"
                title="Collapse to pixel dock"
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
                <span
                  className={`mini-hud-ctx-badge ${
                    screenCaptureStatus === 'streaming'
                      ? 'is-on'
                      : screenCaptureStatus === 'error' || screenCaptureStatus === 'fallback'
                        ? 'is-error'
                        : 'is-pending'
                  }`}
                  title={screenCaptureError || 'Screen Context consent is enabled.'}
                  aria-label={
                    screenCaptureError
                      ? `${screenCaptureLabel}: ${screenCaptureError}`
                      : screenCaptureLabel
                  }
                >
                  {screenCaptureLabel}
                </span>
                {(screenCaptureStatus === 'error' || screenCaptureStatus === 'fallback') &&
                  screenCaptureError && (
                    <span className="mini-hud-capture-error" title={screenCaptureError}>
                      {screenCaptureError}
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
              {onToggleWakeWord && (
                <button
                  type="button"
                  className={`mini-hud-meta-btn ${wakeWordEnabled ? 'is-wake-active' : ''}`}
                  onClick={onToggleWakeWord}
                  aria-label="Toggle Hey Tony wake word"
                  title="Say 'Hey' or 'Tony' anytime to wake"
                >
                  {wakeWordEnabled ? 'Hey Tony ON' : 'Wake OFF'}
                </button>
              )}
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
                <span className="thinking-dot" aria-hidden="true" /> Analyzing request...
                {onCancelCommand && (
                  <button
                    type="button"
                    className="mini-hud-cancel-btn"
                    onClick={onCancelCommand}
                    aria-label="Cancel the current request"
                  >
                    Cancel
                  </button>
                )}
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

          {/* File / Folder Delete Explicit Permission Gate */}
          {pendingFileDelete && (
            <div
              className="mini-hud-desktop-action-bar"
              role="region"
              aria-label="Confirm file or folder deletion"
            >
              <div className="mini-hud-approval-meta">
                <span className="mini-hud-approval-level">DELETE PERMISSION</span>
                <span className="mini-hud-approval-tool">{pendingFileDelete.message}</span>
              </div>
              <div className="mini-hud-approval-actions">
                {onConfirmFileDelete && (
                  <>
                    <button
                      type="button"
                      className="mini-hud-appr-btn btn-reject"
                      onClick={() => onConfirmFileDelete(true)}
                      aria-label="Approve permanent delete"
                    >
                      Approve Delete
                    </button>
                    <button
                      type="button"
                      className="mini-hud-appr-btn btn-details"
                      onClick={() => onConfirmFileDelete(false)}
                      aria-label="Cancel file delete"
                    >
                      Cancel
                    </button>
                  </>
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
              ref={promptInputRef}
              type="text"
              className="mini-hud-prompt-input"
              value={promptInput}
              onChange={(e) => setPromptInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && isSubmittingCommand && onCancelCommand) {
                  e.preventDefault();
                  onCancelCommand();
                }
              }}
              placeholder="Ask anything..."
              aria-label="Mini-HUD command prompt"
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

          {/* Bottom flowing silver voice-activity ribbon */}
          <div
            className={`mini-hud-ribbon-wrap ${isCapturing || isSpeaking || isPlanning ? 'is-live-wave' : ''}`}
            aria-hidden="true"
          >
            <svg
              className={`mini-hud-ribbon-svg ${
                hasActiveApproval ? 'ribbon-amber' : errorMessage ? 'ribbon-rose' : 'ribbon-prism'
              }`}
              viewBox="0 0 360 28"
              preserveAspectRatio="none"
            >
              <defs>
                <linearGradient id="mini-ribbon-grad" x1="0%" y1="0%" x2="100%" y2="0%">
                  <stop offset="0%" stopColor="currentColor" stopOpacity="0.18" />
                  <stop offset="32%" stopColor="#e5e7eb" stopOpacity="0.96" />
                  <stop offset="68%" stopColor="#9ca3af" stopOpacity="0.95" />
                  <stop offset="100%" stopColor="#d1d5db" stopOpacity="0.45" />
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
                stroke="#e5e7eb"
                strokeWidth="0.9"
                strokeLinecap="round"
                opacity="0.42"
              />
            </svg>
          </div>
        </div>
      )}

      {dockPlacement.vertical === 'above' && pixelDockNode}
    </aside>
  );

  if (pipContainer) {
    return createPortal(hudMarkup, pipContainer);
  }

  return hudMarkup;
};

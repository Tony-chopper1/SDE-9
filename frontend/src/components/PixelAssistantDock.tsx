import React from 'react';
import { MicPermissionState, RecordingState } from '../types/speech';
import { TTSProviderKind } from '../hooks/useSpeechOutput';

export type PixelDockState =
  | 'idle'
  | 'recording'
  | 'paused'
  | 'planning'
  | 'speaking'
  | 'awaiting_approval'
  | 'error';

export interface PixelAssistantDockProps {
  dockState: PixelDockState;
  statusHeadline: string;
  recordingState: RecordingState;
  micPermission?: MicPermissionState;
  micAmplitude?: number;
  voiceReplyEnabled: boolean;
  isSpeaking?: boolean;
  ttsProvider?: TTSProviderKind;
  isScreenContextEnabled: boolean;
  activeAppName?: string | null;
  hasReadableContent?: boolean;
  isCollapsed: boolean;
  isMockMode?: boolean;
  supportsDocPiP?: boolean;
  isPipHosted?: boolean;
  onToggleMic: () => void;
  onToggleVoiceReply: () => void;
  onStopSpeaking?: () => void;
  onToggleScreenContext: () => void;
  onReadAloud?: () => void;
  onToggleCollapse: () => void;
  onTogglePip?: () => void;
  onExpandToStudio: () => void;
  onCloseHud: () => void;
  onDragStart?: (e: React.PointerEvent<HTMLDivElement>) => void;
  onResetPosition?: () => void;
}

export const PixelAssistantDock: React.FC<PixelAssistantDockProps> = ({
  dockState,
  statusHeadline,
  recordingState,
  micPermission = 'prompt',
  micAmplitude = 0,
  voiceReplyEnabled,
  isSpeaking = false,
  ttsProvider = 'idle',
  isScreenContextEnabled,
  activeAppName = null,
  hasReadableContent = false,
  isCollapsed,
  isMockMode = false,
  supportsDocPiP = false,
  isPipHosted = false,
  onToggleMic,
  onToggleVoiceReply,
  onStopSpeaking,
  onToggleScreenContext,
  onReadAloud,
  onToggleCollapse,
  onTogglePip,
  onExpandToStudio,
  onCloseHud,
  onDragStart,
  onResetPosition,
}) => {
  const isCapturing = recordingState === 'recording';
  const isPaused = recordingState === 'paused';
  const clampedAmp = Math.max(0, Math.min(1, micAmplitude));

  const micVisibleLabel = isCapturing ? 'Listening' : isPaused ? 'Paused' : 'Mic';
  const micAriaLabel = isCapturing
    ? 'Listening: Pause or stop microphone capture'
    : isPaused
      ? 'Paused: Resume microphone capture'
      : 'Mic: Start microphone capture';

  const speakerVisibleLabel = isSpeaking
    ? 'Barge-In'
    : voiceReplyEnabled && ttsProvider === 'kokoro'
      ? 'Neural'
      : 'Speaker';
  const speakerAriaLabel = isSpeaking
    ? 'Interrupt assistant voice reply (Barge-In)'
    : voiceReplyEnabled
      ? `${speakerVisibleLabel}: Disable spoken voice replies`
      : 'Speaker: Enable spoken voice replies';

  const screenVisibleLabel = isScreenContextEnabled ? 'Screen ON' : 'Screen';
  const screenAriaLabel = isScreenContextEnabled
    ? 'Screen ON: Toggle Mini-HUD Screen Context (currently ON, Alt+C)'
    : 'Screen OFF: Toggle Mini-HUD Screen Context (currently OFF, Alt+C)';

  const handleSpeakerClick = () => {
    if (isSpeaking && onStopSpeaking) {
      onStopSpeaking();
    } else {
      onToggleVoiceReply();
    }
  };

  return (
    <div
      className={`pixel-assistant-dock dock-state-${dockState} ${isCollapsed ? 'is-collapsed' : 'is-expanded'}`}
      data-dock-state={dockState}
      role="toolbar"
      aria-label="Pixel Assistant Dock"
      onPointerDown={(e) => {
        const target = e.target as HTMLElement;
        if (!target.closest('button, input, form, select, a')) {
          onDragStart?.(e);
        }
      }}
    >
      {/* Left: Drag Handle + Compact Pixel Status Beacon */}
      <div
        className="pixel-dock-lead"
        onDoubleClick={() => onResetPosition?.()}
        title="Drag to reposition dock (double-click to re-center)"
      >
        <span className="pixel-dock-grip" aria-hidden="true">
          <span className="pixel-dot" />
          <span className="pixel-dot" />
          <span className="pixel-dot" />
          <span className="pixel-dot" />
        </span>

        <div
          className={`pixel-dock-beacon state-${dockState}`}
          aria-hidden="true"
          style={{
            boxShadow: isCapturing
              ? `0 0 ${Math.round(10 + clampedAmp * 14)}px rgba(34, 197, 94, 0.85)`
              : undefined,
          }}
        >
          <span className="pixel-beacon-core" />
        </div>

        <div className="pixel-dock-status-meta">
          <div className="pixel-dock-title-row">
            <span className="pixel-dock-status-text">{statusHeadline}</span>
            {isMockMode && (
              <span className="mini-hud-demo-tag" aria-label="Mock demo mode active">
                DEMO
              </span>
            )}
          </div>
          <span className="pixel-dock-subtitle">
            {isScreenContextEnabled && activeAppName
              ? `Screen: ${activeAppName}`
              : 'AcademiaAI // Emerald Vortex Mini-HUD'}
          </span>
        </div>
      </div>

      {/* Center: 3 Primary Quick Controls (Mic, Speaker, Screen Reader) */}
      <div className="pixel-dock-controls" role="group" aria-label="Assistant quick controls">
        {/* 1. Microphone Control */}
        <button
          type="button"
          className={`pixel-dock-btn dock-mic ${isCapturing ? 'is-active' : ''} ${isPaused ? 'is-paused' : ''} ${
            micPermission === 'denied' ? 'is-denied' : ''
          }`}
          onClick={onToggleMic}
          aria-label={micAriaLabel}
          aria-pressed={isCapturing || isPaused}
          title="Microphone capture (Alt+R / Alt+P)"
        >
          <svg
            viewBox="0 0 24 24"
            width="14"
            height="14"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            aria-hidden="true"
          >
            <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
            <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
            <line x1="12" y1="19" x2="12" y2="22" />
          </svg>
          <span className="pixel-dock-btn-label">
            {micVisibleLabel}
          </span>
        </button>

        {/* 2. Speaker / Neural TTS & Barge-In Control */}
        <button
          type="button"
          className={`pixel-dock-btn dock-speaker ${voiceReplyEnabled ? 'is-active' : ''} ${
            isSpeaking ? 'is-speaking' : ''
          }`}
          onClick={handleSpeakerClick}
          aria-label={speakerAriaLabel}
          aria-pressed={voiceReplyEnabled}
          title={
            isSpeaking
              ? 'Click to interrupt speech (Barge-In)'
              : 'Toggle spoken replies (Kokoro Neural TTS / Browser Speech)'
          }
        >
          <svg
            viewBox="0 0 24 24"
            width="14"
            height="14"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            aria-hidden="true"
          >
            <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
            {voiceReplyEnabled || isSpeaking ? (
              <>
                <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
                <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />
              </>
            ) : (
              <line x1="22" y1="9" x2="16" y2="15" />
            )}
          </svg>
          <span className="pixel-dock-btn-label">
            {speakerVisibleLabel}
          </span>
        </button>

        {/* 3. Screen Reader (Opt-in Screen Context Switch + Optional Accessible Read Aloud) */}
        <div className="pixel-dock-screen-group">
          <button
            type="button"
            role="switch"
            aria-checked={isScreenContextEnabled}
            className={`pixel-dock-btn dock-screen-reader ${isScreenContextEnabled ? 'is-active' : ''}`}
            onClick={onToggleScreenContext}
            aria-label={screenAriaLabel}
            title="Toggle opt-in Screen Context extraction (Alt+C)"
          >
            <svg
              viewBox="0 0 24 24"
              width="14"
              height="14"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              aria-hidden="true"
            >
              <rect x="2" y="3" width="20" height="14" rx="2" />
              <path d="M8 21h8" />
              <path d="M12 17v4" />
            </svg>
            <span className="pixel-dock-btn-label">
              {screenVisibleLabel}
            </span>
          </button>

          {onReadAloud && (
            <button
              type="button"
              className="pixel-dock-icon-btn dock-read-aloud"
              onClick={onReadAloud}
              disabled={!hasReadableContent}
              aria-label="Read latest reply aloud"
              title="Read latest reply or transcript aloud (accessible speech)"
            >
              <span aria-hidden="true">Aa</span>
            </button>
          )}
        </div>
      </div>

      {/* Right: Window & Collapse Controls */}
      <div className="pixel-dock-window-controls">
        {supportsDocPiP && onTogglePip && (
          <button
            type="button"
            className={`mini-hud-ctrl-btn ${isPipHosted ? 'is-active' : ''}`}
            onClick={onTogglePip}
            aria-label={isPipHosted ? 'Dock Mini-HUD back in window' : 'Pop out floating desktop window'}
            title={isPipHosted ? 'Dock back in tab' : 'Float always-on-top over desktop'}
          >
            <span aria-hidden="true">⧉</span>
          </button>
        )}
        <button
          type="button"
          className="mini-hud-ctrl-btn"
          onClick={onToggleCollapse}
          aria-label={isCollapsed ? 'Open Mini-HUD transcript bubble' : 'Minimize to orb only'}
          aria-expanded={!isCollapsed}
          title={isCollapsed ? 'Open Mini-HUD transcript bubble' : 'Collapse to compact Pixel Dock'}
        >
          <span aria-hidden="true">{isCollapsed ? '▾' : '▴'}</span>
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
          title="Return to Studio or hide Mini-HUD"
        >
          <span aria-hidden="true">×</span>
        </button>
      </div>
    </div>
  );
};

import React from 'react';

export type PixelDockState =
  | 'idle'
  | 'recording'
  | 'paused'
  | 'planning'
  | 'awaiting_approval'
  | 'error';

export interface PixelAssistantDockProps {
  state: PixelDockState;
  amplitude?: number;
  interactive?: boolean;
  onCoreClick?: () => void;
  coreAriaLabel?: string;
  micActive?: boolean;
  micLabel?: string;
  onToggleMic?: () => void;
  voiceReplyEnabled?: boolean;
  isSpeaking?: boolean;
  onToggleVoiceReply?: () => void;
  isScreenContextEnabled?: boolean;
  onToggleScreenContext?: () => void;
}

/**
 * Crisp 8-bit / Prism-Cyber Pixel Dock replacing the circular orb.
 * Shows an interactive pixel core tile + 3 dock buttons: Mic, Speaker, and Screen Reader.
 */
export const PixelAssistantDock: React.FC<PixelAssistantDockProps> = ({
  state,
  amplitude = 0,
  interactive = false,
  onCoreClick,
  coreAriaLabel = 'Open Mini-HUD transcript bubble',
  micActive = false,
  micLabel = 'Toggle microphone',
  onToggleMic,
  voiceReplyEnabled = false,
  isSpeaking = false,
  onToggleVoiceReply,
  isScreenContextEnabled = false,
  onToggleScreenContext,
}) => {
  const safeAmplitude = Number.isFinite(amplitude) ? Math.max(0, Math.min(1, amplitude)) : 0;
  const dockStyle = {
    '--pixel-amp': safeAmplitude.toFixed(3),
  } as React.CSSProperties;

  const coreBadgeContent = (
    <>
      <span className="pixel-dock-led-matrix" aria-hidden="true">
        <svg
          className="pixel-art-svg"
          viewBox="0 0 12 12"
          shapeRendering="crispEdges"
          width="14"
          height="14"
        >
          {/* Compact Pixel AI Prism Crest */}
          <rect x="4" y="1" width="4" height="1" className="px-hi" />
          <rect x="2" y="2" width="2" height="1" className="px-mid" />
          <rect x="4" y="2" width="4" height="1" className="px-core" />
          <rect x="8" y="2" width="2" height="1" className="px-mid" />
          <rect x="1" y="3" width="1" height="6" className="px-mid" />
          <rect x="2" y="3" width="8" height="6" className="px-fill" />
          <rect x="10" y="3" width="1" height="6" className="px-mid" />
          <rect x="3" y="5" width="2" height="2" className="px-eye" />
          <rect x="7" y="5" width="2" height="2" className="px-eye" />
          <rect x="4" y="8" width="4" height="1" className="px-hi" />
          <rect x="2" y="9" width="8" height="1" className="px-mid" />
          <rect x="4" y="10" width="4" height="1" className="px-hi" />
        </svg>
      </span>
      <span className={`pixel-dock-status-dot state-${state}`} aria-hidden="true" />
    </>
  );

  return (
    <div
      className={`pixel-dock state-${state}`}
      style={dockStyle}
      role="group"
      aria-label="Tony Pixel Dock controls"
    >
      {interactive && onCoreClick ? (
        <button
          type="button"
          className="pixel-dock-core is-interactive"
          onClick={onCoreClick}
          aria-label={coreAriaLabel}
          title="Open glass transcript box (or drag dock to move)"
        >
          {coreBadgeContent}
        </button>
      ) : (
        <button
          type="button"
          className="pixel-dock-core"
          onClick={onCoreClick}
          aria-label={coreAriaLabel}
          title="Collapse to pixel dock (or drag dock to move)"
        >
          {coreBadgeContent}
        </button>
      )}

      <span className="pixel-dock-divider" aria-hidden="true" />

      <div className="pixel-dock-buttons" role="toolbar" aria-label="Dock quick controls">
        {/* 1. Microphone Button */}
        <button
          type="button"
          data-pixel-btn="mic"
          className={`pixel-dock-btn btn-mic ${micActive ? 'is-active' : ''} ${
            state === 'paused' ? 'is-paused' : ''
          }`}
          onClick={onToggleMic}
          aria-label={micLabel}
          aria-pressed={micActive}
          title={micLabel}
        >
          <svg
            className="pixel-art-svg"
            viewBox="0 0 16 16"
            shapeRendering="crispEdges"
            aria-hidden="true"
          >
            <rect x="6" y="2" width="4" height="1" fill="currentColor" />
            <rect x="5" y="3" width="6" height="5" fill="currentColor" />
            <rect x="6" y="8" width="4" height="1" fill="currentColor" />
            <rect x="3" y="6" width="1" height="3" fill="currentColor" />
            <rect x="12" y="6" width="1" height="3" fill="currentColor" />
            <rect x="4" y="9" width="8" height="1" fill="currentColor" />
            <rect x="7" y="10" width="2" height="3" fill="currentColor" />
            <rect x="5" y="13" width="6" height="1" fill="currentColor" />
          </svg>
        </button>

        {/* 2. Speaker Button */}
        <button
          type="button"
          data-pixel-btn="speaker"
          className={`pixel-dock-btn btn-speaker ${voiceReplyEnabled ? 'is-active' : ''} ${
            isSpeaking ? 'is-speaking' : ''
          }`}
          onClick={onToggleVoiceReply}
          aria-label={
            isSpeaking
              ? 'Interrupt assistant voice reply (Barge-In)'
              : voiceReplyEnabled
                ? 'Disable spoken voice replies'
                : 'Enable spoken voice replies'
          }
          aria-pressed={voiceReplyEnabled || isSpeaking}
          title={
            isSpeaking
              ? 'Stop speaking (Barge-in)'
              : voiceReplyEnabled
                ? 'Speaker voice ON'
                : 'Speaker voice OFF'
          }
        >
          <svg
            className="pixel-art-svg"
            viewBox="0 0 16 16"
            shapeRendering="crispEdges"
            aria-hidden="true"
          >
            <rect x="2" y="6" width="3" height="4" fill="currentColor" />
            <rect x="5" y="4" width="2" height="8" fill="currentColor" />
            <rect x="7" y="3" width="2" height="10" fill="currentColor" />
            <rect x="10" y="6" width="1" height="4" fill="currentColor" opacity={voiceReplyEnabled || isSpeaking ? 1 : 0.35} />
            <rect x="12" y="4" width="1" height="8" fill="currentColor" opacity={voiceReplyEnabled || isSpeaking ? 1 : 0.22} />
          </svg>
        </button>

        {/* 3. Screen Reader Button */}
        <button
          type="button"
          data-pixel-btn="screen"
          className={`pixel-dock-btn btn-screen ${isScreenContextEnabled ? 'is-active' : ''}`}
          onClick={onToggleScreenContext}
          aria-label={`Toggle Mini-HUD Screen Context (currently ${
            isScreenContextEnabled ? 'ON' : 'OFF'
          }, Alt+C)`}
          aria-pressed={isScreenContextEnabled}
          title={
            isScreenContextEnabled
              ? 'Screen Reader ON (reads apps & screen)'
              : 'Screen Reader OFF (enable to read screen)'
          }
        >
          <svg
            className="pixel-art-svg"
            viewBox="0 0 16 16"
            shapeRendering="crispEdges"
            aria-hidden="true"
          >
            <rect x="2" y="3" width="12" height="1" fill="currentColor" />
            <rect x="1" y="4" width="1" height="6" fill="currentColor" />
            <rect x="14" y="4" width="1" height="6" fill="currentColor" />
            <rect x="2" y="10" width="12" height="1" fill="currentColor" />
            <rect x="5" y="6" width="6" height="2" fill="currentColor" opacity={isScreenContextEnabled ? 1 : 0.4} />
            <rect x="7" y="11" width="2" height="2" fill="currentColor" />
            <rect x="4" y="13" width="8" height="1" fill="currentColor" />
          </svg>
        </button>
      </div>
    </div>
  );
};

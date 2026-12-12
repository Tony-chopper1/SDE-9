import React, { useMemo } from 'react';

export type VortexOrbState =
  | 'idle'
  | 'recording'
  | 'paused'
  | 'planning'
  | 'awaiting_approval'
  | 'error';

export interface EmeraldVortexOrbProps {
  state: VortexOrbState;
  size?: 'sm' | 'lg';
  amplitude?: number;
  interactive?: boolean;
  onCoreClick?: () => void;
  coreAriaLabel?: string;
  coreAriaPressed?: boolean;
  disabled?: boolean;
  showSatellites?: boolean;
  micActive?: boolean;
  micLabel?: string;
  onToggleMic?: () => void;
  voiceReplyEnabled?: boolean;
  isSpeaking?: boolean;
  onToggleVoiceReply?: () => void;
  isScreenContextEnabled?: boolean;
  onToggleScreenContext?: () => void;
}

export const EmeraldVortexOrb: React.FC<EmeraldVortexOrbProps> = ({
  state,
  size = 'lg',
  amplitude = 0,
  interactive = false,
  onCoreClick,
  coreAriaLabel = 'Emerald Vortex Agent Orb',
  coreAriaPressed,
  disabled = false,
  showSatellites = false,
  micActive = false,
  micLabel = 'Toggle microphone capture',
  onToggleMic,
  voiceReplyEnabled = false,
  isSpeaking = false,
  onToggleVoiceReply,
  isScreenContextEnabled = false,
  onToggleScreenContext,
}) => {
  const clampedAmp = Math.max(0, Math.min(1, amplitude));
  const glowScale = useMemo(() => {
    const base = state === 'recording' ? 1.05 : 1;
    return Number((base + clampedAmp * 0.14).toFixed(3));
  }, [state, clampedAmp]);

  const orbStateClass = `vortex-state-${state}`;
  const sizeClass = size === 'sm' ? 'vortex-size-sm' : 'vortex-size-lg';

  const coreContent = (
    <>
      <div
        className="vortex-outer-aura"
        aria-hidden="true"
        style={{ transform: `scale(${glowScale})` }}
      />
      <div className="vortex-obsidian-ring" aria-hidden="true">
        <svg
          className="vortex-portal-svg"
          viewBox="0 0 120 120"
          fill="none"
          aria-hidden="true"
        >
          <defs>
            <radialGradient id={`vortex-core-${size}`} cx="50%" cy="50%" r="50%">
              <stop offset="0%" stopColor="var(--vortex-core-inner, #6ee7b7)" stopOpacity="0.95" />
              <stop offset="45%" stopColor="var(--vortex-core-mid, #10b981)" stopOpacity="0.6" />
              <stop offset="85%" stopColor="#042f2e" stopOpacity="0.88" />
              <stop offset="100%" stopColor="#070a0f" stopOpacity="1" />
            </radialGradient>
          </defs>
          <circle cx="60" cy="60" r="52" fill={`url(#vortex-core-${size})`} />
          <path
            className="vortex-swirl-arc arc-1"
            d="M60 12 A48 48 0 0 1 106 68"
            stroke="currentColor"
            strokeWidth="2.4"
            strokeLinecap="round"
          />
          <path
            className="vortex-swirl-arc arc-2"
            d="M22 36 A42 42 0 0 1 92 28"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            opacity="0.82"
          />
          <path
            className="vortex-swirl-arc arc-3"
            d="M96 86 A40 40 0 0 1 20 76"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
            opacity="0.72"
          />
          <circle
            cx="60"
            cy="60"
            r="22"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeDasharray="6 5"
            opacity="0.75"
          />
          <circle cx="60" cy="60" r="9" fill="currentColor" opacity="0.9" />
        </svg>
      </div>
    </>
  );

  return (
    <div
      className={`emerald-vortex-orb-wrapper ${sizeClass} ${orbStateClass}`}
      data-vortex-state={state}
    >
      {interactive && onCoreClick ? (
        <button
          type="button"
          className={`vortex-core-trigger ${sizeClass} ${orbStateClass}`}
          onClick={onCoreClick}
          disabled={disabled}
          aria-label={coreAriaLabel}
          aria-pressed={coreAriaPressed}
        >
          {coreContent}
        </button>
      ) : (
        <div className={`vortex-core-display ${sizeClass} ${orbStateClass}`} aria-hidden="true">
          {coreContent}
        </div>
      )}

      {showSatellites && (
        <div className="vortex-satellites-ring" role="group" aria-label="Orb quick controls">
          {/* 1. Top: Microphone Toggle */}
          <button
            type="button"
            className={`vortex-satellite sat-top ${micActive ? 'is-active' : ''}`}
            onClick={onToggleMic}
            aria-label={micLabel}
            aria-pressed={micActive}
            title="Start / Pause / Stop Capture (Alt+R)"
          >
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
              <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
              <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
              <line x1="12" y1="19" x2="12" y2="22" />
            </svg>
          </button>

          {/* 2. Bottom-Left: Voice Reply / Instant Barge-In Toggle */}
          <button
            type="button"
            className={`vortex-satellite sat-bottom-left ${voiceReplyEnabled ? 'is-active' : ''} ${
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
            aria-pressed={voiceReplyEnabled}
            title={isSpeaking ? 'Click to interrupt speech (Barge-In)' : 'Toggle Spoken Reply / Barge-In'}
          >
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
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
          </button>

          {/* 3. Bottom-Right: Screen Context Opt-In Toggle (strictly OFF by default) */}
          <button
            type="button"
            className={`vortex-satellite sat-bottom-right ${isScreenContextEnabled ? 'is-active' : ''}`}
            onClick={onToggleScreenContext}
            aria-label={`Toggle Mini-HUD Screen Context (currently ${isScreenContextEnabled ? 'ON' : 'OFF'}, Alt+C)`}
            aria-pressed={isScreenContextEnabled}
            title="Toggle Screen Context Opt-In (Alt+C)"
          >
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
              <polygon points="12 2 2 7 12 12 22 7 12 2" />
              <polyline points="2 12 12 17 22 12" />
              <polyline points="2 17 12 22 22 17" />
            </svg>
          </button>
        </div>
      )}
    </div>
  );
};

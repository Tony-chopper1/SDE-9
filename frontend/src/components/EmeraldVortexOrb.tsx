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

const VORTEX_PARTICLE_ANGLES = [12, 46, 84, 122, 158, 198, 232, 268, 304, 340];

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
    const base = state === 'recording' ? 1.06 : 1;
    return Number((base + clampedAmp * 0.16).toFixed(3));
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
      <div className="vortex-energy-halo-ring" aria-hidden="true" />
      <div className="vortex-particles-layer" aria-hidden="true">
        {VORTEX_PARTICLE_ANGLES.map((angle, idx) => (
          <span
            key={angle}
            className={`vortex-particle particle-tier-${(idx % 3) + 1}`}
            style={{
              ['--particle-angle' as string]: `${angle}deg`,
              ['--particle-delay' as string]: `${(idx * -0.45).toFixed(2)}s`,
            }}
          />
        ))}
      </div>
      <div className="vortex-obsidian-ring" aria-hidden="true">
        <div className="vortex-inner-energy-rim" />
        <svg
          className="vortex-portal-svg"
          viewBox="0 0 120 120"
          fill="none"
          aria-hidden="true"
        >
          <defs>
            <radialGradient id={`vortex-core-${size}`} cx="50%" cy="50%" r="52%">
              <stop offset="0%" stopColor="var(--vortex-core-inner, #a7f3d0)" stopOpacity="0.98" />
              <stop offset="22%" stopColor="var(--vortex-core-mid, #10b981)" stopOpacity="0.82" />
              <stop offset="56%" stopColor="#065f46" stopOpacity="0.68" />
              <stop offset="84%" stopColor="#031a17" stopOpacity="0.95" />
              <stop offset="100%" stopColor="#05080d" stopOpacity="1" />
            </radialGradient>
            <linearGradient id={`vortex-plasma-${size}`} x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" stopColor="var(--vortex-core-inner, #a7f3d0)" stopOpacity="0.95" />
              <stop offset="55%" stopColor="var(--vortex-color, #22c55e)" stopOpacity="0.88" />
              <stop offset="100%" stopColor="var(--vortex-core-mid, #2dd4bf)" stopOpacity="0.15" />
            </linearGradient>
            <linearGradient id={`vortex-edge-${size}`} x1="100%" y1="0%" x2="0%" y2="100%">
              <stop offset="0%" stopColor="var(--vortex-core-mid, #2dd4bf)" stopOpacity="0.9" />
              <stop offset="65%" stopColor="var(--vortex-color, #22c55e)" stopOpacity="0.45" />
              <stop offset="100%" stopColor="#042f2e" stopOpacity="0" />
            </linearGradient>
          </defs>

          {/* Deep Obsidian-Emerald Backdrop Sphere */}
          <circle cx="60" cy="60" r="54" fill={`url(#vortex-core-${size})`} />

          {/* Outer Swirling Vortex Arms */}
          <g className="vortex-spiral-outer">
            <path
              d="M60 9 C89 9 111 32 109 61 C107 82 91 96 74 96"
              stroke={`url(#vortex-plasma-${size})`}
              strokeWidth="4.4"
              strokeLinecap="round"
            />
            <path
              d="M111 60 C111 89 88 111 59 109 C38 107 24 91 24 74"
              stroke={`url(#vortex-edge-${size})`}
              strokeWidth="3.8"
              strokeLinecap="round"
            />
            <path
              d="M60 111 C31 111 9 88 11 59 C13 38 29 24 46 24"
              stroke={`url(#vortex-plasma-${size})`}
              strokeWidth="4"
              strokeLinecap="round"
              opacity="0.86"
            />
            <path
              d="M9 60 C9 31 32 9 61 11 C82 13 96 29 96 46"
              stroke={`url(#vortex-edge-${size})`}
              strokeWidth="3.2"
              strokeLinecap="round"
              opacity="0.8"
            />
          </g>

          {/* Counter-Rotating Inner Holographic Filaments */}
          <g className="vortex-spiral-inner">
            <path
              d="M60 22 C82 22 97 41 92 64 C88 79 75 88 61 88"
              stroke="var(--vortex-core-inner, #a7f3d0)"
              strokeWidth="2.3"
              strokeLinecap="round"
              opacity="0.88"
            />
            <path
              d="M60 98 C38 98 23 79 28 56 C32 41 45 32 59 32"
              stroke="var(--vortex-core-mid, #2dd4bf)"
              strokeWidth="2.1"
              strokeLinecap="round"
              opacity="0.78"
            />
            <circle
              cx="60"
              cy="60"
              r="28"
              stroke="var(--vortex-core-inner, #6ee7b7)"
              strokeWidth="1.2"
              strokeDasharray="7 5"
              opacity="0.65"
            />
          </g>

          {/* Core Singularity & Luminous Center Flare */}
          <g className="vortex-core-singularity">
            <circle cx="60" cy="60" r="19" fill="#041513" opacity="0.68" />
            <circle
              cx="60"
              cy="60"
              r="14"
              stroke="var(--vortex-core-inner, #a7f3d0)"
              strokeWidth="1.5"
              opacity="0.72"
            />
            <circle cx="60" cy="60" r="7.5" fill="var(--vortex-core-inner, #d1fae5)" opacity="0.96" />
          </g>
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

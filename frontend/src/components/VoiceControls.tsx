import React, { useState } from 'react';
import { RecordingState, MicPermissionState } from '../types/speech';
import { EventStreamStatus } from '../api_client';
import { EmeraldVortexOrb, VortexOrbState } from './EmeraldVortexOrb';
import { PlanStatus } from '../types/workflow';
import { TTSProviderKind } from '../hooks/useSpeechOutput';

export interface VoiceControlsProps {
  isRecording: boolean;
  onToggleRecording: () => void;
  errorMessage?: string;
  onDismissError?: () => void;

  // Week 2 Extensions:
  recordingState?: RecordingState;
  isPaused?: boolean;
  isLoading?: boolean;
  isOffline?: boolean;
  onPause?: () => void;
  onResume?: () => void;
  onStop?: () => void;
  micPermission?: MicPermissionState;

  // Week 3 Extensions:
  streamStatus?: EventStreamStatus;

  // Week 4 Emerald Vortex HUD Extensions:
  micAmplitude?: number;
  workflowStatus?: PlanStatus | null;
  hasPendingApproval?: boolean;
  isScreenContextEnabled?: boolean;
  onSubmitCommand?: (text: string) => void;
  isSubmittingCommand?: boolean;
  assistantReply?: string | null;
  voiceReplyEnabled?: boolean;
  isSpeaking?: boolean;
  ttsProvider?: TTSProviderKind;
  onToggleVoiceReply?: () => void;
  onStopSpeaking?: () => void;
}

export const VoiceControls: React.FC<VoiceControlsProps> = ({
  isRecording,
  onToggleRecording,
  errorMessage,
  onDismissError,
  recordingState,
  isPaused = false,
  isLoading = false,
  isOffline = false,
  onPause,
  onResume,
  onStop,
  micPermission = 'prompt',
  streamStatus,
  micAmplitude = 0,
  workflowStatus = null,
  hasPendingApproval = false,
  isScreenContextEnabled = false,
  onSubmitCommand,
  isSubmittingCommand = false,
  assistantReply = null,
  voiceReplyEnabled = false,
  isSpeaking = false,
  ttsProvider = 'idle',
  onToggleVoiceReply,
  onStopSpeaking,
}) => {
  const [commandInput, setCommandInput] = useState('');

  // Determine effective state: explicit recordingState takes precedence; fallback to boolean props
  const effectiveState: RecordingState =
    recordingState ?? (isRecording ? (isPaused ? 'paused' : 'recording') : 'idle');

  const isCapturing = effectiveState === 'recording';
  const isSuspended = effectiveState === 'paused';
  const isIdle = effectiveState === 'idle';

  const displayStatus = isCapturing ? 'RECORDING' : isSuspended ? 'PAUSED' : 'STANDBY';

  const isPlanning = workflowStatus === 'PLANNING' || workflowStatus === 'EXECUTING';
  const isAwaitingApproval = hasPendingApproval || workflowStatus === 'AWAITING_APPROVAL';

  let orbState: VortexOrbState = 'idle';
  if (errorMessage) {
    orbState = 'error';
  } else if (isAwaitingApproval) {
    orbState = 'awaiting_approval';
  } else if (isSuspended) {
    orbState = 'paused';
  } else if (isPlanning) {
    orbState = 'planning';
  } else if (isCapturing) {
    orbState = 'recording';
  }

  const handleCommandSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const clean = commandInput.trim();
    if (!clean || !onSubmitCommand || isSubmittingCommand) return;
    onSubmitCommand(clean);
    setCommandInput('');
  };

  return (
    <section className="voice-controls-card" aria-label="Voice Capture Controls">
      <div className="card-header">
        <div>
          <span className="section-eyebrow">VOICE CAPTURE</span>
          <h2 className="card-title">Recording Studio</h2>
        </div>

        <div className="card-header-badges">
          {/* Accessible Stream Connection Status Badge (when available) */}
          {streamStatus && (
            <div
              className={`stream-status-badge stream-${streamStatus.toLowerCase()}`}
              role="status"
              aria-label={`Event stream: ${streamStatus}`}
            >
              <span
                className={`stream-dot stream-dot-${streamStatus.toLowerCase()}`}
                aria-hidden="true"
              />
              <span className="stream-label">{streamStatus}</span>
            </div>
          )}

          {/* Accessible Microphone Permission State Badge */}
          <div
            className={`permission-badge perm-${micPermission}`}
            role="status"
            aria-label={`Microphone permission: ${micPermission}`}
          >
            <span
              className={`perm-dot perm-dot-${micPermission}`}
              aria-hidden="true"
            />
            <span className="perm-label">MIC: {micPermission.toUpperCase()}</span>
          </div>

          <div className="status-badge" role="status" aria-label={`Current state: ${displayStatus}`}>
            <span
              className={`status-indicator-dot ${
                isCapturing ? 'is-recording' : isSuspended ? 'is-paused' : 'is-standby'
              }`}
              aria-hidden="true"
            />
            <span className="status-text">{displayStatus}</span>
          </div>
        </div>
      </div>

      {/* Offline Mode Banner */}
      {isOffline && (
        <div className="offline-mode-banner" role="status">
          <span className="offline-mode-icon" aria-hidden="true">⚡</span>
          <span className="offline-mode-text">
            Offline Mock Mode — speech is captured locally; backend sync is simulated.
          </span>
        </div>
      )}

      {/* Mic Stage with Emerald Vortex Orb Centerpiece */}
      <div className={`mic-stage ${isCapturing ? 'is-recording' : isSuspended ? 'is-paused' : ''}`}>
        <EmeraldVortexOrb
          state={orbState}
          size="lg"
          amplitude={micAmplitude}
          interactive={true}
          onCoreClick={isIdle ? onToggleRecording : (isCapturing ? onPause : onResume)}
          disabled={isLoading}
          coreAriaLabel={
            isIdle
              ? 'Quick Start Voice Recording'
              : isCapturing
                ? 'Quick Pause Voice Recording'
                : 'Quick Resume Voice Recording'
          }
          coreAriaPressed={isCapturing || isSuspended}
        />
      </div>

      {/* Live Tactical HUD Pixel Status Chips */}
      <div className="hud-status-chips" aria-label="Live agent telemetry chips">
        {isCapturing && <span className="hud-chip chip-emerald">listening</span>}
        {isScreenContextEnabled && <span className="hud-chip chip-cyan">reading screen</span>}
        {isPlanning && <span className="hud-chip chip-cyan">planning</span>}
        {isAwaitingApproval && <span className="hud-chip chip-amber">awaiting approval</span>}
        {!isCapturing && !isScreenContextEnabled && !isPlanning && !isAwaitingApproval && (
          <span className="hud-chip chip-neutral">core ready</span>
        )}
      </div>

      {/* Dynamic Status Prompt */}
      <div className="control-prompt">
        <h3 className="prompt-headline">
          {isLoading
            ? 'Accessing microphone...'
            : isCapturing
            ? 'Listening to your voice...'
            : isSuspended
            ? 'Recording paused'
            : 'Ready to capture audio'}
        </h3>
        <p className="prompt-subtext">
          {isLoading
            ? 'Please grant microphone permission when prompted by your browser.'
            : isCapturing
            ? 'Speak clearly into your microphone. Pause or stop when finished.'
            : isSuspended
            ? 'Click Resume to continue speaking, or Stop to finish and save.'
            : 'Press the capture button or use Alt+R to begin speaking.'}
        </p>
      </div>

      {/* Audio Waveform Graphic */}
      <div
        className={`waveform-container ${isCapturing ? 'is-active' : isSuspended ? 'is-paused' : ''}`}
        aria-hidden="true"
      >
        {Array.from({ length: 32 }, (_, i) => {
          const ampBoost = isCapturing ? Math.round(micAmplitude * 18) : 0;
          return (
            <span
              key={i}
              className="waveform-bar"
              style={{
                height: `${Math.min(46, 12 + ((i * 19 + 7) % 24) + ampBoost)}px`,
                animationDelay: `${(i % 16) * 0.06}s`,
              }}
            />
          );
        })}
      </div>

      {/* Action Buttons Row */}
      <div className="action-button-row">
        {isIdle && (
          <button
            type="button"
            className="primary-record-btn"
            onClick={onToggleRecording}
            disabled={isLoading}
            aria-pressed={false}
            aria-label="Start Voice Capture"
          >
            {isLoading ? 'Initializing...' : 'Start Voice Capture'}
          </button>
        )}

        {isCapturing && (
          <div className="recording-controls-group">
            <button
              type="button"
              className="secondary-control-btn pause-action-btn"
              onClick={onPause}
              disabled={isLoading}
              aria-label="Pause Recording"
              title="Pause voice capture (Alt+P)"
            >
              <span aria-hidden="true">⏸</span> Pause
            </button>

            <button
              type="button"
              className="primary-record-btn is-recording stop-action-btn"
              onClick={onStop || onToggleRecording}
              disabled={isLoading}
              aria-pressed={true}
              aria-label="Stop Recording"
              title="Stop voice capture (Alt+R)"
            >
              <span aria-hidden="true">⏹</span> Stop Recording
            </button>
          </div>
        )}

        {isSuspended && (
          <div className="recording-controls-group">
            <button
              type="button"
              className="secondary-control-btn resume-action-btn"
              onClick={onResume}
              disabled={isLoading}
              aria-label="Resume Recording"
              title="Resume voice capture (Alt+P)"
            >
              <span aria-hidden="true">▶</span> Resume
            </button>

            <button
              type="button"
              className="primary-record-btn is-recording stop-action-btn"
              onClick={onStop || onToggleRecording}
              disabled={isLoading}
              aria-pressed={true}
              aria-label="Stop Recording"
              title="Stop and save recording (Alt+R)"
            >
              <span aria-hidden="true">⏹</span> Stop Recording
            </button>
          </div>
        )}
      </div>

      {/* Direct Command Bar & Optional Voice Reply / Barge-In */}
      {onSubmitCommand && (
        <form className="studio-command-bar" onSubmit={handleCommandSubmit}>
          <input
            type="text"
            className="studio-command-input"
            value={commandInput}
            onChange={(e) => setCommandInput(e.target.value)}
            placeholder="Ask anything or trigger a pipeline command..."
            aria-label="Studio command input"
            disabled={isSubmittingCommand}
          />
          <button
            type="submit"
            className="studio-command-submit-btn"
            disabled={!commandInput.trim() || isSubmittingCommand}
            aria-label="Run pipeline command"
          >
            {isSubmittingCommand ? 'Running...' : 'Run'}
          </button>
          {onToggleVoiceReply && (
            <button
              type="button"
              className={`studio-barge-btn ${voiceReplyEnabled ? 'is-enabled' : ''} ${
                isSpeaking ? 'is-speaking' : ''
              }`}
              onClick={isSpeaking && onStopSpeaking ? onStopSpeaking : onToggleVoiceReply}
              aria-label={
                isSpeaking
                  ? 'Barge-In: interrupt spoken reply'
                  : voiceReplyEnabled
                    ? 'Voice ON: spoken replies enabled'
                    : 'Voice OFF: spoken replies disabled'
              }
              aria-pressed={voiceReplyEnabled}
              title={
                isSpeaking
                  ? 'Barge-in: Stop speaking immediately'
                  : ttsProvider === 'kokoro'
                    ? 'Toggle Kokoro Neural TTS replies'
                    : 'Toggle spoken assistant replies'
              }
            >
              <span aria-hidden="true">{isSpeaking ? '⏹' : voiceReplyEnabled ? '🔊' : '🔇'}</span>{' '}
              {isSpeaking
                ? 'Barge-In'
                : voiceReplyEnabled
                  ? ttsProvider === 'kokoro'
                    ? 'Neural ON'
                    : 'Voice ON'
                  : 'Voice OFF'}
            </button>
          )}
        </form>
      )}

      {assistantReply && (
        <div className="studio-assistant-reply" role="status" aria-live="polite">
          <span className="reply-tag">CO-PILOT:</span>
          <span className="reply-body">{assistantReply}</span>
        </div>
      )}

      {/* Error Alert Banner */}
      {errorMessage && (
        <div
          className="error-alert-banner"
          role="alert"
          aria-live="assertive"
        >
          <span className="error-icon" aria-hidden="true">⚠️</span>
          <p className="error-text">{errorMessage}</p>
          {onDismissError && (
            <button
              type="button"
              className="error-dismiss-btn"
              onClick={onDismissError}
              aria-label="Dismiss error message"
            >
              ✕
            </button>
          )}
        </div>
      )}

      {/* Card Footer Meta */}
      <div className="card-footer-meta">
        <span className="meta-tag">
          <span className="meta-bullet" aria-hidden="true">●</span> Real-time transcription
        </span>
        <span className="meta-tag">
          <span className="meta-bullet" aria-hidden="true">●</span> WCAG 2.1 AA Compliant
        </span>
      </div>
    </section>
  );
};

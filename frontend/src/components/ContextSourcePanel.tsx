import React, { useState, useCallback } from 'react';
import { ContextSubmissionData } from '../api_client';
import {
  ExternalWindowInfo,
  VisualCaptureFrame,
  VisualCaptureSource,
} from '../types/desktop';
import { LiveScreenShareStatus } from '../hooks/useLiveScreenShare';

export interface ContextSourcePanelProps {
  isScreenContextEnabled: boolean;
  onToggleScreenContext: (enabled: boolean) => void;
  liveExternalWindow?: ExternalWindowInfo | null;
  lastContextAnalysis?: ContextSubmissionData | null;
  onSyncDesktopContext?: () => Promise<void>;
  isDesktopRuntime?: boolean;
  screenCaptureStatus?: LiveScreenShareStatus;
  screenCaptureError?: string | null;
  lastFrameAt?: number | null;
  latestPreview?: VisualCaptureFrame | null;
  captureFps?: number;
  isModelInferenceBusy?: boolean;
  inferenceLatencyMs?: number | null;
  modelInferenceError?: string | null;
  availableSources?: VisualCaptureSource[];
  selectedSourceIndex?: number;
  onPauseObservation?: () => Promise<void>;
  onResumeObservation?: () => Promise<void>;
  onRestartObservation?: () => Promise<void>;
  onSelectSource?: (sourceIndex: number) => Promise<void>;
}

export const ContextSourcePanel: React.FC<ContextSourcePanelProps> = ({
  isScreenContextEnabled,
  onToggleScreenContext,
  liveExternalWindow = null,
  lastContextAnalysis = null,
  onSyncDesktopContext,
  isDesktopRuntime = false,
  screenCaptureStatus = 'off',
  screenCaptureError = null,
  lastFrameAt = null,
  latestPreview = null,
  captureFps = 0,
  isModelInferenceBusy = false,
  inferenceLatencyMs = null,
  modelInferenceError = null,
  availableSources = [],
  selectedSourceIndex = 0,
  onPauseObservation,
  onResumeObservation,
  onRestartObservation,
  onSelectSource,
}) => {
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [syncStatus, setSyncStatus] = useState<'idle' | 'success' | 'error'>('idle');
  const [syncMessage, setSyncMessage] = useState<string>('');
  const [lastSyncTime, setLastSyncTime] = useState<string | null>(null);

  const hasLiveDesktopWindow = Boolean(liveExternalWindow?.available);
  const displayedAppName = hasLiveDesktopWindow
    ? liveExternalWindow?.appName || 'Active Desktop'
    : 'Active Desktop';
  const displayedWindowTitle = hasLiveDesktopWindow
    ? liveExternalWindow?.windowTitle || 'Unavailable'
    : 'Unavailable';
  const displayedAppType = hasLiveDesktopWindow
    ? liveExternalWindow?.appType || 'other'
    : 'other';

  const handleTestContextSync = useCallback(async () => {
    if (!isScreenContextEnabled) return;

    setIsSubmitting(true);
    setSyncStatus('idle');
    setSyncMessage('');

    try {
      if (!onSyncDesktopContext) {
        throw new Error('Live screen observation is available only in the GNOME Wayland desktop app.');
      }
      await onSyncDesktopContext();
      setSyncStatus('success');
      setSyncMessage('Screen question sent with the latest authorized visual context.');
      setLastSyncTime(new Date().toLocaleTimeString());
    } catch (err: unknown) {
      setSyncStatus('error');
      const message = err instanceof Error ? err.message : 'Screen context request failed.';
      setSyncMessage(message);
    } finally {
      setIsSubmitting(false);
    }
  }, [
    isScreenContextEnabled,
    onSyncDesktopContext,
  ]);

  return (
    <section className="context-source-panel-card" aria-label="Context & Source Panel">
      <div className="card-header">
        <div>
          <span className="section-eyebrow">MULTIMODAL CONTEXT</span>
          <h2 className="card-title">Context & Sources</h2>
        </div>

        {/* Explicit Screen-Context Switch Toggle (Strictly defaults to OFF) */}
        <div className="context-toggle-wrapper">
          <label htmlFor="screen-context-toggle" className="toggle-label">
            Screen Context
          </label>
          <button
            id="screen-context-toggle"
            type="button"
            role="switch"
            aria-checked={isScreenContextEnabled}
            className={`context-switch-btn ${isScreenContextEnabled ? 'is-enabled' : 'is-disabled'}`}
            onClick={() => onToggleScreenContext(!isScreenContextEnabled)}
            aria-label={`Toggle Screen Context (currently ${isScreenContextEnabled ? 'ON' : 'OFF'}, shortcut Alt+C)`}
            title="Toggle Screen Context (Alt+C)"
          >
            <span className="switch-slider" aria-hidden="true" />
            <span className="switch-text">{isScreenContextEnabled ? 'ON' : 'OFF'}</span>
          </button>
        </div>
      </div>

      {/* When OFF: Privacy protected notice */}
      {!isScreenContextEnabled ? (
        <div className="context-off-banner" role="status">
          <div className="context-shield-icon" aria-hidden="true">🛡️</div>
          <div className="context-off-details">
            <h3 className="context-off-title">Screen observation is disabled.</h3>
            <p className="context-off-description">
              No screen frames or application context are collected while this switch is off. Enable it only when you want the assistant to observe your desktop.
            </p>
          </div>
        </div>
      ) : (
        /* When ON, show only real desktop observation or the platform limitation. */
        <div className="context-active-view">
          {isDesktopRuntime ? (
            <div className="context-mock-notice" role="note">
              <span className="feedback-badge" aria-hidden="true">
                {screenCaptureStatus === 'streaming'
                  ? 'LIVE VISUAL OBSERVATION'
                  : screenCaptureStatus === 'connecting'
                    ? 'STARTING SCREEN OBSERVATION'
                    : screenCaptureStatus === 'paused'
                      ? 'OBSERVATION PAUSED'
                    : screenCaptureStatus === 'error'
                      ? 'SCREEN CAPTURE ERROR'
                      : screenCaptureStatus === 'fallback'
                        ? 'OBSERVATION UNAVAILABLE'
                        : 'SCREEN CONTEXT ON'}
              </span>
              <p className="mock-notice-text">
                {screenCaptureStatus === 'streaming'
                  ? 'The authorized PipeWire stream is active. Only sampled, resized preview frames are forwarded for local visual analysis.'
                  : screenCaptureStatus === 'paused'
                    ? 'Frame acquisition is paused. Resume observation or turn Screen Context off to close the portal session.'
                  : screenCaptureError ||
                    'Screen observation is waiting for the GNOME permission dialog. You can stop it at any time.'}
              </p>
            </div>
          ) : (
            <div className="context-mock-notice" role="note">
              <span className="feedback-badge" aria-hidden="true">OBSERVATION UNAVAILABLE</span>
              <p className="mock-notice-text">
                Live screen observation requires the GNOME Wayland desktop app. No simulated screen data is used.
              </p>
            </div>
          )}

          <div className="context-metadata-grid">
            <div className="context-meta-row">
              <span className="context-key">Active Application:</span>
              <span className="context-val">{displayedAppName}</span>
            </div>
            <div className="context-meta-row">
              <span className="context-key">Window Title:</span>
              <span className="context-val">{displayedWindowTitle}</span>
            </div>
            <div className="context-meta-row">
              <span className="context-key">Application Type:</span>
              <span className="context-val">{displayedAppType.toUpperCase()}</span>
            </div>
            {isDesktopRuntime && lastFrameAt && (
              <div className="context-meta-row">
                <span className="context-key">Latest Frame:</span>
                <span className="context-val">
                  {new Date(lastFrameAt).toLocaleTimeString()} · {captureFps} capture FPS
                </span>
              </div>
            )}
          </div>

          {isDesktopRuntime && latestPreview && (
            <figure className="visual-observation-preview">
              <img
                src={`data:image/jpeg;base64,${latestPreview.imageBase64}`}
                alt="Latest authorized desktop observation preview"
                width={latestPreview.width}
                height={latestPreview.height}
              />
              <figcaption>
                Preview {latestPreview.width}x{latestPreview.height} ·{' '}
                {new Date(latestPreview.capturedAt).toLocaleTimeString()}
              </figcaption>
            </figure>
          )}

          {isDesktopRuntime && (
            <div className="context-actions-row" aria-label="Visual observation controls">
              {screenCaptureStatus === 'streaming' && (
                <button
                  type="button"
                  className="secondary-control-btn"
                  onClick={() => void onPauseObservation?.()}
                >
                  Pause observation
                </button>
              )}
              {screenCaptureStatus === 'paused' && (
                <button
                  type="button"
                  className="secondary-control-btn"
                  onClick={() => void onResumeObservation?.()}
                >
                  Resume observation
                </button>
              )}
              {(screenCaptureStatus === 'streaming' || screenCaptureStatus === 'error') && (
                <button
                  type="button"
                  className="secondary-control-btn"
                  onClick={() => void onRestartObservation?.()}
                >
                  Restart observation
                </button>
              )}
              {availableSources.length > 1 && screenCaptureStatus === 'streaming' && (
                <label className="context-source-select">
                  Capture source
                  <select
                    value={selectedSourceIndex}
                    onChange={(event) => void onSelectSource?.(Number(event.currentTarget.value))}
                  >
                    {availableSources.map((source, index) => {
                      const sourceName =
                        source.sourceType === 1 ? 'Monitor' :
                          source.sourceType === 2 ? 'Window' : 'Display source';
                      return (
                        <option key={`${source.nodeId}-${index}`} value={index}>
                          {sourceName} {index + 1} · {source.width}x{source.height}
                        </option>
                      );
                    })}
                  </select>
                </label>
              )}
              <button
                type="button"
                className="secondary-control-btn"
                onClick={() => onToggleScreenContext(false)}
              >
                Stop observation
              </button>
              <span className="context-meta-row" role="status" aria-live="polite">
                {isModelInferenceBusy
                  ? 'Local vision inference running…'
                  : inferenceLatencyMs !== null
                    ? `Last inference: ${(inferenceLatencyMs / 1000).toFixed(1)}s`
                    : 'Local vision inference idle'}
              </span>
              {modelInferenceError && (
                <span className="sync-feedback error" role="alert">{modelInferenceError}</span>
              )}
            </div>
          )}

          {lastContextAnalysis && (
            <div className="context-snippet-box">
              <span className="snippet-label">
                Grounded Analysis ({lastContextAnalysis.provider || 'vision'}):
              </span>
              <pre className="snippet-code" tabIndex={0} aria-label="Latest desktop analysis">
                <code>
                  {[
                    lastContextAnalysis.detected_issue
                      ? `Issue: ${lastContextAnalysis.detected_issue}`
                      : null,
                    lastContextAnalysis.explanation || lastContextAnalysis.screen_understanding,
                    lastContextAnalysis.suggested_solution
                      ? `Suggested Fix: ${lastContextAnalysis.suggested_solution}`
                      : null,
                  ]
                    .filter(Boolean)
                    .join('\n')}
                </code>
              </pre>
            </div>
          )}

          {/* Contributing Context Sources */}
          <div className="context-sources-list" aria-label="Context Sources">
            <span className="sources-heading">Contributing Sources:</span>
            <div className="sources-tags-row">
              <span className="source-tag">🎙️ Audio VAD Engine</span>
              <span className="source-tag">💻 {hasLiveDesktopWindow ? 'Active Window' : 'Window unavailable'}</span>
              <span className="source-tag">💬 Session History Turns</span>
            </div>
          </div>

          {/* Explicitly ask the assistant to use the current authorized context. */}
          <div className="context-actions-row">
            <button
              type="button"
              className="context-sync-btn"
              onClick={handleTestContextSync}
              disabled={isSubmitting}
              aria-label="Ask about current screen"
              title="Ask the assistant using the latest authorized visual observation"
            >
              {isSubmitting ? 'Sending screen question...' : 'Ask about current screen'}
            </button>

            {lastSyncTime && (
              <span className="last-sync-time">Last synced: {lastSyncTime}</span>
            )}
          </div>

          {/* Sync Status Feedback */}
          {syncStatus === 'success' && (
            <div
              className="sync-feedback success"
              role="status"
              aria-live="polite"
            >
              <span className="feedback-badge" aria-hidden="true">LIVE</span>
              <span className="feedback-text">{syncMessage}</span>
            </div>
          )}

          {syncStatus === 'error' && (
            <div className="sync-feedback error" role="alert" aria-live="assertive">
              <span aria-hidden="true">⚠️</span>
              <span className="feedback-text">{syncMessage}</span>
            </div>
          )}
        </div>
      )}

      <div className="card-footer-meta">
        <span className="meta-tag">
          <span className="meta-bullet" aria-hidden="true">●</span> Privacy opt-in model
        </span>
        <span className="meta-tag">
          <span className="meta-bullet" aria-hidden="true">●</span> Keyboard Shortcut: Alt+C
        </span>
      </div>
    </section>
  );
};

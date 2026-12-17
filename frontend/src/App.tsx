import React, { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import { AppShell } from './components/AppShell';
import { VoiceControls } from './components/VoiceControls';
import { TranscriptTimeline } from './components/TranscriptTimeline';
import { SessionHistory } from './components/SessionHistory';
import { ContextSourcePanel } from './components/ContextSourcePanel';
import { WorkflowProgressCard } from './components/WorkflowProgressCard';
import { ApprovalDialog } from './components/ApprovalDialog';
import { ActionApprovalPanel } from './components/ActionApprovalPanel';
import { MiniHudOverlay, PendingFileDeleteRequest } from './components/MiniHudOverlay';
import { ErrorBoundary } from './components/ErrorBoundary';
import {
  ContextSubmissionData,
  TranscriptSegment,
  TypedVoicebotClient,
  EventStreamStatus,
  EventEnvelope,
  WindowContextData,
} from './api_client';
import {
  ActionStepExecutionStatus,
  DesktopActionSequence,
  DesktopApprovalProof,
  DesktopApplicationInfo,
  ExternalWindowInfo,
  SequenceExecutionState,
} from './types/desktop';
import {
  finalizeSequenceWithTarget,
  ParsedDesktopCommandPlan,
  parseUserDesktopCommand,
} from './utils/actionProposal';
import { RecordingSession } from './types/speech';
import {
  ActionPlan,
  WorkflowPlanPayload,
  WorkflowStepUpdatePayload,
  ApprovalRequest,
  WorkflowAuditSummary,
} from './types/workflow';
import { useVoiceRecorder } from './hooks/useVoiceRecorder';
import { useSpeechBargeIn } from './hooks/useSpeechBargeIn';
import { useWakeWord } from './hooks/useWakeWord';
import { ScreenChangeEvent, useLiveScreenShare } from './hooks/useLiveScreenShare';
import { WakeWordMatch } from './utils/wakeWord';
import { EngineStatusData } from './components/EngineStatusPanel';

const STORAGE_KEY = 'academia-voice-history';
const LEGACY_STORAGE_KEY = 'echo-recording-history';

const ASSISTANT_CONTROL_MARKUP_RE =
  /<(AGENT_STEPS|FILE_ACTION|CODE_TASK)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)|<\/?(?:AGENT_STEPS|FILE_ACTION|CODE_TASK)\b[^>]*>/gi;

/** Defense-in-depth: control tags are protocol data and must never reach the HUD. */
function sanitizeAssistantReply(text: string): string {
  return text
    .replace(ASSISTANT_CONTROL_MARKUP_RE, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function blobToBase64(blob: Blob): Promise<string> {
  if (typeof FileReader !== 'undefined') {
    return new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => {
        const result = typeof reader.result === 'string' ? reader.result : '';
        const commaIdx = result.indexOf(',');
        resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
      };
      reader.onerror = () => reject(new Error('Failed to read audio blob'));
      reader.readAsDataURL(blob);
    });
  }
  const buffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function isAbortError(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === 'object' &&
      'name' in error &&
      (error as { name?: string }).name === 'AbortError'
  );
}

export const AppContent: React.FC = () => {
  const [activeTab, setActiveTab] = useState<'studio' | 'transcripts' | 'history'>('studio');
  const [recordingHistory, setRecordingHistory] = useState<RecordingSession[]>([]);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);

  // Screen Context / Live Screen Share is opt-in and remains off until enabled by the user.
  const [isScreenContextEnabled, setIsScreenContextEnabled] = useState(false);

  // Engine status reported by backend health check and voice runtime
  const [engineStatus, setEngineStatus] = useState<EngineStatusData>({
    engineName: null,
    latencyMs: null,
    speechApiStatus: 'unknown',
    speechApiLabel: 'Not reported',
    backendStatus: 'checking',
  });

  // State for backend-reported mock mode (from health check only)
  const [isMockMode, setIsMockMode] = useState<boolean>(false);

  // Week 3 D15-16: Live Backend Session & Event Stream Connection
  const [backendSessionId, setBackendSessionId] = useState<string | null>(null);
  const [, setBackendSessionStatus] = useState<string | null>(null);
  const [streamStatus, setStreamStatus] = useState<EventStreamStatus>('Disconnected');
  const streamCleanupRef = useRef<(() => void) | null>(null);

  // Week 3 D18: Agentic Workflow Action Plan State
  const [activePlan, setActivePlan] = useState<ActionPlan | null>(null);
  const [isDemoPlan, setIsDemoPlan] = useState<boolean>(false);

  // Week 3 D19: Human-in-the-Loop Approval & Rejection UI State
  const [activeApprovalRequest, setActiveApprovalRequest] = useState<ApprovalRequest | null>(null);
  const [isApprovalDialogOpen, setIsApprovalDialogOpen] = useState<boolean>(false);
  const [approvalDecisionError, setApprovalDecisionError] = useState<string | null>(null);
  const [, setDecidedRequestIds] = useState<Set<string>>(new Set());
  const decidedRequestIdsRef = useRef<Set<string>>(new Set());
  const activePlanRef = useRef<ActionPlan | null>(null);
  const backendSessionIdRef = useRef<string | null>(null);
  const isDemoPlanRef = useRef<boolean>(false);

  // Week 4 & Desktop Phase 2: Dual-Mode Emerald Vortex HUD, Desktop IPC, Pipeline & Speech Barge-In State
  const isDesktopApp =
    typeof window !== 'undefined' && Boolean(window.desktopAPI?.isDesktop);
  const [hudMode, setHudMode] = useState<'studio' | 'mini'>(() =>
    isDesktopApp ? 'mini' : 'studio'
  );
  const [assistantReply, setAssistantReply] = useState<string | null>(null);
  const [isSubmittingCommand, setIsSubmittingCommand] = useState<boolean>(false);
  const activeCommandAbortRef = useRef<AbortController | null>(null);
  const [voiceReplyEnabled, setVoiceReplyEnabled] = useState<boolean>(() =>
    typeof window !== 'undefined' && Boolean(window.desktopAPI?.isDesktop)
  );
  const [wakeWordEnabled, setWakeWordEnabled] = useState<boolean>(() =>
    typeof window !== 'undefined' && Boolean(window.desktopAPI?.setCompactOrbMode)
  );
  const [wakeActivationSeq, setWakeActivationSeq] = useState<number>(0);
  const ttsAudioRef = useRef<HTMLAudioElement | null>(null);
  const ttsAudioUrlRef = useRef<string | null>(null);
  const ttsAbortRef = useRef<AbortController | null>(null);
  const [startupEnabled, setStartupEnabled] = useState<boolean>(false);
  const [isSpeaking, setIsSpeaking] = useState<boolean>(false);
  const [auditSummary, setAuditSummary] = useState<WorkflowAuditSummary | null>(null);
  const [isAuditLoading, setIsAuditLoading] = useState<boolean>(false);

  // Phase 4: Real Desktop Intelligence state (strictly gated by isScreenContextEnabled)
  const [liveExternalWindow, setLiveExternalWindow] = useState<ExternalWindowInfo | null>(null);
  const [lastContextAnalysis, setLastContextAnalysis] = useState<ContextSubmissionData | null>(null);
  const [isVisualInferenceBusy, setIsVisualInferenceBusy] = useState(false);
  const [visualInferenceLatencyMs, setVisualInferenceLatencyMs] = useState<number | null>(null);
  const [visualInferenceError, setVisualInferenceError] = useState<string | null>(null);
  const [lastCommandText, setLastCommandText] = useState<string>('');
  const webSpeechCapturedRef = useRef<boolean>(false);
  const isScreenContextEnabledRef = useRef<boolean>(false);
  const hasToggledScreenContextRef = useRef<boolean>(false);
  const visualInferenceBusyRef = useRef<boolean>(false);
  const pendingVisualFrameRef = useRef<ScreenChangeEvent | null>(null);
  const pendingSessionInitRef = useRef<Promise<string | null> | null>(null);
  const suppressedSseTurnTextRef = useRef<string | null>(null);
  const isSttUploadInFlightRef = useRef<boolean>(false);
  const sseSttTextsDuringUploadRef = useRef<Set<string>>(new Set());
  const segmentSeqRef = useRef<number>(0);
  const segmentsLengthRef = useRef<number>(1);
  const recordingHistoryRef = useRef<RecordingSession[]>([]);
  const setErrorMessageRef = useRef<(message: string) => void>(() => {});
  const setLiveTranscriptRef = useRef<(transcript: string) => void>(() => {});

  // Phase 5: Controlled Desktop Action Sequence Approval & Emergency Stop State
  const [pendingDesktopSequence, setPendingDesktopSequence] =
    useState<DesktopActionSequence | null>(null);
  const [desktopActionState, setDesktopActionState] = useState<SequenceExecutionState>('idle');
  const [desktopStepStatuses, setDesktopStepStatuses] = useState<
    Record<string, ActionStepExecutionStatus>
  >({});
  const [desktopActionMessage, setDesktopActionMessage] = useState<string | null>(null);
  const [desktopVerifiedApp, setDesktopVerifiedApp] = useState<string | null>(null);
  const [pendingTargetCandidates, setPendingTargetCandidates] = useState<ExternalWindowInfo[] | null>(null);
  const [pendingCommandPlan, setPendingCommandPlan] = useState<ParsedDesktopCommandPlan | null>(null);
  const [pendingFileDelete, setPendingFileDelete] = useState<PendingFileDeleteRequest | null>(null);
  const [requestedTargetAppName, setRequestedTargetAppName] = useState<string | null>(null);
  const desktopCancelRef = useRef<boolean>(false);
  const desktopEmergencyStopRef = useRef<boolean>(false);
  const dialogueHistoryRef = useRef<Array<{ role: 'user' | 'assistant'; content: string }>>([]);
  const wasVoiceConversationRef = useRef<boolean>(false);
  const interruptedByUserRef = useRef<boolean>(false);
  const followUpTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wasSpeakingRef = useRef<boolean>(false);
  const initBackendSessionRef = useRef<() => Promise<string | null>>(async () => null);

  const switchHudMode = useCallback(
    (nextMode: 'studio' | 'mini') => {
      setHudMode(nextMode);
      if (typeof window !== 'undefined' && window.desktopAPI?.isDesktop) {
        void window.desktopAPI.setWindowMode(nextMode);
      }
    },
    []
  );

  // Sync transparent desktop body classes & Electron global shortcut/mode listeners
  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.body.classList.toggle('desktop-mini-mode', isDesktopApp && hudMode === 'mini');
      document.body.classList.toggle('desktop-studio-mode', isDesktopApp && hudMode === 'studio');
    }
    return () => {
      if (typeof document !== 'undefined') {
        document.body.classList.remove('desktop-mini-mode', 'desktop-studio-mode');
      }
    };
  }, [isDesktopApp, hudMode]);

  useEffect(() => {
    const api = typeof window !== 'undefined' ? window.desktopAPI : undefined;
    if (!api?.isDesktop) return;

    const unsubShortcut = api.onActivateShortcut(() => {
      setWakeActivationSeq((prev) => prev + 1);
      const focusPrompt = () => {
        const promptEl = document.querySelector<HTMLInputElement>(
          '.mini-hud-prompt-input, .studio-command-input'
        );
        promptEl?.focus();
      };
      focusPrompt();
      setTimeout(focusPrompt, 60);
    });

    const unsubMode = api.onWindowModeChanged((mode) => {
      setHudMode(mode);
    });

    const unsubActionProgress = api.onActionProgress?.((progress) => {
      setDesktopActionState(progress.sequenceState);
      setDesktopStepStatuses((prev) => ({
        ...prev,
        [progress.stepId]: progress.status,
      }));
      setDesktopActionMessage(progress.message);
      if (progress.currentAppName) {
        setDesktopVerifiedApp(progress.currentAppName);
      }
    });

    const unsubEmergencyStop = api.onEmergencyStopTriggered?.(() => {
      desktopEmergencyStopRef.current = true;
      desktopCancelRef.current = true;
      setDesktopActionState('emergency_stopped');
      setDesktopActionMessage('Emergency Stop hotkey triggered (Ctrl+Shift+X).');
    });

    void api.getStartupSetting?.().then((state) => {
      if (state) setStartupEnabled(Boolean(state.openAtLogin));
    });

    const unsubStartup = api.onStartupChanged?.((state) => {
      setStartupEnabled(Boolean(state.openAtLogin));
    });

    return () => {
      unsubShortcut();
      unsubMode();
      unsubActionProgress?.();
      unsubEmergencyStop?.();
      unsubStartup?.();
    };
  }, []);

  const handleToggleStartup = useCallback(async (enabled: boolean) => {
    const api = typeof window !== 'undefined' ? window.desktopAPI : undefined;
    if (!api?.setStartupSetting) return;
    try {
      const updated = await api.setStartupSetting(enabled);
      setStartupEnabled(Boolean(updated.openAtLogin));
    } catch {
      // Preserve current persisted state if toggle IPC fails
    }
  }, []);

  useEffect(() => {
    activePlanRef.current = activePlan;
  }, [activePlan]);

  useEffect(() => {
    backendSessionIdRef.current = backendSessionId;
  }, [backendSessionId]);

  useEffect(() => {
    isDemoPlanRef.current = isDemoPlan;
  }, [isDemoPlan]);

  useEffect(() => {
    isScreenContextEnabledRef.current = isScreenContextEnabled;
    const api = typeof window !== 'undefined' ? window.desktopAPI : undefined;

    if (!isScreenContextEnabled) {
      // Clear any cached screen/window context immediately upon revocation
      setLiveExternalWindow(null);
      setLastContextAnalysis(null);
      if (hasToggledScreenContextRef.current) {
        if (api?.setScreenContextEnabled) {
          void api.setScreenContextEnabled(false).catch(() => {});
        }
        if (backendSessionIdRef.current) {
          const client = new TypedVoicebotClient();
          void client.revokeContext(backendSessionIdRef.current).catch(() => {});
        }
      }
      return;
    }

    hasToggledScreenContextRef.current = true;
    if (api?.setScreenContextEnabled) {
      void api
        .setScreenContextEnabled(true)
        .then(() => api.getActiveExternalWindow?.())
        .then((winInfo) => {
          if (winInfo && isScreenContextEnabledRef.current) {
            setLiveExternalWindow(winInfo);
          }
        })
        .catch(() => {});
    }
  }, [isScreenContextEnabled]);

  // Query backend health to retrieve actual engine name, measured round-trip latency, and mock mode
  useEffect(() => {
    let isMounted = true;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let retryAttempt = 0;
    const client = new TypedVoicebotClient();

    const fetchEngineHealth = async () => {
      let isHealthy = false;
      try {
        const startTime = performance.now();
        const res = await client.checkHealth();
        const latency = Math.round(performance.now() - startTime);

        if (isMounted) {
          isHealthy = res.success && res.data?.status === 'healthy';
          setIsMockMode(res.data?.mock_mode === true);
          setEngineStatus((prev) => ({
            ...prev,
            engineName: res.data?.service || null,
            latencyMs: latency,
            backendStatus: isHealthy ? 'online' : 'checking',
          }));
        }
      } catch {
        if (isMounted) {
          setIsMockMode(false);
          setEngineStatus((prev) => ({
            ...prev,
            engineName: null,
            latencyMs: null,
            backendStatus: 'offline',
          }));
        }
      }

      if (isMounted && !isHealthy) {
        const delay = Math.min(1000 * 2 ** retryAttempt, 8000);
        retryAttempt = Math.min(retryAttempt + 1, 3);
        retryTimer = setTimeout(() => {
          void fetchEngineHealth();
        }, delay);
      }
    };

    void fetchEngineHealth();
    return () => {
      isMounted = false;
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, []);

  // Active timeline segments for visualization
  const [segments, setSegments] = useState<TranscriptSegment[]>([]);

  // Load history from browser storage (supporting legacy key as fallback)
  useEffect(() => {
    try {
      if (typeof window === 'undefined' || !window.localStorage) {
        return;
      }
      const saved = window.localStorage.getItem(STORAGE_KEY) ||
                    window.localStorage.getItem(LEGACY_STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved) as RecordingSession[];
        setRecordingHistory(parsed);
      }
    } catch {
      // Storage unavailable or unparseable; ignore gracefully
    }
  }, []);

  // Save updated history
  const persistHistory = useCallback((updated: RecordingSession[]) => {
    setRecordingHistory(updated);
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(updated));
        if (updated.length === 0) {
          window.localStorage.removeItem(LEGACY_STORAGE_KEY);
        }
      }
    } catch {
      // Fallback if quota exceeded
    }
  }, []);

  const handleSubmitCommandRef = useRef<
    (commandText: string, options?: { skipTranscriptAppend?: boolean; fromVoice?: boolean }) => Promise<void>
  >(async () => {});

  // Handle completed voice session
  const handleSessionComplete = useCallback(
    (completedTranscript: string) => {
      const clean = completedTranscript.trim();
      if (!clean) {
        webSpeechCapturedRef.current = false;
        return;
      }
      webSpeechCapturedRef.current = true;

      const newSession: RecordingSession = {
        id: `session-${Date.now()}`,
        date: new Date().toLocaleString(),
        transcript: clean,
      };

      const updated = [newSession, ...recordingHistory];
      persistHistory(updated);
      setSelectedSessionId(newSession.id);

      // Append to timeline segments
      const newSegment: TranscriptSegment = {
        id: `seg-${Date.now()}`,
        text: clean,
        confidence: 0.95,
        start_time: Math.max(0, segments.length * 2),
        end_time: Math.max(0, segments.length * 2) + Math.ceil(clean.length / 15),
        is_final: true,
        revision: 1,
      };
      setSegments((prev) => [...prev, newSegment]);
    },
    [persistHistory, recordingHistory, segments.length]
  );

  // Phase 4: MediaRecorder -> Backend STT transcription fallback/upload for Electron
  const handleAudioCaptured = useCallback(
    async (audioBlob: Blob, mimeType: string) => {
      if (webSpeechCapturedRef.current) {
        webSpeechCapturedRef.current = false;
        return;
      }

      setErrorMessageRef.current('');
      activeCommandAbortRef.current?.abort();
      const sttController = new AbortController();
      activeCommandAbortRef.current = sttController;
      setIsSubmittingCommand(true);
      setAssistantReply('Transcribing recorded audio...');

      try {
        let activeSessionId = backendSessionIdRef.current;
        if (!activeSessionId && pendingSessionInitRef.current) {
          activeSessionId = await pendingSessionInitRef.current;
        }

        const safeMimeType = mimeType || 'audio/webm';
        console.info('[VoiceCapture] Recording stopped; preparing audio for STT.', {
          byteLength: audioBlob.size,
          mimeType: safeMimeType,
          hasSessionId: Boolean(activeSessionId),
        });

        const audioBase64 = await blobToBase64(audioBlob);
        if (!audioBase64) {
          console.warn('[VoiceCapture] Recorded audio was empty after Base64 encoding.');
          const emptyMsg = 'Recorded audio was empty. Please check your microphone and try again.';
          setErrorMessageRef.current(emptyMsg);
          setAssistantReply(emptyMsg);
          return;
        }

        const client = new TypedVoicebotClient();
        isSttUploadInFlightRef.current = true;
        sseSttTextsDuringUploadRef.current.clear();
        suppressedSseTurnTextRef.current = null;
        const sttRes = await client
          .transcribeAudio(
            {
              session_id: activeSessionId || undefined,
              audio_base64: audioBase64,
              mime_type: safeMimeType,
            },
            sttController.signal
          )
          .finally(() => {
            isSttUploadInFlightRef.current = false;
          });

        const recognized = sttRes.data?.text?.trim();
        console.info('[VoiceCapture] STT response received.', {
          provider: sttRes.data?.provider ?? 'unknown',
          mockMode: Boolean(sttRes.data?.mock_mode),
          hasText: Boolean(recognized && recognized !== 'No speech detected'),
        });

        if (!recognized || recognized === 'No speech detected') {
          sseSttTextsDuringUploadRef.current.clear();
          // Quietly return to standby if a conversational follow-up window expired with silence
          if (wasVoiceConversationRef.current) {
            wasVoiceConversationRef.current = false;
            return;
          }
          const noSpeechMsg = 'No speech was detected in the captured audio. Please try speaking again.';
          setErrorMessageRef.current(noSpeechMsg);
          setAssistantReply(noSpeechMsg);
          return;
        }
        wasVoiceConversationRef.current = true;

        if (activeSessionId) {
          suppressedSseTurnTextRef.current = recognized;
        }
        const alreadyAddedViaSse = sseSttTextsDuringUploadRef.current.delete(recognized);
        sseSttTextsDuringUploadRef.current.clear();

        if (!alreadyAddedViaSse) {
          const firstBackendSeg = sttRes.data?.segments?.[0];
          const baseStart = Math.max(0, segmentsLengthRef.current * 2);
          const backendStart =
            typeof firstBackendSeg?.start_time === 'number' && firstBackendSeg.start_time > 0
              ? firstBackendSeg.start_time
              : baseStart;
          const backendEnd =
            typeof firstBackendSeg?.end_time === 'number' && firstBackendSeg.end_time > backendStart
              ? firstBackendSeg.end_time
              : backendStart + Math.max(2, Math.ceil(recognized.length / 15));

          const sttSegment: TranscriptSegment = {
            id: `stt-seg-${Date.now()}-${++segmentSeqRef.current}`,
            text: recognized,
            confidence: firstBackendSeg?.confidence ?? sttRes.data?.confidence ?? 0.94,
            start_time: backendStart,
            end_time: backendEnd,
            is_final: true,
            revision: 1,
          };
          setSegments((prev) => [...prev, sttSegment]);
        }
        setLiveTranscriptRef.current(recognized);

        const newSession: RecordingSession = {
          id: `session-${Date.now()}-${segmentSeqRef.current}`,
          date: new Date().toLocaleString(),
          transcript: recognized,
        };
        persistHistory([newSession, ...recordingHistoryRef.current]);

        await handleSubmitCommandRef.current(recognized, { skipTranscriptAppend: true });
      } catch (err: unknown) {
        if (isAbortError(err)) return;
        const detail =
          err instanceof Error && err.message
            ? err.message
            : 'Unable to reach backend speech-to-text service.';
        console.warn('[VoiceCapture] STT request failed:', detail);
        const msg = `Speech transcription error: ${detail}`;
        setErrorMessageRef.current(msg);
        setAssistantReply(msg);
      } finally {
        if (activeCommandAbortRef.current === sttController) {
          activeCommandAbortRef.current = null;
          setIsSubmittingCommand(false);
        }
      }
    },
    [persistHistory]
  );

  const {
    isRecording,
    isPaused,
    recordingState,
    liveTranscript,
    setLiveTranscript,
    liveRevision,
    currentSegment,
    errorMessage,
    setErrorMessage,
    micPermission,
    micAmplitude,
    startRecording,
    stopRecording,
    pauseRecording,
    resumeRecording,
  } = useVoiceRecorder({
    onSessionComplete: handleSessionComplete,
    onAudioCaptured: handleAudioCaptured,
    preferBackendStt: isDesktopApp,
    autoStopOnSilence: isDesktopApp,
    silenceTimeoutMs: 850,
  });

  useEffect(() => {
    setErrorMessageRef.current = setErrorMessage;
    setLiveTranscriptRef.current = setLiveTranscript;
  }, [setErrorMessage, setLiveTranscript]);

  useEffect(() => {
    recordingHistoryRef.current = recordingHistory;
  }, [recordingHistory]);

  const lastWatchedIssueRef = useRef<string | null>(null);
  const handleSignificantScreenChange = useCallback(
    async (ev: ScreenChangeEvent) => {
      if (!isScreenContextEnabledRef.current) return;
      if (isRecording || isPaused || isSpeaking || isSubmittingCommand) return;
      if (visualInferenceBusyRef.current) {
        pendingVisualFrameRef.current = ev;
        return;
      }
      const sid = backendSessionIdRef.current;
      if (!sid) return;
      visualInferenceBusyRef.current = true;
      setIsVisualInferenceBusy(true);
      setVisualInferenceError(null);
      const inferenceStartedAt = performance.now();
      try {
        const client = new TypedVoicebotClient();
        const desktopApi = window.desktopAPI;
        const activeWindow = await desktopApi?.getActiveExternalWindow?.().catch(() => null);
        const observationAllowed = await desktopApi?.isVisualObservationAllowed?.(
          activeWindow?.appName || '',
          activeWindow?.windowTitle || ''
        );
        if (observationAllowed === false) {
          setLastContextAnalysis(null);
          setVisualInferenceError('Visual analysis skipped for an excluded application or window.');
          return;
        }
        const res = await client.submitContext({
          session_id: sid,
          user_question:
            'Describe the current on-screen activity and meaningful changes from recent observations. Report visible errors only when clearly shown, and state uncertainty rather than guessing.',
          active_application: activeWindow?.available
            ? {
                app_name: activeWindow.appName,
                window_title: activeWindow.windowTitle,
                app_type: activeWindow.appType,
              }
            : undefined,
          screenshot_base64: ev.frameBase64,
          screenshot_mime_type: ev.mimeType,
          screenshot_consent_granted: true,
          local_only: true,
        });
        if (res.data) {
          // A user command may have started while this passive observation was
          // in flight; its reply owns the HUD, so don't overwrite it.
          if (activeCommandAbortRef.current !== null) return;
          setLastContextAnalysis(res.data);
          if (res.data.detected_issue && res.data.detected_issue !== lastWatchedIssueRef.current) {
            lastWatchedIssueRef.current = res.data.detected_issue;
          }
        }
      } catch (error) {
        setVisualInferenceError(
          error instanceof Error ? error.message : 'Local visual analysis failed.'
        );
      } finally {
        setVisualInferenceLatencyMs(Math.round(performance.now() - inferenceStartedAt));
        visualInferenceBusyRef.current = false;
        setIsVisualInferenceBusy(false);
        const pendingFrame = pendingVisualFrameRef.current;
        pendingVisualFrameRef.current = null;
        if (pendingFrame && isScreenContextEnabledRef.current) {
          setTimeout(() => void handleSignificantScreenChange(pendingFrame), 0);
        }
      }
    },
    [isRecording, isPaused, isSpeaking, isSubmittingCommand]
  );

  const {
    captureCurrentFrameBase64,
    latestPreview,
    screenShareStatus,
    screenShareError,
    lastFrameAt,
    availableSources,
    selectedSourceIndex,
    captureFps,
    pauseObservation,
    resumeObservation,
    restartObservation,
    selectSource,
  } = useLiveScreenShare({
    enabled:
      isScreenContextEnabled &&
      typeof window !== 'undefined' &&
      Boolean(window.desktopAPI?.setCompactOrbMode),
    onSignificantChange: (ev) => {
      void handleSignificantScreenChange(ev);
    },
    onContextSnapshot: (snapshot) => {
      if (!isScreenContextEnabledRef.current) return;
      setLiveExternalWindow(snapshot);
    },
    minDiffRatio: 0.08,
    changeCooldownMs: 7000,
  });

  useEffect(() => {
    segmentsLengthRef.current = segments.length;
  }, [segments.length]);

  const transcribeWakeClip = useCallback(async (audioBlob: Blob, mimeType: string): Promise<string | null> => {
    const audioBase64 = await blobToBase64(audioBlob);
    if (!audioBase64) return null;
    const client = new TypedVoicebotClient();
    const res = await client.transcribeAudio({
      audio_base64: audioBase64,
      mime_type: mimeType || 'audio/webm',
    });
    const text = res.data?.text?.trim();
    if (!text || text === 'No speech detected') return null;
    return text;
  }, []);

  const handleWakeDetected = useCallback(
    (match: WakeWordMatch) => {
      setWakeActivationSeq((prev) => prev + 1);
      wasVoiceConversationRef.current = true;
      if (typeof window !== 'undefined' && window.desktopAPI?.focusMiniHud) {
        void window.desktopAPI.focusMiniHud().catch(() => {});
      }
      if (match.inlineCommand) {
        setLiveTranscriptRef.current(match.inlineCommand);
        void handleSubmitCommandRef.current(match.inlineCommand, { fromVoice: true });
        return;
      }
      setLiveTranscriptRef.current(`${match.wakePhrase || 'Hey'} — listening...`);
      // Brief handoff delay so passive wake monitor releases mic before active command recorder opens
      setTimeout(() => {
        void startRecording();
      }, 160);
    },
    [startRecording]
  );

  useWakeWord({
    enabled: wakeWordEnabled,
    paused:
      isRecording ||
      isPaused ||
      isSpeaking ||
      isSubmittingCommand ||
      wakeActivationSeq < 0,
    onTranscribeClip: transcribeWakeClip,
    onWakeDetected: handleWakeDetected,
  });

  // Stop neural audio, speechSynthesis, and host TTS immediately (Barge-In)
  const stopSpeaking = useCallback(() => {
    if (ttsAbortRef.current) {
      try {
        ttsAbortRef.current.abort();
      } catch {
        // Ignore abort errors
      }
      ttsAbortRef.current = null;
    }
    if (ttsAudioRef.current) {
      try {
        ttsAudioRef.current.pause();
        ttsAudioRef.current.src = '';
      } catch {
        // Ignore HTMLAudioElement pause errors
      }
      ttsAudioRef.current = null;
    }
    if (ttsAudioUrlRef.current && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      try {
        URL.revokeObjectURL(ttsAudioUrlRef.current);
      } catch {
        // Ignore URL cleanup errors
      }
      ttsAudioUrlRef.current = null;
    }
    if (typeof window !== 'undefined' && 'speechSynthesis' in window && window.speechSynthesis) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // Ignore speechSynthesis cancel failures
      }
    }
    if (typeof window !== 'undefined' && window.desktopAPI?.stopSpeech) {
      void window.desktopAPI.stopSpeech().catch(() => {});
    }
    setIsSpeaking(false);
  }, []);

  const speakWithFallback = useCallback((text: string) => {
    const desktopApi = typeof window !== 'undefined' ? window.desktopAPI : undefined;
    const hasWebSpeech =
      typeof window !== 'undefined' &&
      'speechSynthesis' in window &&
      Boolean(window.speechSynthesis) &&
      typeof SpeechSynthesisUtterance !== 'undefined';

    const voicesAvailable =
      hasWebSpeech && typeof window.speechSynthesis.getVoices === 'function'
        ? window.speechSynthesis.getVoices().length > 0
        : false;

    if (desktopApi?.speakText && (!hasWebSpeech || (!voicesAvailable && desktopApi.platform === 'linux'))) {
      setIsSpeaking(true);
      void desktopApi.speakText(text).finally(() => {
        setIsSpeaking(false);
      });
      return;
    }

    if (!hasWebSpeech) {
      setIsSpeaking(false);
      return;
    }
    try {
      window.speechSynthesis.cancel();
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.pitch = 1.08;
      utterance.rate = 0.96;
      utterance.onstart = () => setIsSpeaking(true);
      utterance.onend = () => setIsSpeaking(false);
      utterance.onerror = () => setIsSpeaking(false);
      setIsSpeaking(true);
      window.speechSynthesis.speak(utterance);
    } catch {
      setIsSpeaking(false);
    }
  }, []);

  const handleSpeechBargeIn = useCallback(() => {
    if (followUpTimerRef.current) {
      clearTimeout(followUpTimerRef.current);
      followUpTimerRef.current = null;
    }
    interruptedByUserRef.current = true;
    wasVoiceConversationRef.current = true;
    stopSpeaking();
    setLiveTranscriptRef.current('Listening...');
    setTimeout(() => {
      void initBackendSessionRef.current();
      void startRecording();
    }, 75);
  }, [startRecording, stopSpeaking]);

  useSpeechBargeIn({
    enabled:
      isDesktopApp &&
      voiceReplyEnabled &&
      isSpeaking &&
      !isRecording &&
      !isPaused,
    onInterrupt: handleSpeechBargeIn,
  });

  useEffect(() => {
    const prevSpeaking = wasSpeakingRef.current;
    wasSpeakingRef.current = isSpeaking;

    if (!isDesktopApp) return;

    if (prevSpeaking && !isSpeaking) {
      if (interruptedByUserRef.current) {
        interruptedByUserRef.current = false;
        return;
      }
      if (
        wasVoiceConversationRef.current &&
        !isRecording &&
        !isPaused &&
        !isSubmittingCommand &&
        !pendingFileDelete &&
        !pendingDesktopSequence
      ) {
        if (followUpTimerRef.current) {
          clearTimeout(followUpTimerRef.current);
        }
        followUpTimerRef.current = setTimeout(() => {
          followUpTimerRef.current = null;
          if (!wasVoiceConversationRef.current) return;
          void initBackendSessionRef.current();
          void startRecording({ noSpeechTimeoutMs: 5500 });
        }, 180);
      }
    }
  }, [
    isDesktopApp,
    isSpeaking,
    isRecording,
    isPaused,
    isSubmittingCommand,
    pendingFileDelete,
    pendingDesktopSequence,
    startRecording,
  ]);

  const speakAssistantReply = useCallback(
    (text: string) => {
      if (!voiceReplyEnabled || !text.trim()) return;
      if (followUpTimerRef.current) {
        clearTimeout(followUpTimerRef.current);
        followUpTimerRef.current = null;
      }
      interruptedByUserRef.current = false;
      stopSpeaking();

      const canPlayHtmlAudio =
        typeof window !== 'undefined' &&
        typeof Audio !== 'undefined' &&
        typeof URL !== 'undefined' &&
        typeof URL.createObjectURL === 'function';

      if (!canPlayHtmlAudio) {
        speakWithFallback(text);
        return;
      }

      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      ttsAbortRef.current = controller;
      setIsSpeaking(true);

      const client = new TypedVoicebotClient();
      void client
        .synthesizeSpeech(text, { signal: controller?.signal })
        .then(async (audioBlob) => {
          if (ttsAbortRef.current !== controller) {
            return;
          }
          if (!audioBlob || audioBlob.size < 64) {
            speakWithFallback(text);
            return;
          }
          const objectUrl = URL.createObjectURL(audioBlob);
          const audio = new Audio(objectUrl);
          ttsAudioUrlRef.current = objectUrl;
          ttsAudioRef.current = audio;

          const cleanup = () => {
            if (ttsAudioRef.current === audio) {
              ttsAudioRef.current = null;
            }
            if (ttsAudioUrlRef.current === objectUrl) {
              ttsAudioUrlRef.current = null;
            }
            URL.revokeObjectURL(objectUrl);
            setIsSpeaking(false);
          };

          audio.onended = cleanup;
          audio.onerror = cleanup;
          await audio.play();
        })
        .catch((err: unknown) => {
          if (err instanceof Error && err.name === 'AbortError') {
            setIsSpeaking(false);
            return;
          }
          speakWithFallback(text);
        });
    },
    [speakWithFallback, stopSpeaking, voiceReplyEnabled]
  );

  // Stop speaking automatically if user starts capturing voice (automatic barge-in)
  useEffect(() => {
    if (recordingState === 'recording' && isSpeaking) {
      stopSpeaking();
    }
  }, [recordingState, isSpeaking, stopSpeaking]);

  // Selected session lookup
  const selectedSession = useMemo(() => {
    return recordingHistory.find((s) => s.id === selectedSessionId) || null;
  }, [recordingHistory, selectedSessionId]);

  // Week 3: Connect to backend session and SSE event stream when voice capture starts
  const initBackendSessionAndStream = useCallback(async (): Promise<string | null> => {
    setStreamStatus('Connecting');
    suppressedSseTurnTextRef.current = null;

    let initPromise: Promise<string | null> | null = null;
    initPromise = (async (): Promise<string | null> => {
      try {
        const client = new TypedVoicebotClient();
        const res = await client.createSession();
        if (res.success && res.data?.session_id) {
          const sid = res.data.session_id;
          setBackendSessionId(sid);
          backendSessionIdRef.current = sid;
          setBackendSessionStatus(res.data.status || 'created');

          if (streamCleanupRef.current) {
            streamCleanupRef.current();
          }

          const cleanup = client.subscribeToSessionEvents(sid, {
            onStatusChange: (status) => {
              setStreamStatus(status);
            },
            onEvent: (event: EventEnvelope) => {
            if (event.event_type === 'session.status' && event.payload?.status) {
              setBackendSessionStatus(String(event.payload.status));
            } else if (
              (event.event_type === 'transcript.segment' || event.event_type === 'transcript.final') &&
              event.payload
            ) {
              const p = event.payload as {
                text?: string;
                segments?: TranscriptSegment[];
                segment?: TranscriptSegment;
                id?: string;
                confidence?: number;
                start_time?: number;
                end_time?: number;
                is_final?: boolean;
              };
              const incomingList: TranscriptSegment[] = Array.isArray(p.segments) && p.segments.length > 0
                ? p.segments
                : p.segment
                  ? [p.segment]
                  : p.text
                    ? [
                        {
                          id: p.id || `sse-seg-${event.event_id || Date.now()}`,
                          text: p.text,
                          confidence: typeof p.confidence === 'number' ? p.confidence : 0.96,
                          start_time: typeof p.start_time === 'number' ? p.start_time : 0,
                          end_time: typeof p.end_time === 'number' ? p.end_time : 1,
                          is_final:
                            event.event_type === 'transcript.final' ? true : p.is_final ?? true,
                          revision: 1,
                        },
                      ]
                    : [];

              if (incomingList.length > 0) {
                const suppressedText = suppressedSseTurnTextRef.current;
                if (
                  suppressedText &&
                  incomingList.every((item) => item.text.trim() === suppressedText)
                ) {
                  return;
                }
                if (isSttUploadInFlightRef.current && event.event_type === 'transcript.final') {
                  incomingList.forEach((item) => {
                    const cleanItem = item.text.trim();
                    if (cleanItem) {
                      sseSttTextsDuringUploadRef.current.add(cleanItem);
                    }
                  });
                }
                setSegments((prev) => {
                  const next = [...prev];
                  for (const item of incomingList) {
                    const resolvedId =
                      event.event_type === 'transcript.final' && item.id && event.event_id
                        ? `${item.id}-${event.event_id}`
                        : item.id;
                    const idx = next.findIndex((existing) => existing.id === resolvedId);
                    if (idx >= 0) {
                      next[idx] = { ...next[idx], ...item, id: resolvedId };
                    } else {
                      next.push({
                        ...item,
                        id: resolvedId || `sse-seg-${Date.now()}-${++segmentSeqRef.current}`,
                        start_time:
                          typeof item.start_time === 'number' && item.start_time > 0
                            ? item.start_time
                            : next.length * 2,
                        end_time:
                          typeof item.end_time === 'number' && item.end_time > 0
                            ? item.end_time
                            : next.length * 2 + 1.5,
                      });
                    }
                  }
                  return next;
                });
              }
            } else if (event.event_type === 'workflow.plan' && event.payload) {
              // Handle incoming workflow plan or status update
              const payload = event.payload as unknown as WorkflowPlanPayload;
              const planData = payload.plan || (payload as unknown as ActionPlan);
              if (planData && planData.goal) {
                setActivePlan(planData);
                setIsDemoPlan(false);
              } else if (payload.plan_id && payload.status) {
                setActivePlan((prev) => {
                  if (!prev || prev.plan_id !== payload.plan_id) return prev;
                  return {
                    ...prev,
                    status: payload.status || prev.status,
                  };
                });
              }
            } else if (event.event_type === 'workflow.step' && event.payload) {
              // Handle step-level update
              const update = event.payload as unknown as WorkflowStepUpdatePayload;
              setActivePlan((prev) => {
                if (!prev) return prev;
                // Verify the event's plan_id matches the active plan before updating
                if (update.plan_id && update.plan_id !== prev.plan_id) {
                  return prev;
                }

                const updatedSteps = prev.steps.map((step) => {
                  const isMatch =
                    (update.step_id && step.id === update.step_id) ||
                    (update.id && step.id === update.id) ||
                    (typeof update.step_number === 'number' && step.step_number === update.step_number);
                  if (!isMatch) return step;
                  return {
                    ...step,
                    status: update.status || step.status,
                    result: update.result !== undefined ? update.result : step.result,
                    error: update.error !== undefined ? update.error : step.error,
                    tool_name: update.tool_name || step.tool_name,
                  };
                });

                // Safe plan status transitions: verify pending/running steps
                const hasRunning = updatedSteps.some((s) => s.status === 'running');
                const hasPending = updatedSteps.some((s) => s.status === 'pending');
                const hasFailed = updatedSteps.some((s) => s.status === 'failed');
                const hasRejected = updatedSteps.some((s) => s.status === 'rejected');
                const hasCancelled = updatedSteps.some((s) => s.status === 'cancelled');
                const allCompleted =
                  updatedSteps.length > 0 && updatedSteps.every((s) => s.status === 'completed');

                let nextPlanStatus = prev.status;
                if (hasFailed) {
                  nextPlanStatus = 'FAILED';
                } else if (hasRejected) {
                  nextPlanStatus = 'REJECTED';
                } else if (hasCancelled && !hasRunning && !hasPending) {
                  nextPlanStatus = 'CANCELLED';
                } else if (allCompleted && !hasRunning && !hasPending) {
                  nextPlanStatus = 'COMPLETED';
                } else if (hasRunning) {
                  nextPlanStatus = 'EXECUTING';
                }

                return {
                  ...prev,
                  steps: updatedSteps,
                  status: nextPlanStatus,
                  current_step_index:
                    typeof update.step_number === 'number'
                      ? Math.max(0, update.step_number - 1)
                      : prev.current_step_index,
                };
              });
            } else if (event.event_type === 'approval.request' && event.payload) {
              // Week 3 D19: Handle incoming human approval request
              const req = event.payload as unknown as Partial<ApprovalRequest>;
              const reqId = req.request_id || `req-${Date.now()}`;
              if (!decidedRequestIdsRef.current.has(reqId)) {
                const targetPlan = activePlanRef.current;
                const validatedRequest: ApprovalRequest = {
                  request_id: reqId,
                  plan_id: req.plan_id || targetPlan?.plan_id || 'unknown-plan',
                  session_id: req.session_id || sid,
                  safety_level: req.safety_level || (targetPlan?.overall_safety_level === 'D' ? 'D' : 'C'),
                  status: 'PENDING',
                  created_at: req.created_at || Date.now() / 1000,
                  action: req.action || req.description,
                  description: req.description,
                  tool_name: req.tool_name,
                  step_number: req.step_number,
                  step_id: req.step_id,
                  parameters: req.parameters,
                  risks: req.risks,
                  risk_assessment: req.risk_assessment,
                };

                setActiveApprovalRequest(validatedRequest);
                setApprovalDecisionError(null);
                setIsApprovalDialogOpen(true);

                // Transition plan status to AWAITING_APPROVAL
                setActivePlan((prev) => {
                  if (!prev) return prev;
                  if (validatedRequest.plan_id && validatedRequest.plan_id !== prev.plan_id) {
                    return prev;
                  }
                  if (
                    prev.status === 'COMPLETED' ||
                    prev.status === 'FAILED' ||
                    prev.status === 'REJECTED'
                  ) {
                    return prev;
                  }
                  return {
                    ...prev,
                    status: 'AWAITING_APPROVAL',
                  };
                });
              }
            } else if (event.event_type === 'approval.decision' && event.payload) {
              const dec = event.payload as {
                request_id?: string;
                plan_id?: string;
                decision?: string;
                reason?: string;
                decided_by?: string;
                decided_at?: number;
              };
              const decReqId = dec.request_id;
              const decisionUpper = String(dec.decision || '').toUpperCase();
              if (decReqId) {
                decidedRequestIdsRef.current.add(decReqId);
                setDecidedRequestIds(new Set(decidedRequestIdsRef.current));
              }
              setActiveApprovalRequest((prev) => {
                if (!prev) return prev;
                if (decReqId && prev.request_id !== decReqId) return prev;
                const mappedStatus =
                  decisionUpper === 'EXPIRED'
                    ? 'EXPIRED'
                    : decisionUpper === 'REJECTED'
                      ? 'REJECTED'
                      : 'APPROVED';
                return {
                  ...prev,
                  status: mappedStatus,
                  decided_at: dec.decided_at || Date.now() / 1000,
                  decided_by: dec.decided_by || 'operator',
                  reason: dec.reason || prev.reason,
                };
              });
              setActivePlan((prev) => {
                if (!prev) return prev;
                if (dec.plan_id && prev.plan_id !== dec.plan_id) return prev;
                if (decisionUpper === 'EXPIRED') {
                  return { ...prev, status: 'EXPIRED' };
                }
                if (decisionUpper === 'REJECTED') {
                  return {
                    ...prev,
                    status: 'REJECTED',
                    rejected_at: dec.decided_at || Date.now() / 1000,
                    rejection_reason: dec.reason || 'Rejected by operator',
                    steps: prev.steps.map((s) =>
                      s.status === 'pending' || s.status === 'running'
                        ? { ...s, status: 'rejected' as const }
                        : s
                    ),
                  };
                }
                if (decisionUpper === 'APPROVED') {
                  return {
                    ...prev,
                    status: prev.status === 'AWAITING_APPROVAL' ? 'APPROVED' : prev.status,
                    approved_at: dec.decided_at || Date.now() / 1000,
                  };
                }
                return prev;
              });
              setIsApprovalDialogOpen(false);
            }
          },
          onError: () => {
            setStreamStatus('Error');
          },
        });
          streamCleanupRef.current = cleanup;
          return sid;
        } else {
          setStreamStatus('Error');
          return null;
        }
      } catch {
        // Gracefully handle session creation failure without breaking voice recording
        setStreamStatus('Error');
        return null;
      } finally {
        if (pendingSessionInitRef.current === initPromise) {
          pendingSessionInitRef.current = null;
        }
      }
    })();

    pendingSessionInitRef.current = initPromise;
    return initPromise;
  }, []);

  // Demo workflow fixture for testing in mock mode (strictly badged as simulated)
  const handleTriggerDemoPlan = useCallback(() => {
    const demoPlan: ActionPlan = {
      plan_id: `plan-demo-${Date.now()}`,
      session_id: backendSessionId || 'session-simulated-demo',
      goal: 'Scan workspace files, extract error metrics, and calculate summary stats',
      current_step_index: 0,
      overall_safety_level: 'B',
      requires_approval: false,
      status: 'EXECUTING',
      created_at: Date.now() / 1000,
      steps: [
        {
          id: 'step-demo-1',
          step_number: 1,
          description: 'Search workspace files for error diagnostic logs',
          tool_name: 'file.search',
          safety_level: 'A',
          status: 'completed',
          result: { files: ['logs/diagnostic_report.json'] },
          retry_count: 0,
        },
        {
          id: 'step-demo-2',
          step_number: 2,
          description: 'Read file content and extract latency samples',
          tool_name: 'file.read',
          safety_level: 'B',
          status: 'running',
          retry_count: 0,
        },
        {
          id: 'step-demo-3',
          step_number: 3,
          description: 'Evaluate statistical median and error rate',
          tool_name: 'calculator.eval',
          safety_level: 'A',
          status: 'pending',
          retry_count: 0,
        },
      ],
    };
    setActivePlan(demoPlan);
    setIsDemoPlan(true);
  }, [backendSessionId]);

  // Week 3 D19: Human-in-the-Loop Approval Decision Handlers
  const handleApproveAction = useCallback((requestId: string, reason?: string) => {
    // Prevent duplicate decisions
    if (decidedRequestIdsRef.current.has(requestId)) {
      return;
    }
    decidedRequestIdsRef.current.add(requestId);
    setDecidedRequestIds(new Set(decidedRequestIdsRef.current));

    setActiveApprovalRequest((prev) => {
      if (!prev || prev.request_id !== requestId) return prev;
      return {
        ...prev,
        status: 'APPROVED',
        decided_at: Date.now() / 1000,
        decided_by: 'operator',
        reason,
      };
    });

    // Update active plan status to APPROVED
    setActivePlan((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        status: 'APPROVED',
        approved_at: Date.now() / 1000,
      };
    });

    setIsApprovalDialogOpen(false);

    if (backendSessionIdRef.current && !isDemoPlanRef.current) {
      const client = new TypedVoicebotClient();
      void client.submitApprovalDecision(requestId, 'APPROVED', reason).catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : '';
        if (msg.includes('HTTP 410')) {
          setActiveApprovalRequest((prev) => (prev ? { ...prev, status: 'EXPIRED' } : prev));
          setActivePlan((prev) => (prev ? { ...prev, status: 'EXPIRED' } : prev));
          const expMsg = 'Approval request expired before decision was recorded.';
          setApprovalDecisionError(expMsg);
          setErrorMessage(expMsg);
        } else if (msg.includes('HTTP 409')) {
          const dupMsg = 'Approval request was already decided.';
          setApprovalDecisionError(dupMsg);
          setErrorMessage(dupMsg);
        }
      });
    }
  }, [setErrorMessage]);

  const handleRejectAction = useCallback((requestId: string, reason?: string) => {
    // Prevent duplicate decisions
    if (decidedRequestIdsRef.current.has(requestId)) {
      return;
    }
    decidedRequestIdsRef.current.add(requestId);
    setDecidedRequestIds(new Set(decidedRequestIdsRef.current));

    setActiveApprovalRequest((prev) => {
      if (!prev || prev.request_id !== requestId) return prev;
      return {
        ...prev,
        status: 'REJECTED',
        decided_at: Date.now() / 1000,
        decided_by: 'operator',
        reason: reason || 'Rejected by operator',
      };
    });

    // Non-negotiable safety rule: Rejection must NEVER trigger execution!
    // Safely mark active plan and all pending/running steps as rejected
    setActivePlan((prev) => {
      if (!prev) return prev;
      const updatedSteps = prev.steps.map((step) => {
        if (step.status === 'pending' || step.status === 'running') {
          return { ...step, status: 'rejected' as const };
        }
        return step;
      });
      return {
        ...prev,
        status: 'REJECTED',
        rejected_at: Date.now() / 1000,
        rejection_reason: reason || 'Rejected by operator',
        steps: updatedSteps,
      };
    });

    setIsApprovalDialogOpen(false);

    if (backendSessionIdRef.current && !isDemoPlanRef.current) {
      const client = new TypedVoicebotClient();
      void client
        .submitApprovalDecision(requestId, 'REJECTED', reason || 'Rejected by operator')
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : '';
          if (msg.includes('HTTP 410')) {
            setActiveApprovalRequest((prev) => (prev ? { ...prev, status: 'EXPIRED' } : prev));
            setActivePlan((prev) => (prev ? { ...prev, status: 'EXPIRED' } : prev));
            setApprovalDecisionError('Approval request expired before rejection could be recorded.');
          } else if (msg.includes('HTTP 409')) {
            setApprovalDecisionError('Approval request was already decided.');
          }
        });
    }
  }, []);

  // Week 4 & Phase 4: Context-Aware / Pipeline Command Submission (Studio & Mini-HUD)
  const handleSubmitCommand = useCallback(
    async (
      commandText: string,
      options?: { skipTranscriptAppend?: boolean; fromVoice?: boolean }
    ) => {
      const clean = commandText.trim();
      if (!clean) return;
      if (followUpTimerRef.current) {
        clearTimeout(followUpTimerRef.current);
        followUpTimerRef.current = null;
      }
      stopSpeaking();
      if (options?.skipTranscriptAppend || options?.fromVoice) {
        if (
          /^(?:bye|goodbye|see\s+you|thanks|thank\s+you|that'?s\s+all|stop\s+listening|never\s+mind)$/i.test(
            clean
          )
        ) {
          wasVoiceConversationRef.current = false;
        } else {
          wasVoiceConversationRef.current = true;
        }
      } else {
        wasVoiceConversationRef.current = false;
      }

      if (pendingFileDelete && typeof window !== 'undefined' && window.desktopAPI?.confirmFileDelete) {
        if (/^(?:yes|yeah|yep|confirm|approve|ok|okay|delete(?:\s+it)?)$/i.test(clean)) {
          const currentPending = pendingFileDelete;
          setPendingFileDelete(null);
          try {
            const delRes = await window.desktopAPI.confirmFileDelete({
              deleteToken: currentPending.deleteToken,
              approve: true,
            });
            setAssistantReply(delRes.message);
            speakAssistantReply(delRes.message);
          } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : 'Failed to delete item.';
            setAssistantReply(msg);
            speakAssistantReply(msg);
          }
          return;
        }
        if (/^(?:no|nope|cancel|stop|don'?t)$/i.test(clean)) {
          const currentPending = pendingFileDelete;
          setPendingFileDelete(null);
          await window.desktopAPI.confirmFileDelete({
            deleteToken: currentPending.deleteToken,
            approve: false,
          }).catch(() => {});
          const cancelMsg = 'Delete cancelled.';
          setAssistantReply(cancelMsg);
          speakAssistantReply(cancelMsg);
          return;
        }
      }

      activeCommandAbortRef.current?.abort();
      const commandController = new AbortController();
      activeCommandAbortRef.current = commandController;
      const commandSignal = commandController.signal;
      // Drop stale results from the previous turn so an old answer or an old
      // on-screen "issue" can never be mistaken for the reply to this command.
      setAssistantReply('');
      setLastContextAnalysis(null);
      lastWatchedIssueRef.current = null;
      setIsSubmittingCommand(true);
      setLastCommandText(clean);

      if (!options?.skipTranscriptAppend) {
        const userSegment: TranscriptSegment = {
          id: `cmd-seg-${Date.now()}`,
          text: clean,
          confidence: 0.99,
          start_time: segments.length * 2,
          end_time: segments.length * 2 + Math.max(1, Math.ceil(clean.length / 15)),
          is_final: true,
          revision: 1,
        };
        setSegments((prev) => [...prev, userSegment]);
      }

      try {
        const client = new TypedVoicebotClient();
        let sid = backendSessionIdRef.current;
        if (!sid) {
          const sessionRes = await client.createSession(undefined, commandSignal);
          if (sessionRes.success && sessionRes.data?.session_id) {
            sid = sessionRes.data.session_id;
            setBackendSessionId(sid);
            setBackendSessionStatus(sessionRes.data.status || 'created');
          }
        }

        const runtimeDesktopApi = typeof window !== 'undefined' ? window.desktopAPI : undefined;
        const hasWaylandAgentRuntime = Boolean(
          runtimeDesktopApi?.executeAgentSteps && sid && typeof client.assistantTurn === 'function'
        );
        const isDestructiveDesktopRequest = /\b(rm\s+-rf|sudo|format|mkfs|shutdown|reboot|wipe|erase)\b/i.test(clean);

        // Phase 5: Explicit target-window resolution in browser/approval mode (or destructive guard)
        const parsedPlan =
          !hasWaylandAgentRuntime || isDestructiveDesktopRequest
            ? parseUserDesktopCommand(clean)
            : null;
        if (parsedPlan) {
          setPendingDesktopSequence(null);
          setPendingTargetCandidates(null);
          setPendingCommandPlan(null);
          setRequestedTargetAppName(parsedPlan.explicitTargetApp);

          const desktopApi = typeof window !== 'undefined' ? window.desktopAPI : undefined;
          let resolvedTarget: ExternalWindowInfo | null = null;

          if (parsedPlan.explicitTargetApp) {
            if (desktopApi?.findTargetWindows) {
              let matches: ExternalWindowInfo[] = [];
              try {
                matches = await desktopApi.findTargetWindows(parsedPlan.explicitTargetApp);
              } catch (lookupErr: unknown) {
                const reasonMsg =
                  lookupErr instanceof Error && lookupErr.message
                    ? lookupErr.message
                    : `Unable to detect open windows for ${parsedPlan.explicitTargetApp}. Check OS Accessibility/display permissions and try again.`;
                setDesktopActionState('idle');
                setDesktopActionMessage(reasonMsg);
                setAssistantReply(reasonMsg);
                speakAssistantReply(reasonMsg);
                return;
              }
              if (matches.length === 0) {
                let notOpenMsg = `${parsedPlan.explicitTargetApp} is not currently running or has no open window. Please open ${parsedPlan.explicitTargetApp} first and try again.`;
                if (desktopApi.getPermissionsStatus) {
                  try {
                    const perms = await desktopApi.getPermissionsStatus();
                    if (!perms.automationSupported && perms.notes) {
                      notOpenMsg = perms.notes;
                    }
                  } catch {
                    // Preserve standard message if permissions query fails
                  }
                }
                setDesktopActionState('idle');
                setDesktopActionMessage(notOpenMsg);
                setAssistantReply(notOpenMsg);
                speakAssistantReply(notOpenMsg);
                return;
              }
              if (matches.length > 1) {
                setPendingCommandPlan(parsedPlan);
                setPendingTargetCandidates(matches);
                setDesktopActionState('idle');
                const pickMsg = `Found ${matches.length} open ${parsedPlan.explicitTargetApp} windows. Select the exact target window before approving.`;
                setDesktopActionMessage(pickMsg);
                setAssistantReply(pickMsg);
                speakAssistantReply(pickMsg);
                return;
              }
              resolvedTarget = matches[0];
            } else {
              resolvedTarget = {
                available: true,
                appName: parsedPlan.explicitTargetApp,
                processName: parsedPlan.explicitTargetApp.toLowerCase(),
                windowTitle: `${parsedPlan.explicitTargetApp} (Browser Preview)`,
                appType: 'other',
              };
            }
          } else {
            const candidate =
              liveExternalWindow?.available
                ? liveExternalWindow
                : desktopApi?.getActiveExternalWindow
                  ? await desktopApi.getActiveExternalWindow()
                  : null;
            if (!candidate || !candidate.available) {
              const needAppMsg =
                candidate?.unavailableReason ||
                "Could not verify a specific target window. Include the app name (e.g., 'Type Hello World in Notepad') or enable Screen Context.";
              setDesktopActionState('idle');
              setDesktopActionMessage(needAppMsg);
              setAssistantReply(needAppMsg);
              speakAssistantReply(needAppMsg);
              return;
            }
            resolvedTarget = candidate;
          }

          const proposedDesktopSeq = finalizeSequenceWithTarget(parsedPlan, resolvedTarget);
          const initStatuses: Record<string, ActionStepExecutionStatus> = {};
          proposedDesktopSeq.steps.forEach((step) => {
            initStatuses[step.stepId] = 'pending';
          });
          desktopCancelRef.current = false;
          desktopEmergencyStopRef.current = false;
          setPendingDesktopSequence(proposedDesktopSeq);
          setDesktopStepStatuses(initStatuses);
          setDesktopActionState('awaiting_approval');
          setDesktopVerifiedApp(proposedDesktopSeq.targetWindow.appName);
          setDesktopActionMessage(
            `Approval required for ${proposedDesktopSeq.steps.length} step(s) targeting ${proposedDesktopSeq.targetWindow.appName} — "${proposedDesktopSeq.targetWindow.windowTitle}".`
          );
          const gateMsg = `Prepared ${proposedDesktopSeq.steps.length}-step controlled action for ${proposedDesktopSeq.targetWindow.appName} (${proposedDesktopSeq.targetWindow.windowTitle}). Review and approve before execution.`;
          setAssistantReply(gateMsg);
          speakAssistantReply(gateMsg);
          return;
        }

        // Use the latest frame from the continuous observation stream.
        let activeWindowPayload: WindowContextData = {
          app_name: liveExternalWindow?.appName || 'Active Desktop',
          window_title: liveExternalWindow?.windowTitle || 'Workspace',
          app_type: liveExternalWindow?.appType || 'other',
        };
        let screenshotB64: string | undefined;
        let screenshotMime: 'image/jpeg' | undefined;

        if (isScreenContextEnabledRef.current) {
          const desktopApi = typeof window !== 'undefined' ? window.desktopAPI : undefined;
          if (desktopApi?.getActiveExternalWindow) {
            try {
              const activeWindow = await desktopApi.getActiveExternalWindow();
              if (activeWindow.available) {
                setLiveExternalWindow(activeWindow);
                activeWindowPayload = {
                  app_name: activeWindow.appName,
                  window_title: activeWindow.windowTitle,
                  app_type: activeWindow.appType,
                };
              }
            } catch {
              // Keep the most recent active-window context if detection is temporarily unavailable.
            }
          }

          const liveFrame = captureCurrentFrameBase64();
          if (liveFrame?.base64) {
            screenshotB64 = liveFrame.base64;
            screenshotMime = liveFrame.mimeType;
          } else if (desktopApi?.captureVisualSnapshot) {
            try {
              const snap = await desktopApi.captureVisualSnapshot();
              if (snap?.imageBase64) {
                screenshotB64 = snap.imageBase64;
                screenshotMime = 'image/jpeg';
              }
            } catch {
              // Fall back to active-window / AT-SPI metadata if snapshot fails.
            }
          }
        }

        // Unified fast Assistant turn (app/browser launch, AT-SPI 3rd-party app reading, Wayland agent steps, visual highlights)
        if (sid && typeof client.assistantTurn === 'function') {
          try {
            const historyPayload =
              dialogueHistoryRef.current.length > 0
                ? dialogueHistoryRef.current.slice(-8)
                : segments.slice(-6).map((seg) => ({
                    role: 'user' as const,
                    content: seg.text,
                  }));
            dialogueHistoryRef.current = [
              ...dialogueHistoryRef.current.slice(-14),
              { role: 'user', content: clean },
            ];
            const desktopApi = typeof window !== 'undefined' ? window.desktopAPI : undefined;
            let appContextPayload:
              | {
                  app_name: string;
                  window_title: string;
                  app_type: 'ide' | 'browser' | 'terminal' | 'document' | 'other';
                  visible_text?: string;
                  controls?: Array<{
                    role: string;
                    label: string;
                    x: number;
                    y: number;
                    width: number;
                    height: number;
                  }>;
                  screen_width?: number;
                  screen_height?: number;
                }
              | undefined;
            if (desktopApi?.readThirdPartyApp) {
              try {
                const appHintMatch = clean.match(
                  /\b(?:in|into|on|read|from|inside)\s+(?:(?:the|my|current|currently|already|existing|open|opened|opend|new)\s+)*([a-zA-Z0-9 ._-]{2,32})$/i
                );
                const rawHint = appHintMatch?.[1]
                  ?.replace(/^(?:open|opened|opend|existing|new|current|the|my)\s+/i, '')
                  .trim();
                const isGenericHint =
                  !rawHint ||
                  /^(?:my\s+window|the\s+window|window|my\s+screen|the\s+screen|screen|this\s+window|this\s+screen|my\s+app|this\s+app|app|here|desktop|one)$/i.test(
                    rawHint
                  );
                const wantsCurrentScreenContext =
                  isScreenContextEnabledRef.current &&
                  /\b(?:screen|window|this|here|what(?:'s|s|\s+is)|inside|see|look|check|stuck|error|describe|summarize|read|locate|where\s+is)\b/i.test(
                    clean
                  );
                let atspiRes = null;
                if (!isGenericHint) {
                  atspiRes = await desktopApi.readThirdPartyApp(rawHint);
                } else if (wantsCurrentScreenContext) {
                  atspiRes = await desktopApi.readThirdPartyApp(undefined);
                }
                const win = atspiRes?.window;
                if (win) {
                  const procLower = (win.processName || win.appName || '').toLowerCase();
                  const inferredType: 'ide' | 'browser' | 'terminal' | 'document' | 'other' =
                    /code|cursor|pycharm|idea|sublime|vim|emacs|gedit/.test(procLower)
                      ? 'ide'
                      : /brave|chrome|firefox|chromium|safari|edge/.test(procLower)
                        ? 'browser'
                        : /terminal|ptyxis|konsole|alacritty|kitty|gnome-terminal/.test(procLower)
                          ? 'terminal'
                          : /libreoffice|writer|calc|evince|okular|notion|obsidian/.test(procLower)
                            ? 'document'
                            : 'other';
                  appContextPayload = {
                    app_name: win.appName || activeWindowPayload.app_name,
                    window_title: win.windowTitle || activeWindowPayload.window_title,
                    app_type: inferredType,
                    visible_text: win.visibleText,
                    controls: win.controls,
                    screen_width: typeof window !== 'undefined' ? window.screen?.width || 1920 : 1920,
                    screen_height: typeof window !== 'undefined' ? window.screen?.height || 1080 : 1080,
                  };
                  activeWindowPayload = {
                    app_name: appContextPayload.app_name,
                    window_title: appContextPayload.window_title,
                    app_type: inferredType,
                  };
                }
              } catch {
                // Continue cleanly without AT-SPI details
              }
            }
            let installedAppNames: string[] | undefined;
            let availableApplications:
              | Array<{
                  id: string;
                  display_name: string;
                  status: 'active' | 'running' | 'minimized' | 'installed';
                  capabilities: string[];
                  active_task?: string;
                  recent_interactions: string[];
                }>
              | undefined;
            if (
              (desktopApi?.listApplications || desktopApi?.listInstalledApps) &&
              /\b(open|launch|start|close|work\s+on|use|write|type|paste|edit|save|create|add|put|insert|editor|text\s*editor|gedit|notepad|code|browser|terminal|window)\b/i.test(clean)
            ) {
              try {
                if (desktopApi.listApplications) {
                  const list: DesktopApplicationInfo[] = await desktopApi.listApplications();
                  availableApplications = list.slice(0, 40).map((application) => ({
                    id: application.id,
                    display_name: application.displayName,
                    status: application.status,
                    capabilities: application.capabilities.slice(0, 20),
                    active_task: application.activeTask,
                    recent_interactions: application.recentInteractions
                      .slice(-3)
                      .map((interaction) => interaction.summary),
                  }));
                  installedAppNames = list.slice(0, 40).map((application) => application.displayName);
                } else if (desktopApi.listInstalledApps) {
                  const list = await desktopApi.listInstalledApps();
                  installedAppNames = list.slice(0, 40).map((application) => application.name);
                }
              } catch {
                // Ignore app discovery errors
              }
            }
            const turnRes = await client.assistantTurn({
              session_id: sid,
              user_text: clean,
              active_application: isScreenContextEnabledRef.current ? activeWindowPayload : undefined,
              app_context: appContextPayload,
              installed_apps: installedAppNames,
              available_applications: availableApplications,
              // Only fresh, per-command context is sent. The last screen
              // observation is intentionally excluded: it belongs to whatever
              // was on screen for the previous command and would otherwise make
              // the model answer the wrong question.
              visible_text: appContextPayload?.visible_text,
              screenshot_base64: screenshotB64,
              screenshot_mime_type: screenshotMime,
              // Screen Context being on is the user's consent to share frames;
              // the frame itself is only attached when one has been captured.
              screenshot_consent_granted: isScreenContextEnabledRef.current,
              visual_context_enabled: isScreenContextEnabledRef.current,
              conversation_history: historyPayload,
            }, commandSignal);
            if (
              turnRes.success &&
              turnRes.data &&
              typeof turnRes.data.intent === 'string'
            ) {
              const turnData = turnRes.data;

              if (turnData.code_task?.kind === 'execute_code' || turnData.code_task?.kind === 'hello_world_c') {
                const runFn =
                  turnData.code_task.kind === 'execute_code' && desktopApi?.executeCodeTask
                    ? () =>
                        desktopApi.executeCodeTask!({
                          app: turnData.code_task!.app,
                          language: turnData.code_task!.language,
                          filename: turnData.code_task!.filename,
                          code: turnData.code_task!.code,
                          targetDir: turnData.code_task!.target_dir,
                          run: turnData.code_task!.run,
                        })
                    : desktopApi?.createRunHelloWorldC
                      ? () =>
                          desktopApi.createRunHelloWorldC!({
                            app: turnData.code_task!.app,
                            targetDir: turnData.code_task!.target_dir,
                          })
                      : null;

                if (!runFn) {
                  const unavailable =
                    'Saving and running this program requires the desktop app.';
                  setAssistantReply(unavailable);
                  speakAssistantReply(unavailable);
                  return;
                }

                setAssistantReply(
                  turnData.reply || 'Writing your code, opening your IDE, and running it now...'
                );
                try {
                  const result = await runFn();
                  dialogueHistoryRef.current = [
                    ...dialogueHistoryRef.current.slice(-14),
                    { role: 'assistant', content: result.message },
                  ];
                  setAssistantReply(result.message);
                  speakAssistantReply(result.output ? `Done. Program output: ${result.output}` : result.message);
                } catch (err: unknown) {
                  const message =
                    err instanceof Error
                      ? err.message
                      : 'Could not save and run the program.';
                  setAssistantReply(message);
                  speakAssistantReply(message);
                }
                return;
              }

              if (turnData.file_action && desktopApi?.performFileOperation) {
                const fileRes = await desktopApi.performFileOperation({
                  type: turnData.file_action.type,
                  pathQuery: turnData.file_action.path_query,
                  parentDir: turnData.file_action.parent_dir,
                  content: turnData.file_action.content,
                  append: turnData.file_action.append,
                });
                if (fileRes.requiresPermission && fileRes.deleteToken && fileRes.resolvedPath) {
                  setPendingFileDelete({
                    deleteToken: fileRes.deleteToken,
                    resolvedPath: fileRes.resolvedPath,
                    targetKind: fileRes.targetKind || 'file',
                    message: fileRes.message,
                    itemCount: fileRes.itemCount,
                  });
                  setAssistantReply(fileRes.message);
                  speakAssistantReply(
                    `Please confirm before deleting ${fileRes.targetKind || 'item'}.`
                  );
                  return;
                }
                if (fileRes.ok && typeof fileRes.content === 'string') {
                  const preview = fileRes.content.slice(0, 700);
                  const replyMsg = `${fileRes.message}\n${preview}`.trim();
                  setAssistantReply(replyMsg);
                  speakAssistantReply(fileRes.message);
                  return;
                }
                setAssistantReply(fileRes.message || turnData.reply || 'Done.');
                speakAssistantReply(fileRes.message || turnData.speak_text || 'Done.');
                return;
              }

              if (
                Array.isArray(turnData.agent_steps) &&
                turnData.agent_steps.length > 0 &&
                desktopApi?.executeAgentSteps
              ) {
                const stepExec = await desktopApi.executeAgentSteps(turnData.agent_steps);
                if (!stepExec.ok) {
                  const errReply =
                    stepExec.error || 'Could not complete desktop agent steps.';
                  setAssistantReply(errReply);
                  speakAssistantReply(errReply);
                  return;
                }
              } else if (turnData.desktop_action) {
                if (desktopApi?.launchAssistantAction) {
                  const launchRes = await desktopApi.launchAssistantAction({
                    type: turnData.desktop_action.type,
                    app: turnData.desktop_action.app,
                    url: turnData.desktop_action.url,
                    targetLabel: turnData.desktop_action.target_label,
                  });
                  if (!launchRes.ok && launchRes.message) {
                    setAssistantReply(launchRes.message);
                    speakAssistantReply(launchRes.message);
                    return;
                  }
                } else if (turnData.desktop_action.url && typeof window !== 'undefined') {
                  window.open(turnData.desktop_action.url, '_blank', 'noopener,noreferrer');
                }
              }

              if (turnData.context_analysis) {
                setLastContextAnalysis(turnData.context_analysis);
              } else if (!isScreenContextEnabledRef.current) {
                setLastContextAnalysis(null);
              }

              const finalReply = sanitizeAssistantReply(turnData.reply || 'Done.') || 'Done.';
              dialogueHistoryRef.current = [
                ...dialogueHistoryRef.current.slice(-14),
                { role: 'assistant', content: finalReply },
              ];
              setAssistantReply(finalReply);
              speakAssistantReply(
                sanitizeAssistantReply(turnData.speak_text || finalReply) || finalReply
              );
              return;
            }
          } catch (error) {
            if (isAbortError(error)) return;
            // Fall through cleanly to legacy context / pipeline routes if assistant endpoint is mocked or unavailable
          }
        }

        // Phase 4 fallback: When Screen Context is explicitly ON, call POST /api/v1/context
        if (isScreenContextEnabledRef.current) {
          if (sid) {
            const historyPayload = segments.slice(-6).map((seg) => ({
              role: 'user' as const,
              content: seg.text,
            }));
            const ctxRes = await client.submitContext({
              session_id: sid,
              user_question: clean,
              application: activeWindowPayload.app_name,
              window_title: activeWindowPayload.window_title,
              active_application: activeWindowPayload,
              screenshot_base64: screenshotB64,
              screenshot_mime_type: screenshotMime,
              screenshot_consent_granted: true,
              local_only: true,
              conversation_context: historyPayload,
            }, commandSignal);

            if (ctxRes.data) {
              setLastContextAnalysis(ctxRes.data);
              const reply =
                ctxRes.data.explanation ||
                ctxRes.data.screen_understanding ||
                ctxRes.data.relevant_context ||
                'Desktop context analyzed.';
              setAssistantReply(reply);
              speakAssistantReply(reply);
            }
          } else {
            const demoReply = `[Demo Mode] Analyzed "${clean}" with Screen Context ON (offline).`;
            setAssistantReply(demoReply);
            speakAssistantReply(demoReply);
          }
          return;
        }

        if (sid) {
          setLastContextAnalysis(null);
          const pipeRes = await client.processPipeline({
            session_id: sid,
            transcript_override: clean,
          }, commandSignal);
          const reasoning = pipeRes.data?.reasoning as { direct_response?: string } | undefined;
          const workflow = pipeRes.data?.workflow as { status?: string; approval_required?: boolean } | undefined;
          const reply =
            reasoning?.direct_response ||
            (workflow?.approval_required
              ? 'Safety gate triggered: awaiting explicit human approval.'
              : `Pipeline processed (${workflow?.status || 'completed'}).`);
          setAssistantReply(reply);
          speakAssistantReply(reply);
        } else {
          const demoReply = `[Demo Mode] Processed "${clean}" locally without backend session.`;
          setAssistantReply(demoReply);
          speakAssistantReply(demoReply);
        }
      } catch (error) {
        if (isAbortError(error)) return;
        const fallbackReply = isMockMode
          ? `[Simulated Demo Mode] Handled "${clean}" locally (backend offline).`
          : `Unable to reach backend pipeline for "${clean}".`;
        setAssistantReply(fallbackReply);
        if (isMockMode) {
          speakAssistantReply(fallbackReply);
        }
      } finally {
        if (activeCommandAbortRef.current === commandController) {
          activeCommandAbortRef.current = null;
          setIsSubmittingCommand(false);
        }
      }
    },
    [
      isMockMode,
      liveExternalWindow,
      segments,
      speakAssistantReply,
      stopSpeaking,
    ]
  );

  const handleCancelCommand = useCallback(() => {
    activeCommandAbortRef.current?.abort();
    activeCommandAbortRef.current = null;
    setIsSubmittingCommand(false);
    setErrorMessage('');
    setAssistantReply('Cancelled.');
    stopSpeaking();
  }, [stopSpeaking]);

  useEffect(() => {
    handleSubmitCommandRef.current = handleSubmitCommand;
  }, [handleSubmitCommand]);

  const handleClearConversation = useCallback(() => {
    stopSpeaking();
    setAssistantReply(null);
    setLastContextAnalysis(null);
    setLastCommandText('');
    setErrorMessage('');
    setSegments([]);
  }, [setErrorMessage, stopSpeaking]);

  const handleRetryLastCommand = useCallback(() => {
    if (lastCommandText.trim()) {
      void handleSubmitCommand(lastCommandText);
    }
  }, [handleSubmitCommand, lastCommandText]);

  const handleSyncDesktopContext = useCallback(async () => {
    const clean = lastCommandText.trim() || 'What is on my screen right now?';
    await handleSubmitCommand(clean);
  }, [handleSubmitCommand, lastCommandText]);

  // Phase 5: Controlled Desktop Action Approval / Reject / Cancel / Emergency Stop Handlers
  const handleApproveDesktopSequence = useCallback(
    async (consequentialConfirmed: boolean) => {
      if (!pendingDesktopSequence || desktopActionState !== 'awaiting_approval') {
        return;
      }
      const now = Date.now();
      if (now > pendingDesktopSequence.expiresAt) {
        setDesktopActionState('expired');
        setDesktopActionMessage('Approval expired before execution. Request a fresh sequence.');
        return;
      }
      if (pendingDesktopSequence.requiresActionSpecificConfirm && !consequentialConfirmed) {
        setDesktopActionMessage('Consequential action confirmation checkbox is required.');
        return;
      }

      desktopCancelRef.current = false;
      desktopEmergencyStopRef.current = false;
      setDesktopActionState('executing');
      setDesktopActionMessage(`Executing approved sequence (${pendingDesktopSequence.steps.length} steps)...`);

      const proof: DesktopApprovalProof = {
        sequenceId: pendingDesktopSequence.sequenceId,
        approved: true,
        approvedDigest: pendingDesktopSequence.sequenceDigest,
        approvedAt: now,
        expiresAt: pendingDesktopSequence.expiresAt,
        consequentialConfirmed,
      };

      const desktopApi = typeof window !== 'undefined' ? window.desktopAPI : undefined;
      if (desktopApi?.executeActionSequence) {
        try {
          const outcome = await desktopApi.executeActionSequence(pendingDesktopSequence, proof);
          setDesktopActionState(outcome.state);
          setDesktopStepStatuses(outcome.stepStatuses);
          if (outcome.verifiedTargetApp) {
            setDesktopVerifiedApp(outcome.verifiedTargetApp);
          }
          const summaryMsg =
            outcome.state === 'completed'
              ? `Executed ${outcome.executedSteps}/${outcome.totalSteps} approved desktop step(s).`
              : outcome.error || `Execution ended with state: ${outcome.state}.`;
          setDesktopActionMessage(summaryMsg);
          setAssistantReply(summaryMsg);
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : 'Desktop action execution failed.';
          setDesktopActionState('failed');
          setDesktopActionMessage(msg);
          setErrorMessage(msg);
        }
        return;
      }

      // Non-Electron browser preview fallback: clearly labeled preview (never alters OS)
      for (const step of pendingDesktopSequence.steps) {
        if (desktopEmergencyStopRef.current) {
          setDesktopActionState('emergency_stopped');
          setDesktopActionMessage('Preview halted immediately by Emergency Stop.');
          return;
        }
        if (desktopCancelRef.current) {
          setDesktopActionState('cancelled');
          setDesktopActionMessage('Remaining preview steps cancelled.');
          return;
        }
        setDesktopStepStatuses((prev) => ({ ...prev, [step.stepId]: 'completed' }));
      }
      setDesktopActionState('completed');
      const previewMsg =
        'Preview completed (browser mode — launch Electron desktop app for real Windows OS automation).';
      setDesktopActionMessage(previewMsg);
      setAssistantReply(previewMsg);
    },
    [desktopActionState, pendingDesktopSequence, setErrorMessage]
  );

  const handleRejectDesktopSequence = useCallback(() => {
    if (!pendingDesktopSequence) return;
    const cancelledMap: Record<string, ActionStepExecutionStatus> = {};
    pendingDesktopSequence.steps.forEach((s) => {
      cancelledMap[s.stepId] = 'cancelled';
    });
    setDesktopStepStatuses(cancelledMap);
    setDesktopActionState('rejected');
    setDesktopActionMessage('Sequence rejected by user. No desktop actions were executed.');
    setAssistantReply('Desktop action sequence rejected. Zero actions executed.');
  }, [pendingDesktopSequence]);

  const handleCancelDesktopSequence = useCallback(() => {
    desktopCancelRef.current = true;
    const desktopApi = typeof window !== 'undefined' ? window.desktopAPI : undefined;
    if (desktopActionState === 'executing' && desktopApi?.cancelActionSequence && pendingDesktopSequence) {
      void desktopApi.cancelActionSequence(pendingDesktopSequence.sequenceId).catch(() => {});
    }
    if (pendingDesktopSequence) {
      setDesktopStepStatuses((prev) => {
        const next: Record<string, ActionStepExecutionStatus> = { ...prev };
        pendingDesktopSequence.steps.forEach((s) => {
          if (next[s.stepId] === 'pending') {
            next[s.stepId] = 'cancelled';
          }
        });
        return next;
      });
    }
    setDesktopActionState('cancelled');
    setDesktopActionMessage('Remaining actions cancelled by user.');
  }, [desktopActionState, pendingDesktopSequence]);

  const handleEmergencyStopDesktopActions = useCallback(() => {
    desktopEmergencyStopRef.current = true;
    desktopCancelRef.current = true;
    const desktopApi = typeof window !== 'undefined' ? window.desktopAPI : undefined;
    if (desktopApi?.emergencyStopActions) {
      void desktopApi.emergencyStopActions().catch(() => {});
    }
    if (pendingDesktopSequence) {
      setDesktopStepStatuses((prev) => {
        const next: Record<string, ActionStepExecutionStatus> = { ...prev };
        pendingDesktopSequence.steps.forEach((s) => {
          if (next[s.stepId] === 'pending' || next[s.stepId] === 'running') {
            next[s.stepId] = 'cancelled';
          }
        });
        return next;
      });
    }
    setDesktopActionState('emergency_stopped');
    setDesktopActionMessage('Emergency Stop triggered. All remaining actions halted immediately.');
  }, [pendingDesktopSequence]);

  const handleDismissDesktopSequence = useCallback(() => {
    setPendingDesktopSequence(null);
    setPendingTargetCandidates(null);
    setPendingCommandPlan(null);
    setRequestedTargetAppName(null);
    setDesktopActionState('idle');
    setDesktopStepStatuses({});
    setDesktopActionMessage(null);
    setDesktopVerifiedApp(null);
  }, []);

  const handleSelectTargetWindow = useCallback(
    (selectedWindow: ExternalWindowInfo) => {
      if (!pendingCommandPlan) return;
      const boundSeq = finalizeSequenceWithTarget(pendingCommandPlan, selectedWindow);
      const initStatuses: Record<string, ActionStepExecutionStatus> = {};
      boundSeq.steps.forEach((step) => {
        initStatuses[step.stepId] = 'pending';
      });
      desktopCancelRef.current = false;
      desktopEmergencyStopRef.current = false;
      setPendingTargetCandidates(null);
      setPendingCommandPlan(null);
      setPendingDesktopSequence(boundSeq);
      setDesktopStepStatuses(initStatuses);
      setDesktopActionState('awaiting_approval');
      setDesktopVerifiedApp(boundSeq.targetWindow.appName);
      const msg = `Selected "${boundSeq.targetWindow.windowTitle}" (${boundSeq.targetWindow.appName}). Review and approve to execute.`;
      setDesktopActionMessage(msg);
      setAssistantReply(msg);
    },
    [pendingCommandPlan]
  );

  const handleCancelTargetSelection = useCallback(() => {
    setPendingTargetCandidates(null);
    setPendingCommandPlan(null);
    setRequestedTargetAppName(null);
    setDesktopActionMessage('Target window selection cancelled.');
  }, []);

  // Week 4: Live Workflow Trace Actions (Resume, Retry Step, Audit Trail)
  const handleResumePlan = useCallback(
    async (planId: string) => {
      try {
        const client = new TypedVoicebotClient();
        const res = await client.resumeWorkflow(planId);
        if (res.success && res.data) {
          setActivePlan(res.data);
        }
      } catch (err: unknown) {
        setErrorMessage(err instanceof Error ? err.message : 'Unable to resume workflow.');
      }
    },
    [setErrorMessage]
  );

  const handleRetryStep = useCallback(
    async (planId: string, stepId: string) => {
      try {
        const client = new TypedVoicebotClient();
        const res = await client.retryWorkflowStep(planId, stepId);
        if (res.success && res.data) {
          setActivePlan(res.data);
        }
      } catch (err: unknown) {
        setErrorMessage(err instanceof Error ? err.message : 'Unable to retry workflow step.');
      }
    },
    [setErrorMessage]
  );

  const handleLoadAudit = useCallback(async (planId: string) => {
    setIsAuditLoading(true);
    try {
      const client = new TypedVoicebotClient();
      const res = await client.getWorkflowAudit(planId);
      if (res.success && res.data) {
        setAuditSummary(res.data);
      }
    } catch {
      setAuditSummary(null);
    } finally {
      setIsAuditLoading(false);
    }
  }, []);

  const closeBackendSessionAndStream = useCallback(() => {
    if (streamCleanupRef.current) {
      streamCleanupRef.current();
      streamCleanupRef.current = null;
    }
    suppressedSseTurnTextRef.current = null;
    setStreamStatus('Disconnected');
  }, []);

  // Cleanup stream and timers on component unmount
  useEffect(() => {
    return () => {
      if (followUpTimerRef.current) {
        clearTimeout(followUpTimerRef.current);
        followUpTimerRef.current = null;
      }
      if (streamCleanupRef.current) {
        streamCleanupRef.current();
        streamCleanupRef.current = null;
      }
    };
  }, []);

  const finalizeBackendAfterStop = useCallback(() => {
    const sid = backendSessionIdRef.current;
    backendSessionIdRef.current = null;
    setBackendSessionId(null);
    closeBackendSessionAndStream();
    if (sid) {
      const client = new TypedVoicebotClient();
      void client.stopSession(sid).catch(() => {});
    }
  }, [closeBackendSessionAndStream]);

  const handleStopRecording = useCallback(() => {
    wasVoiceConversationRef.current = false;
    if (followUpTimerRef.current) {
      clearTimeout(followUpTimerRef.current);
      followUpTimerRef.current = null;
    }
    const pendingStop = stopRecording();
    if (pendingStop) {
      void pendingStop.finally(() => {
        finalizeBackendAfterStop();
      });
    } else {
      finalizeBackendAfterStop();
    }
  }, [finalizeBackendAfterStop, stopRecording]);

  // Handle start/stop toggle
  const handleToggleRecording = useCallback(() => {
    if (isRecording) {
      handleStopRecording();
    } else {
      wasVoiceConversationRef.current = true;
      setSelectedSessionId(null);
      void initBackendSessionAndStream();
      startRecording();
    }
  }, [isRecording, handleStopRecording, initBackendSessionAndStream, startRecording]);

  useEffect(() => {
    initBackendSessionRef.current = initBackendSessionAndStream;
  }, [initBackendSessionAndStream]);

  const handlePauseRecording = useCallback(() => {
    pauseRecording();
    if (backendSessionIdRef.current) {
      const client = new TypedVoicebotClient();
      void client.pauseSession(backendSessionIdRef.current).catch(() => {});
    }
  }, [pauseRecording]);

  const handleResumeRecording = useCallback(() => {
    resumeRecording();
    if (backendSessionIdRef.current) {
      const client = new TypedVoicebotClient();
      void client.resumeSession(backendSessionIdRef.current).catch(() => {});
    }
  }, [resumeRecording]);

  // Mini-HUD orbital microphone toggle (interrupts speech & cycles Start -> Pause -> Resume cleanly)
  const handleMiniHudMicToggle = useCallback(() => {
    if (recordingState === 'idle') {
      stopSpeaking();
      wasVoiceConversationRef.current = true;
      setSelectedSessionId(null);
      void initBackendSessionAndStream();
      startRecording();
    } else if (recordingState === 'recording') {
      handlePauseRecording();
    } else {
      handleResumeRecording();
    }
  }, [recordingState, stopSpeaking, initBackendSessionAndStream, startRecording, handlePauseRecording, handleResumeRecording]);

  // Accessible Keyboard Shortcuts (Alt+P, Alt+R, Alt+C)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Ignore shortcuts if the user is typing in an input or textarea
      const active = document.activeElement;
      if (
        active &&
        (active.tagName === 'INPUT' ||
          active.tagName === 'TEXTAREA' ||
          (active as HTMLElement).isContentEditable)
      ) {
        return;
      }

      if (!e.altKey) {
        return;
      }

      if (e.code === 'KeyP' || e.key === 'p' || e.key === 'P') {
        e.preventDefault();
        if (recordingState === 'recording') {
          handlePauseRecording();
        } else if (recordingState === 'paused') {
          handleResumeRecording();
        }
      } else if (e.code === 'KeyR' || e.key === 'r' || e.key === 'R') {
        e.preventDefault();
        if (recordingState === 'idle') {
          setSelectedSessionId(null);
          void initBackendSessionAndStream();
          startRecording();
        } else {
          handleStopRecording();
        }
      } else if (e.code === 'KeyC' || e.key === 'c' || e.key === 'C') {
        e.preventDefault();
        setIsScreenContextEnabled((prev) => !prev);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [
    recordingState,
    handlePauseRecording,
    handleResumeRecording,
    startRecording,
    handleStopRecording,
    initBackendSessionAndStream,
  ]);

  // Download transcript as file
  const handleDownloadTranscript = useCallback((session?: RecordingSession) => {
    let textToDownload = '';
    if (session) {
      textToDownload = session.transcript;
    } else if (selectedSession) {
      textToDownload = selectedSession.transcript;
    } else if (liveTranscript.trim()) {
      textToDownload = liveTranscript;
    } else if (segments.length > 0) {
      textToDownload = segments.map((s) => s.text).join('\n');
    }

    const clean = textToDownload.trim();
    if (!clean) {
      setErrorMessage('There is no transcript available to download.');
      return;
    }

    const blob = new Blob([clean], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `academia-transcript-${Date.now()}.txt`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }, [selectedSession, liveTranscript, segments, setErrorMessage]);

  // Delete session
  const handleDeleteSession = useCallback(
    (sessionId: string) => {
      const updated = recordingHistory.filter((s) => s.id !== sessionId);
      persistHistory(updated);
      if (selectedSessionId === sessionId) {
        setSelectedSessionId(null);
      }
    },
    [persistHistory, recordingHistory, selectedSessionId]
  );

  const handleClearAllHistory = useCallback(() => {
    persistHistory([]);
    setSelectedSessionId(null);
  }, [persistHistory]);

  // Dynamic segments to render in timeline (with in-place interim updates and revisions)
  const activeTimelineSegments = useMemo(() => {
    if (selectedSession) {
      return [
        {
          id: selectedSession.id,
          text: selectedSession.transcript,
          confidence: 1.0,
          start_time: 0,
          end_time: Math.max(2, Math.ceil(selectedSession.transcript.length / 15)),
          is_final: true,
          revision: 1,
        },
      ];
    }

    if (isRecording && (currentSegment?.text || liveTranscript)) {
      const interimText = currentSegment?.text || liveTranscript;
      const interimSegment: TranscriptSegment = {
        id: currentSegment?.id || 'interim-live',
        text: interimText,
        confidence: currentSegment?.confidence ?? 0.88,
        start_time: currentSegment?.start_time ?? (segments.length * 2),
        end_time: currentSegment?.end_time ?? (segments.length * 2 + 3),
        is_final: currentSegment ? currentSegment.is_final : false,
        revision: currentSegment?.revision ?? liveRevision,
      };
      return [...segments, interimSegment];
    }

    return segments;
  }, [selectedSession, isRecording, currentSegment, liveTranscript, segments, liveRevision]);

  // Derive Speech API status from live voice recorder runtime state
  const computedEngineStatus = useMemo<EngineStatusData>(() => {
    let speechApiStatus: 'online' | 'offline' | 'unknown' = 'unknown';
    let speechApiLabel = 'Not reported';

    if (recordingState === 'recording') {
      speechApiStatus = 'online';
      speechApiLabel = 'Active';
    } else if (recordingState === 'paused') {
      speechApiStatus = 'online';
      speechApiLabel = 'Paused';
    } else if (
      errorMessage &&
      (errorMessage.toLowerCase().includes('microphone') ||
       errorMessage.toLowerCase().includes('speech recognition'))
    ) {
      speechApiStatus = 'offline';
      speechApiLabel = 'Offline';
    }

    return {
      ...engineStatus,
      speechApiStatus,
      speechApiLabel,
    };
  }, [engineStatus, recordingState, errorMessage]);

  const isServiceOnline = computedEngineStatus.backendStatus !== 'offline';
  const latestVisibleSegment =
    activeTimelineSegments.length > 0
      ? activeTimelineSegments[activeTimelineSegments.length - 1]
      : null;

  const handleWorkspaceTabChange = useCallback(
    (tab: 'studio' | 'transcripts' | 'history') => {
      setActiveTab(tab);
      if (tab !== 'history') {
        setSelectedSessionId(null);
      }
    },
    []
  );

  const transcriptPanel = (
    <section
      className={`transcript-panel-card ${
        activeTab === 'transcripts' ? 'transcript-panel-full' : ''
      }`}
      aria-label="Transcript Viewer"
    >
      <div className="card-header">
        <div>
          <span className="section-eyebrow">
            {activeTab === 'history' ? 'SAVED RECORDING' : 'LIVE CONVERSION'}
          </span>
          <h2 className="card-title">
            {selectedSession
              ? 'Saved Session Transcript'
              : activeTab === 'transcripts'
                ? 'Live Transcript'
                : 'Transcript Timeline'}
          </h2>
        </div>

        <div className="card-header-actions transcript-header-actions">
          {activeTab === 'transcripts' && (
            <div className="transcript-capture-controls" role="group" aria-label="Recording controls">
              <span className={`transcript-recording-state is-${recordingState}`} role="status">
                {recordingState}
              </span>
              {recordingState === 'idle' && (
                <button
                  type="button"
                  className="transcript-control-btn is-primary"
                  onClick={handleToggleRecording}
                >
                  Start recording
                </button>
              )}
              {recordingState === 'recording' && (
                <>
                  <button
                    type="button"
                    className="transcript-control-btn"
                    onClick={handlePauseRecording}
                  >
                    Pause
                  </button>
                  <button
                    type="button"
                    className="transcript-control-btn is-danger"
                    onClick={handleStopRecording}
                  >
                    Stop
                  </button>
                </>
              )}
              {recordingState === 'paused' && (
                <>
                  <button
                    type="button"
                    className="transcript-control-btn is-primary"
                    onClick={handleResumeRecording}
                  >
                    Resume
                  </button>
                  <button
                    type="button"
                    className="transcript-control-btn is-danger"
                    onClick={handleStopRecording}
                  >
                    Stop
                  </button>
                </>
              )}
            </div>
          )}
          <button
            type="button"
            className="download-action-btn"
            onClick={() => handleDownloadTranscript()}
            disabled={!selectedSession && !liveTranscript.trim() && segments.length === 0}
            aria-label="Export TXT - download current transcript as text file"
            title="Download transcript"
          >
            ↓ Export TXT
          </button>
        </div>
      </div>

      <div className="transcript-body">
        <TranscriptTimeline
          segments={activeTimelineSegments}
          viewportHeight={
            activeTab === 'transcripts' && typeof window !== 'undefined'
              ? Math.max(320, window.innerHeight - 390)
              : 340
          }
        />
      </div>

      <div className="panel-footer-info">
        <span className="panel-meta-text">
          {backendSessionId
            ? `Backend Session: ${backendSessionId.slice(0, 8)}...`
            : selectedSession
              ? `Recorded: ${selectedSession.date}`
              : 'Real-time speech stream'}
        </span>
        <span className="panel-meta-text">
          Language: <strong className="lang-code">en-US</strong>
        </span>
      </div>
    </section>
  );

  if (hudMode === 'mini') {
    return (
      <div className="mini-hud-stage-shell">
        <main id="main-content" className="mini-hud-stage-backdrop" tabIndex={-1}>
          <h1 className="sr-only">AcademiaAI Emerald Vortex Mini-HUD</h1>
        </main>
        <MiniHudOverlay
          isOpen={true}
          recordingState={recordingState}
          micAmplitude={micAmplitude}
          liveText={liveTranscript || latestVisibleSegment?.text || ''}
          latestConfidence={latestVisibleSegment?.confidence}
          assistantReply={assistantReply}
          activePlan={activePlan}
          pendingApproval={activeApprovalRequest}
          isScreenContextEnabled={isScreenContextEnabled}
          screenCaptureStatus={screenShareStatus}
          screenCaptureError={screenShareError}
          activeAppName={
            isScreenContextEnabled && liveExternalWindow?.available
              ? liveExternalWindow.appName
              : null
          }
          contextIssue={isScreenContextEnabled ? lastContextAnalysis?.detected_issue ?? null : null}
          suggestedSolution={
            isScreenContextEnabled ? lastContextAnalysis?.suggested_solution ?? null : null
          }
          hasRetryableCommand={Boolean(lastCommandText.trim())}
          voiceReplyEnabled={voiceReplyEnabled}
          isSpeaking={isSpeaking}
          isMockMode={isMockMode}
          errorMessage={errorMessage}
          isSubmittingCommand={isSubmittingCommand}
          onCancelCommand={handleCancelCommand}
          onToggleMic={handleMiniHudMicToggle}
          onToggleVoiceReply={() => setVoiceReplyEnabled((prev) => !prev)}
          onStopSpeaking={stopSpeaking}
          onToggleScreenContext={() => setIsScreenContextEnabled((prev) => !prev)}
          onSubmitCommand={(text) => {
            void handleSubmitCommand(text);
          }}
          onRetryLastCommand={handleRetryLastCommand}
          onClearConversation={handleClearConversation}
          wakeWordEnabled={wakeWordEnabled}
          onToggleWakeWord={() => setWakeWordEnabled((prev) => !prev)}
          wakeActivationSeq={wakeActivationSeq}
          onApprove={(requestId) => handleApproveAction(requestId)}
          onReject={(requestId) => handleRejectAction(requestId)}
          onOpenApprovalDetails={() => {
            switchHudMode('studio');
            setIsApprovalDialogOpen(true);
          }}
          desktopActionSequence={pendingDesktopSequence}
          desktopTargetCandidates={pendingTargetCandidates}
          desktopActionState={desktopActionState}
          desktopStepStatuses={desktopStepStatuses}
          onSelectDesktopTargetWindow={handleSelectTargetWindow}
          onCancelDesktopTargetSelection={handleCancelTargetSelection}
          onApproveDesktopSequence={(confirmed) => {
            void handleApproveDesktopSequence(confirmed);
          }}
          onRejectDesktopSequence={handleRejectDesktopSequence}
          onCancelDesktopSequence={handleCancelDesktopSequence}
          onEmergencyStopDesktopActions={handleEmergencyStopDesktopActions}
          pendingFileDelete={pendingFileDelete}
          onConfirmFileDelete={(approve) => {
            const currentPending = pendingFileDelete;
            setPendingFileDelete(null);
            if (!currentPending || !window.desktopAPI?.confirmFileDelete) return;
            void window.desktopAPI
              .confirmFileDelete({
                deleteToken: currentPending.deleteToken,
                approve,
              })
              .then((res) => {
                setAssistantReply(res.message);
                speakAssistantReply(res.message);
              })
              .catch(() => {
                setAssistantReply('Failed to complete delete confirmation.');
              });
          }}
          onExpandToStudio={() => switchHudMode('studio')}
          onCloseHud={() => {
            if (isDesktopApp && window.desktopAPI) {
              void window.desktopAPI.closeWindow();
            } else {
              switchHudMode('studio');
            }
          }}
        />

        <ApprovalDialog
          isOpen={isApprovalDialogOpen}
          request={activeApprovalRequest}
          associatedPlan={activePlan}
          isDemo={isDemoPlan}
          liveApprovalEnabled={Boolean(backendSessionId && !isDemoPlan)}
          decisionError={approvalDecisionError}
          onApprove={handleApproveAction}
          onReject={handleRejectAction}
          onClose={() => setIsApprovalDialogOpen(false)}
        />
      </div>
    );
  }

  return (
    <AppShell
      activeTab={activeTab}
      onTabChange={handleWorkspaceTabChange}
      serviceOnline={isServiceOnline}
      engineStatus={computedEngineStatus}
      streamStatus={streamStatus}
      isMockMode={isMockMode}
      micPermission={micPermission}
      isScreenContextEnabled={isScreenContextEnabled}
      onToggleScreenContext={setIsScreenContextEnabled}
      voiceReplyEnabled={voiceReplyEnabled}
      onToggleVoiceReply={() => {
        if (isSpeaking) stopSpeaking();
        setVoiceReplyEnabled((prev) => !prev);
      }}
      startupEnabled={isDesktopApp ? startupEnabled : undefined}
      onToggleStartup={
        isDesktopApp
          ? (enabled) => {
              void handleToggleStartup(enabled);
            }
          : undefined
      }
      onOpenMiniHud={() => switchHudMode('mini')}
    >
      {/* Visible Mock Mode Banner */}
      {isMockMode && (
        <div
          className="mock-mode-banner"
          role="status"
          aria-label="Mock Mode Active"
        >
          <span className="mock-badge" aria-hidden="true">MOCK MODE</span>
          <span className="mock-text">
            <strong>Running in Mock Mode:</strong> Backend services are operating in simulated test mode.
          </span>
        </div>
      )}

      {/* Workspace Page Banner */}
      <section className="hero-banner" aria-label="Workspace Overview">
        <div className="hero-content">
          <span className="hero-eyebrow">
            {activeTab === 'studio'
              ? 'ENTERPRISE VOICE INTELLIGENCE'
              : activeTab === 'transcripts'
                ? 'LIVE SPEECH CAPTURE'
                : 'SAVED RECORDINGS'}
          </span>
          <h1 className="hero-heading">
            {activeTab === 'studio' ? (
              <>AI Voice <span className="hero-highlight">Co-Pilot</span></>
            ) : activeTab === 'transcripts' ? (
              <>Live <span className="hero-highlight">Transcripts</span></>
            ) : (
              <>Session <span className="hero-highlight">History</span></>
            )}
          </h1>
          <p className="hero-description">
            {activeTab === 'studio'
              ? 'Context-aware voice assistance, real-time speech transcription, and multimodal workspace reasoning.'
              : activeTab === 'transcripts'
                ? 'Start, pause, or stop voice capture and follow recognized speech as it arrives.'
                : 'Review, export, and manage transcripts saved from completed voice sessions.'}
          </p>
        </div>
      </section>

      {activeTab === 'studio' && (
        <>
          {/* Main Studio Two-Column Grid */}
          <div className="saas-grid-container">
        {/* Left Column: Voice Capture Controls */}
        <div className="grid-column-left">
          <VoiceControls
            isRecording={isRecording}
            recordingState={recordingState}
            isPaused={isPaused}
            isOffline={!isServiceOnline}
            onToggleRecording={handleToggleRecording}
            onPause={handlePauseRecording}
            onResume={handleResumeRecording}
            onStop={handleStopRecording}
            errorMessage={errorMessage}
            onDismissError={() => setErrorMessage('')}
            micPermission={micPermission}
            streamStatus={streamStatus}
            micAmplitude={micAmplitude}
            workflowStatus={activePlan?.status || null}
            hasPendingApproval={Boolean(
              activeApprovalRequest && activeApprovalRequest.status === 'PENDING'
            )}
            isScreenContextEnabled={isScreenContextEnabled}
            onSubmitCommand={(text) => {
              void handleSubmitCommand(text);
            }}
            isSubmittingCommand={isSubmittingCommand}
            assistantReply={assistantReply}
            voiceReplyEnabled={voiceReplyEnabled}
            isSpeaking={isSpeaking}
            onToggleVoiceReply={() => setVoiceReplyEnabled((prev) => !prev)}
            onStopSpeaking={stopSpeaking}
          />
        </div>

        {/* Right Column: Live Transcript & Timeline */}
        <div className="grid-column-right">
          {transcriptPanel}
        </div>
      </div>

      {/* Phase 5: Controlled Desktop Action Approval & Progress Panel */}
      {(pendingDesktopSequence || (pendingTargetCandidates && pendingTargetCandidates.length > 1)) && (
        <div className="desktop-action-section-wrapper">
          <ActionApprovalPanel
            sequence={pendingDesktopSequence}
            targetCandidates={pendingTargetCandidates}
            requestedAppName={requestedTargetAppName}
            executionState={desktopActionState}
            stepStatuses={desktopStepStatuses}
            statusMessage={desktopActionMessage}
            verifiedTargetApp={desktopVerifiedApp}
            isDesktopRuntime={isDesktopApp}
            onSelectTargetWindow={handleSelectTargetWindow}
            onCancelSelection={handleCancelTargetSelection}
            onApprove={(confirmed) => {
              void handleApproveDesktopSequence(confirmed);
            }}
            onReject={handleRejectDesktopSequence}
            onCancel={handleCancelDesktopSequence}
            onEmergencyStop={handleEmergencyStopDesktopActions}
            onDismiss={handleDismissDesktopSequence}
          />
        </div>
      )}

      {/* Week 3 D18 & D19: Agentic Workflow & Human Approval Section */}
      <div className="workflow-section-wrapper">
        {/* Pending Approval Banner when modal is dismissed without decision */}
        {activeApprovalRequest && activeApprovalRequest.status === 'PENDING' && !isApprovalDialogOpen && (
          <div className="pending-approval-card-banner" role="region" aria-label="Pending authorization request">
            <div className="pending-approval-info">
              <span aria-hidden="true">⚠️</span>
              <span>
                Authorization pending for Level {activeApprovalRequest.safety_level} action:{' '}
                <strong>{activeApprovalRequest.action || activeApprovalRequest.tool_name || 'Workflow Step'}</strong>
              </span>
            </div>
            <button
              type="button"
              className="pending-approval-review-btn"
              onClick={() => setIsApprovalDialogOpen(true)}
              aria-label="Review pending approval request"
            >
              Review Authorization
            </button>
          </div>
        )}

        <WorkflowProgressCard
          plan={activePlan}
          isMockMode={isMockMode}
          isDemoPlan={isDemoPlan}
          liveBackendEnabled={Boolean(backendSessionId && !isDemoPlan)}
          auditSummary={auditSummary}
          isAuditLoading={isAuditLoading}
          onTriggerDemoPlan={handleTriggerDemoPlan}
          onClearPlan={() => {
            setActivePlan(null);
            setIsDemoPlan(false);
            setAuditSummary(null);
          }}
          onResumePlan={(planId) => {
            void handleResumePlan(planId);
          }}
          onRetryStep={(planId, stepId) => {
            void handleRetryStep(planId, stepId);
          }}
          onLoadAudit={(planId) => {
            void handleLoadAudit(planId);
          }}
        />
      </div>

      {/* Multimodal Context & Source Panel Section */}
      <div className="context-section-wrapper">
        <ContextSourcePanel
          isScreenContextEnabled={isScreenContextEnabled}
          onToggleScreenContext={setIsScreenContextEnabled}
          isDesktopRuntime={isDesktopApp}
          screenCaptureStatus={screenShareStatus}
          screenCaptureError={screenShareError}
          lastFrameAt={lastFrameAt}
          latestPreview={latestPreview}
          captureFps={captureFps}
          isModelInferenceBusy={isVisualInferenceBusy}
          inferenceLatencyMs={visualInferenceLatencyMs}
          modelInferenceError={visualInferenceError}
          availableSources={availableSources}
          selectedSourceIndex={selectedSourceIndex}
          onPauseObservation={pauseObservation}
          onResumeObservation={resumeObservation}
          onRestartObservation={restartObservation}
          onSelectSource={selectSource}
          liveExternalWindow={isScreenContextEnabled ? liveExternalWindow : null}
          lastContextAnalysis={isScreenContextEnabled ? lastContextAnalysis : null}
          onSyncDesktopContext={isDesktopApp ? handleSyncDesktopContext : undefined}
        />
      </div>
        </>
      )}

      {activeTab === 'transcripts' && (
        <>
          {errorMessage && (
            <div className="transcript-workspace-error" role="alert">
              <span>{errorMessage}</span>
              <button type="button" onClick={() => setErrorMessage('')} aria-label="Dismiss transcription error">
                Dismiss
              </button>
            </div>
          )}
          {transcriptPanel}
        </>
      )}

      {activeTab === 'history' && (
        <div className="history-workspace-grid">
          <div className="history-section-wrapper">
        <SessionHistory
          history={recordingHistory}
          selectedSessionId={selectedSessionId}
          onSelectSession={setSelectedSessionId}
          onDeleteSession={handleDeleteSession}
          onClearAllHistory={handleClearAllHistory}
          onDownloadTranscript={handleDownloadTranscript}
        />
          </div>
          {selectedSession ? (
            transcriptPanel
          ) : (
            <section className="history-preview-empty" aria-label="Transcript preview">
              <span className="section-eyebrow">TRANSCRIPT PREVIEW</span>
              <h2 className="card-title">Select a saved session</h2>
              <p>Choose a recording from the history list to review its transcript here.</p>
            </section>
          )}
        </div>
      )}

      {/* Week 3 D19: Human-in-the-Loop Approval Modal Dialog */}
      <ApprovalDialog
        isOpen={isApprovalDialogOpen}
        request={activeApprovalRequest}
        associatedPlan={activePlan}
        isDemo={isDemoPlan}
        liveApprovalEnabled={Boolean(backendSessionId && !isDemoPlan)}
        decisionError={approvalDecisionError}
        onApprove={handleApproveAction}
        onReject={handleRejectAction}
        onClose={() => setIsApprovalDialogOpen(false)}
      />
    </AppShell>
  );
};

export const App: React.FC = () => {
  return (
    <ErrorBoundary>
      <AppContent />
    </ErrorBoundary>
  );
};

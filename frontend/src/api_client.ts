import { ActionPlan, ApprovalRequest, WorkflowAuditSummary } from './types/workflow';

export interface APIErrorDetail {
  code: string;
  message?: string;
  message_safe_for_user?: string;
  retryable?: boolean;
  correlation_id?: string;
  request_id?: string;
  details?: Record<string, unknown>;
  details_redacted?: Record<string, unknown> | null;
}

export interface StandardResponse<T> {
  success: boolean;
  data?: T;
  error?: APIErrorDetail;
  timestamp: number;
}

export interface SessionData {
  session_id: string;
  status: string;
  created_at: number;
}

export interface ChatResponseData {
  request_id: string;
  status: string;
  response: string;
  requires_approval: boolean;
}

export interface HealthData {
  status: string;
  service: string;
  mock_mode: boolean;
}

export interface TranscriptSegment {
  id: string;
  text: string;
  confidence: number;
  start_time: number;
  end_time: number;
  is_final: boolean;
  revision?: number;
  speaker_id?: string;
}

export interface WindowContextData {
  app_name: string;
  window_title: string;
  app_type?: string;
  visible_snippet?: string;
  url?: string;
}

export interface ConversationTurnInput {
  role: 'user' | 'assistant' | 'system';
  content: string;
}

export interface ContextSubmissionRequest {
  session_id: string;
  application?: string;
  window_title?: string;
  user_query?: string;
  user_question?: string;
  screen_context?: string;
  active_window?: WindowContextData;
  active_application?: WindowContextData;
  screenshot_base64?: string;
  screenshot_mime_type?: 'image/jpeg' | 'image/png' | 'image/webp';
  screenshot_consent_granted?: boolean;
  conversation_context?: ConversationTurnInput[];
}

export interface ContextSubmissionData {
  context_id: string;
  status: string;
  relevant_context?: string;
  session_id?: string;
  application_identification?: {
    app_name: string;
    window_title: string;
    app_type: string;
    available: boolean;
  };
  screen_understanding?: string;
  detected_issue?: string | null;
  explanation?: string;
  suggested_solution?: string | null;
  proposed_actions?: string[];
  confidence?: number;
  insufficient_evidence?: boolean;
  uncertainty_reason?: string | null;
  provider?: string;
  model_name?: string;
  mock_mode?: boolean;
  prompt_injection_detected?: boolean;
  requires_approval?: boolean;
  actions_executed?: boolean;
}

export interface STTTranscribePayload {
  session_id?: string;
  audio_base64: string;
  mime_type?: string;
  phrase_index?: number;
  language?: string;
}

export interface STTTranscribeData {
  text: string;
  segments: TranscriptSegment[];
  confidence: number;
  provider: string;
  model_name: string;
  is_fallback: boolean;
  mock_mode: boolean;
  received_bytes: number;
}

export interface ApprovalDecisionSubmitPayload {
  decision: 'APPROVED' | 'REJECTED';
  reason?: string;
  decided_by?: string;
  execute_on_approve?: boolean;
}

export interface ApprovalDecisionResponseData {
  approval: {
    request_id: string;
    plan_id: string;
    session_id: string;
    safety_level: string;
    status: string;
    decided_at?: number;
    decided_by?: string;
    reason?: string;
  };
  workflow?: Record<string, unknown> | null;
  executed?: boolean;
  events_published?: number;
}

export interface PipelineProcessPayload {
  session_id: string;
  audio_base64?: string;
  phrase_index?: number;
  transcript_override?: string;
  approval_ttl_seconds?: number;
}

export interface PipelineProcessResponseData {
  session_id: string;
  correlation_id?: string | null;
  mock_mode: boolean;
  audio: Record<string, unknown>;
  transcription: {
    text: string;
    segments: TranscriptSegment[];
  };
  reasoning: Record<string, unknown>;
  workflow: Record<string, unknown>;
}

/**
 * Standard inter-module event envelope as defined in backend schemas and integration contracts.
 */
export interface EventEnvelope<T = Record<string, unknown>> {
  event_id: string;
  event_type: string;
  schema_version: string;
  session_id: string;
  timestamp: string;
  producer: string;
  payload: T;
}

/**
 * Real-time SSE event stream connection status.
 */
export type EventStreamStatus = 'Connecting' | 'Connected' | 'Disconnected' | 'Error';

export interface TTSSynthesizeRequest {
  text: string;
  voice?: string;
  speed?: number;
  signal?: AbortSignal;
}

export interface TTSSynthesizeResult {
  audioBlob: Blob;
  provider: string;
  voice: string;
}

export interface EventStreamSubscriptionOptions {
  onEvent?: (event: EventEnvelope) => void;
  onStatusChange?: (status: EventStreamStatus) => void;
  onError?: (error: Error) => void;
  baseDelayMs?: number;
  backoffFactor?: number;
  maxDelayMs?: number;
  maxRetries?: number;
}

/**
 * Type-safe API Client for AcademiaAI / SDK-9 Voicebot Backend
 * Enforces zero 'any' types as required by enterprise standards.
 */
export class TypedVoicebotClient {
  constructor(private baseUrl: string = 'http://localhost:8000/api/v1') {}

  private async buildHttpErrorMessage(res: Response, baseMessage: string): Promise<string> {
    const prefix = `${baseMessage} with HTTP ${res.status}`;
    if (typeof res.json !== 'function') {
      return prefix;
    }
    try {
      const body = (await res.json()) as {
        error?: { message_safe_for_user?: string; message?: string };
        detail?: string;
      } | null;
      const detail =
        body?.error?.message_safe_for_user ??
        body?.error?.message ??
        (typeof body?.detail === 'string' ? body.detail : undefined);
      return detail ? `${prefix}: ${detail}` : prefix;
    } catch {
      return prefix;
    }
  }

  public getBaseUrl(): string {
    return this.baseUrl;
  }

  public async checkHealth(): Promise<StandardResponse<HealthData>> {
    const res = await fetch(`${this.baseUrl}/health`);
    if (!res.ok) {
      throw new Error(await this.buildHttpErrorMessage(res, 'Health check failed'));
    }
    return (await res.json()) as StandardResponse<HealthData>;
  }

  public async createSession(userId?: string): Promise<StandardResponse<SessionData>> {
    const res = await fetch(`${this.baseUrl}/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(userId ? { user_id: userId } : {}),
    });
    if (!res.ok) {
      throw new Error(await this.buildHttpErrorMessage(res, 'Create session failed'));
    }
    const json = (await res.json()) as Record<string, unknown>;
    // Normalize if backend returned direct SessionResponse or wrapped StandardResponse
    if (json.session_id && !json.data) {
      return {
        success: true,
        data: {
          session_id: String(json.session_id),
          status: String(json.status || 'created'),
          created_at: typeof json.created_at === 'number' ? json.created_at : Date.now(),
        },
        timestamp: Date.now(),
      };
    }
    return json as unknown as StandardResponse<SessionData>;
  }

  private normalizeSessionResponse(json: Record<string, unknown>): StandardResponse<SessionData> {
    if (json.session_id && !json.data) {
      return {
        success: true,
        data: {
          session_id: String(json.session_id),
          status: String(json.status || 'active'),
          created_at: typeof json.created_at === 'number' ? json.created_at : Date.now(),
        },
        timestamp: Date.now(),
      };
    }
    return json as unknown as StandardResponse<SessionData>;
  }

  public async pauseSession(
    sessionId: string,
    idempotencyKey?: string
  ): Promise<StandardResponse<SessionData>> {
    const headers: Record<string, string> = {};
    if (idempotencyKey) {
      headers['Idempotency-Key'] = idempotencyKey;
    }
    const res = await fetch(`${this.baseUrl}/sessions/${encodeURIComponent(sessionId)}/pause`, {
      method: 'POST',
      headers,
    });
    if (!res.ok) {
      throw new Error(await this.buildHttpErrorMessage(res, 'Pause session failed'));
    }
    return this.normalizeSessionResponse((await res.json()) as Record<string, unknown>);
  }

  public async resumeSession(
    sessionId: string,
    idempotencyKey?: string
  ): Promise<StandardResponse<SessionData>> {
    const headers: Record<string, string> = {};
    if (idempotencyKey) {
      headers['Idempotency-Key'] = idempotencyKey;
    }
    const res = await fetch(`${this.baseUrl}/sessions/${encodeURIComponent(sessionId)}/resume`, {
      method: 'POST',
      headers,
    });
    if (!res.ok) {
      throw new Error(await this.buildHttpErrorMessage(res, 'Resume session failed'));
    }
    return this.normalizeSessionResponse((await res.json()) as Record<string, unknown>);
  }

  public async stopSession(
    sessionId: string,
    idempotencyKey?: string
  ): Promise<StandardResponse<SessionData>> {
    const headers: Record<string, string> = {};
    if (idempotencyKey) {
      headers['Idempotency-Key'] = idempotencyKey;
    }
    const res = await fetch(`${this.baseUrl}/sessions/${encodeURIComponent(sessionId)}/stop`, {
      method: 'POST',
      headers,
    });
    if (!res.ok) {
      throw new Error(await this.buildHttpErrorMessage(res, 'Stop session failed'));
    }
    return this.normalizeSessionResponse((await res.json()) as Record<string, unknown>);
  }

  public async sendChatMessage(sessionId: string, message: string): Promise<StandardResponse<ChatResponseData>> {
    const res = await fetch(`${this.baseUrl}/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_id: sessionId, message }),
    });
    if (!res.ok) {
      throw new Error(await this.buildHttpErrorMessage(res, 'Send chat message failed'));
    }
    return (await res.json()) as StandardResponse<ChatResponseData>;
  }

  public async submitContext(
    payload: ContextSubmissionRequest
  ): Promise<StandardResponse<ContextSubmissionData>> {
    const res = await fetch(`${this.baseUrl}/context`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw new Error(await this.buildHttpErrorMessage(res, 'Submit context failed'));
    }
    return (await res.json()) as StandardResponse<ContextSubmissionData>;
  }

  public createMockContextResponse(
    payload: ContextSubmissionRequest
  ): StandardResponse<ContextSubmissionData> {
    return {
      success: true,
      data: {
        context_id: `ctx-mock-${Date.now()}`,
        status: 'mock_demo_accepted',
        relevant_context:
          payload.active_window?.visible_snippet ||
          `Mock context accepted for ${payload.application || 'application'}`,
      },
      timestamp: Date.now(),
    };
  }

  public async revokeContext(
    sessionId: string
  ): Promise<StandardResponse<{ session_id: string; status: string; retained_screenshots: number }>> {
    const res = await fetch(`${this.baseUrl}/context/${encodeURIComponent(sessionId)}/revoke`, {
      method: 'POST',
    });
    if (!res.ok) {
      throw new Error(await this.buildHttpErrorMessage(res, 'Revoke context failed'));
    }
    return (await res.json()) as StandardResponse<{
      session_id: string;
      status: string;
      retained_screenshots: number;
    }>;
  }

  public async transcribeAudio(
    payload: STTTranscribePayload
  ): Promise<StandardResponse<STTTranscribeData>> {
    const res = await fetch(`${this.baseUrl}/stt/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw new Error(await this.buildHttpErrorMessage(res, 'Speech transcription failed'));
    }
    return (await res.json()) as StandardResponse<STTTranscribeData>;
  }

  public async listSessionApprovals(
    sessionId: string
  ): Promise<StandardResponse<ApprovalRequest[]>> {
    const res = await fetch(`${this.baseUrl}/sessions/${encodeURIComponent(sessionId)}/approvals`);
    if (!res.ok) {
      throw new Error(await this.buildHttpErrorMessage(res, 'List session approvals failed'));
    }
    return (await res.json()) as StandardResponse<ApprovalRequest[]>;
  }

  public async submitApprovalDecision(
    requestId: string,
    decision: 'APPROVED' | 'REJECTED',
    reason?: string,
    decidedBy: string = 'operator'
  ): Promise<StandardResponse<ApprovalDecisionResponseData>> {
    const body: ApprovalDecisionSubmitPayload = {
      decision,
      reason,
      decided_by: decidedBy,
      execute_on_approve: decision === 'APPROVED',
    };
    const res = await fetch(`${this.baseUrl}/approvals/${encodeURIComponent(requestId)}/decision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw new Error(await this.buildHttpErrorMessage(res, 'Approval decision failed'));
    }
    return (await res.json()) as StandardResponse<ApprovalDecisionResponseData>;
  }

  public async getWorkflowPlan(planId: string): Promise<StandardResponse<ActionPlan>> {
    const res = await fetch(`${this.baseUrl}/workflows/${encodeURIComponent(planId)}`);
    if (!res.ok) {
      throw new Error(await this.buildHttpErrorMessage(res, 'Get workflow plan failed'));
    }
    return (await res.json()) as StandardResponse<ActionPlan>;
  }

  public async getWorkflowAudit(planId: string): Promise<StandardResponse<WorkflowAuditSummary>> {
    const res = await fetch(`${this.baseUrl}/workflows/${encodeURIComponent(planId)}/audit`);
    if (!res.ok) {
      throw new Error(await this.buildHttpErrorMessage(res, 'Get workflow audit failed'));
    }
    return (await res.json()) as StandardResponse<WorkflowAuditSummary>;
  }

  public async resumeWorkflow(planId: string): Promise<StandardResponse<ActionPlan>> {
    const res = await fetch(`${this.baseUrl}/workflows/${encodeURIComponent(planId)}/resume`, {
      method: 'POST',
    });
    if (!res.ok) {
      throw new Error(await this.buildHttpErrorMessage(res, 'Resume workflow failed'));
    }
    return (await res.json()) as StandardResponse<ActionPlan>;
  }

  public async retryWorkflowStep(
    planId: string,
    stepId: string,
    newParameters?: Record<string, unknown>
  ): Promise<StandardResponse<ActionPlan>> {
    const res = await fetch(
      `${this.baseUrl}/workflows/${encodeURIComponent(planId)}/steps/${encodeURIComponent(stepId)}/retry`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: newParameters ? JSON.stringify({ new_parameters: newParameters }) : undefined,
      }
    );
    if (!res.ok) {
      throw new Error(await this.buildHttpErrorMessage(res, 'Retry workflow step failed'));
    }
    return (await res.json()) as StandardResponse<ActionPlan>;
  }

  public async processPipeline(
    payload: PipelineProcessPayload
  ): Promise<StandardResponse<PipelineProcessResponseData>> {
    const res = await fetch(`${this.baseUrl}/pipeline/process`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw new Error(await this.buildHttpErrorMessage(res, 'Pipeline processing failed'));
    }
    return (await res.json()) as StandardResponse<PipelineProcessResponseData>;
  }

  public async synthesizeSpeech(
    payload: TTSSynthesizeRequest
  ): Promise<TTSSynthesizeResult> {
    const body: { text: string; voice?: string; speed?: number } = {
      text: payload.text,
    };
    if (payload.voice) {
      body.voice = payload.voice;
    }
    if (typeof payload.speed === 'number' && Number.isFinite(payload.speed)) {
      body.speed = payload.speed;
    }

    const res = await fetch(`${this.baseUrl}/tts/synthesize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: payload.signal,
    });
    if (!res.ok) {
      throw new Error(await this.buildHttpErrorMessage(res, 'Speech synthesis failed'));
    }
    if (typeof res.blob !== 'function') {
      throw new Error('Speech synthesis failed: audio blob unavailable');
    }
    const audioBlob = await res.blob();
    const provider = res.headers?.get?.('X-TTS-Provider') || 'unknown';
    const voice = res.headers?.get?.('X-TTS-Voice') || payload.voice || 'default';
    return { audioBlob, provider, voice };
  }

  public getEventStreamUrl(sessionId: string): string {
    return `${this.baseUrl}/sessions/${sessionId}/events`;
  }

  public subscribeToSessionEvents(
    sessionId: string,
    options: EventStreamSubscriptionOptions = {}
  ): () => void {
    const {
      onEvent,
      onStatusChange,
      onError,
      baseDelayMs = 1000,
      backoffFactor = 2,
      maxDelayMs = 16000,
      maxRetries = 5,
    } = options;

    const url = this.getEventStreamUrl(sessionId);
    // Session-scoped deduplication set; preserved across reconnects, cleared only on unsubscribe/session close
    const seenEventIds = new Set<string>();

    let currentEventSource: EventSource | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let retryAttempt = 0;
    let isClosedByClient = false;

    // Verified event types from backend schemas and event producers
    const verifiedCustomEventTypes = [
      'session.status',
      'transcript.segment',
      'transcript.final',
      'workflow.plan',
      'workflow.step',
      'approval.request',
      'approval.decision',
    ];

    const handleEventData = (rawData: string) => {
      try {
        const parsed = JSON.parse(rawData) as EventEnvelope;
        if (parsed.event_id) {
          if (seenEventIds.has(parsed.event_id)) {
            // Deduplicate: ignore historical replayed event already processed
            return;
          }
          seenEventIds.add(parsed.event_id);
        }
        onEvent?.(parsed);
      } catch {
        // ignore unparseable data
      }
    };

    const handleMessageEvent = (event: MessageEvent) => {
      handleEventData(event.data);
    };

    const closeCurrentConnection = () => {
      if (currentEventSource) {
        verifiedCustomEventTypes.forEach((type) => {
          currentEventSource?.removeEventListener(type, handleMessageEvent as EventListener);
        });
        currentEventSource.close();
        currentEventSource = null;
      }
    };

    const scheduleReconnect = (err?: unknown) => {
      if (isClosedByClient) return;

      // Ensure old EventSource is closed before scheduling or creating replacement
      closeCurrentConnection();

      if (retryAttempt >= maxRetries) {
        onStatusChange?.('Error');
        onError?.(err instanceof Error ? err : new Error('EventSource maximum retries exceeded'));
        return;
      }

      onStatusChange?.('Connecting');

      const backoffDelay = Math.min(
        baseDelayMs * Math.pow(backoffFactor, retryAttempt),
        maxDelayMs
      );
      const jitter = Math.floor(Math.random() * 250);
      const delay = backoffDelay + jitter;
      retryAttempt++;

      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }

      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (!isClosedByClient) {
          connect();
        }
      }, delay);
    };

    const connect = () => {
      if (isClosedByClient) return;

      if (typeof EventSource === 'undefined') {
        onStatusChange?.('Connected');
        return;
      }

      closeCurrentConnection();
      onStatusChange?.('Connecting');

      try {
        const es = new EventSource(url);
        currentEventSource = es;

        es.onopen = () => {
          if (isClosedByClient) {
            closeCurrentConnection();
            return;
          }
          retryAttempt = 0;
          onStatusChange?.('Connected');
        };

        es.onerror = (err) => {
          if (isClosedByClient) return;
          scheduleReconnect(err);
        };

        es.onmessage = handleMessageEvent;

        verifiedCustomEventTypes.forEach((type) => {
          es.addEventListener(type, handleMessageEvent as EventListener);
        });
      } catch (err) {
        scheduleReconnect(err);
      }
    };

    if (typeof EventSource === 'undefined') {
      onStatusChange?.('Connecting');
      onStatusChange?.('Connected');
      return () => {
        onStatusChange?.('Disconnected');
      };
    }

    // Initial connection attempt
    connect();

    return () => {
      isClosedByClient = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      closeCurrentConnection();
      seenEventIds.clear();
      onStatusChange?.('Disconnected');
    };
  }
}

import { contextBridge, ipcRenderer, IpcRendererEvent } from 'electron';
import type { VisualCaptureEvent } from './waylandVisualCapture';

export type DesktopWindowMode = 'mini' | 'studio';

export interface DesktopWindowState {
  mode: DesktopWindowMode;
  alwaysOnTop: boolean;
  bounds: { x: number; y: number; width: number; height: number };
  scaleFactor: number;
}

export interface ExternalWindowInfo {
  available: boolean;
  appName: string;
  processName: string;
  windowTitle: string;
  appType: 'ide' | 'browser' | 'terminal' | 'document' | 'other';
  pid?: number;
  hwnd?: string;
  windowId?: string;
  bundleId?: string;
  unavailableReason?: string;
  bounds?: { x: number; y: number; width: number; height: number };
}

export interface DesktopStepProgressEvent {
  sequenceId: string;
  stepId: string;
  stepIndex: number;
  totalSteps: number;
  status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';
  sequenceState: string;
  currentAppName?: string;
  message: string;
  timestamp: number;
}

export interface DesktopStartupState {
  openAtLogin: boolean;
  supported: boolean;
}

export interface AssistantLaunchPayload {
  type: 'open_url' | 'launch_app' | 'close_app' | 'media_control' | 'volume_control';
  app?: string | null;
  url?: string | null;
  targetLabel?: string;
}

export interface AssistantLaunchResultPayload {
  ok: boolean;
  message: string;
  launchedCommand?: string;
  error?: string;
}

export interface DesktopPermissionsStatus {
  platform: string;
  displayServer: 'win32' | 'darwin' | 'x11' | 'wayland' | 'unknown';
  microphone: 'granted' | 'denied' | 'not-determined' | 'restricted' | 'unknown';
  screen: 'granted' | 'denied' | 'not-determined' | 'restricted' | 'unknown';
  accessibility: 'granted' | 'denied' | 'unknown';
  automationSupported: boolean;
  notes?: string;
}

const VALID_MODES = new Set<DesktopWindowMode>(['mini', 'studio']);

function validateMode(mode: unknown): DesktopWindowMode {
  if (typeof mode === 'string' && VALID_MODES.has(mode as DesktopWindowMode)) {
    return mode as DesktopWindowMode;
  }
  throw new Error('Invalid window mode');
}

function clampDelta(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return 0;
  }
  return Math.max(-2000, Math.min(2000, Math.round(value)));
}

contextBridge.exposeInMainWorld('desktopAPI', {
  isDesktop: true,
  platform: process.platform,

  setWindowMode: (mode: DesktopWindowMode): Promise<DesktopWindowState> => {
    return ipcRenderer.invoke('desktop:set-mode', validateMode(mode)) as Promise<DesktopWindowState>;
  },

  minimizeWindow: (): Promise<void> => {
    return ipcRenderer.invoke('desktop:minimize') as Promise<void>;
  },

  closeWindow: (): Promise<void> => {
    return ipcRenderer.invoke('desktop:close') as Promise<void>;
  },

  hideWindow: (): Promise<void> => {
    return ipcRenderer.invoke('desktop:hide') as Promise<void>;
  },

  exitApplication: (): Promise<void> => {
    return ipcRenderer.invoke('desktop:exit') as Promise<void>;
  },

  getStartupSetting: (): Promise<DesktopStartupState> => {
    return ipcRenderer.invoke('desktop:get-startup-setting') as Promise<DesktopStartupState>;
  },

  setStartupSetting: (enabled: boolean): Promise<DesktopStartupState> => {
    if (typeof enabled !== 'boolean') {
      throw new Error('Startup setting must be a boolean');
    }
    return ipcRenderer.invoke('desktop:set-startup-setting', enabled) as Promise<DesktopStartupState>;
  },

  getPermissionsStatus: (): Promise<DesktopPermissionsStatus> => {
    return ipcRenderer.invoke('desktop:get-permissions-status') as Promise<DesktopPermissionsStatus>;
  },

  moveWindowBy: (dx: number, dy: number): Promise<void> => {
    return ipcRenderer.invoke('desktop:move-by', clampDelta(dx), clampDelta(dy)) as Promise<void>;
  },

  getWindowState: (): Promise<DesktopWindowState> => {
    return ipcRenderer.invoke('desktop:get-state') as Promise<DesktopWindowState>;
  },

  setScreenContextEnabled: (enabled: boolean): Promise<{ enabled: boolean }> => {
    if (typeof enabled !== 'boolean') {
      throw new Error('Screen context toggle must be a boolean');
    }
    return ipcRenderer.invoke('desktop:set-screen-context-enabled', enabled) as Promise<{ enabled: boolean }>;
  },

  startVisualObservation: (options?: {
    captureFps?: number;
    previewFps?: number;
    maxWidth?: number;
    maxHeight?: number;
    sourceIndex?: number;
  }): Promise<{ accepted: boolean }> => {
    return ipcRenderer.invoke('desktop:visual-observation-start', options);
  },

  pauseVisualObservation: (): Promise<{ paused: boolean }> =>
    ipcRenderer.invoke('desktop:visual-observation-pause'),

  resumeVisualObservation: (): Promise<{ resumed: boolean }> =>
    ipcRenderer.invoke('desktop:visual-observation-resume'),

  stopVisualObservation: (): Promise<{ stopped: boolean }> =>
    ipcRenderer.invoke('desktop:visual-observation-stop'),

  restartVisualObservation: (options?: {
    captureFps?: number;
    previewFps?: number;
    maxWidth?: number;
    maxHeight?: number;
    sourceIndex?: number;
  }): Promise<{ accepted: boolean }> =>
    ipcRenderer.invoke('desktop:visual-observation-restart', options),

  selectVisualObservationSource: (sourceIndex: number): Promise<{ selected: boolean }> => {
    if (!Number.isInteger(sourceIndex) || sourceIndex < 0) {
      throw new Error('Invalid visual observation source index.');
    }
    return ipcRenderer.invoke('desktop:visual-observation-select-source', sourceIndex);
  },

  captureVisualSnapshot: (): Promise<{
    imageBase64: string;
    width: number;
    height: number;
    capturedAt: number;
  } | null> => ipcRenderer.invoke('desktop:capture-visual-snapshot'),

  onVisualPerceptionEvent: (callback: (event: VisualCaptureEvent) => void): (() => void) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event: IpcRendererEvent, payload: unknown) => {
      if (!payload || typeof payload !== 'object') return;
      const event = payload as VisualCaptureEvent;
      if (
        event.type === 'status' ||
        event.type === 'frame' ||
        event.type === 'error'
      ) {
        callback(event);
      }
    };
    ipcRenderer.on('desktop:visual-perception-event', listener);
    return () => ipcRenderer.removeListener('desktop:visual-perception-event', listener);
  },

  getActiveExternalWindow: (): Promise<ExternalWindowInfo> => {
    return ipcRenderer.invoke('desktop:get-active-window') as Promise<ExternalWindowInfo>;
  },

  isVisualObservationAllowed: (appName: string, windowTitle: string): Promise<boolean> => {
    if (typeof appName !== 'string' || typeof windowTitle !== 'string') {
      throw new Error('Invalid visual observation application context');
    }
    return ipcRenderer.invoke(
      'desktop:visual-observation-allowed',
      appName.slice(0, 200),
      windowTitle.slice(0, 400)
    ) as Promise<boolean>;
  },

  findTargetWindows: (appQuery: string): Promise<ExternalWindowInfo[]> => {
    if (typeof appQuery !== 'string' || !appQuery.trim() || appQuery.length > 120) {
      throw new Error('Target application query must be a non-empty string');
    }
    return ipcRenderer.invoke('desktop:find-target-windows', appQuery.trim()) as Promise<
      ExternalWindowInfo[]
    >;
  },

  executeActionSequence: (sequence: unknown, approval: unknown): Promise<unknown> => {
    if (!sequence || typeof sequence !== 'object' || !approval || typeof approval !== 'object') {
      throw new Error('Invalid sequence or approval proof');
    }
    return ipcRenderer.invoke('desktop:execute-action-sequence', sequence, approval);
  },

  cancelActionSequence: (sequenceId?: string): Promise<{ cancelled: boolean }> => {
    const safeId = typeof sequenceId === 'string' ? sequenceId : undefined;
    return ipcRenderer.invoke('desktop:cancel-action-sequence', safeId) as Promise<{ cancelled: boolean }>;
  },

  emergencyStopActions: (): Promise<{ stopped: boolean; sequenceId: string | null }> => {
    return ipcRenderer.invoke('desktop:emergency-stop') as Promise<{
      stopped: boolean;
      sequenceId: string | null;
    }>;
  },

  launchAssistantAction: (action: AssistantLaunchPayload): Promise<AssistantLaunchResultPayload> => {
    if (!action || typeof action !== 'object') {
      throw new Error('Invalid assistant launch payload');
    }
    return ipcRenderer.invoke('desktop:launch-assistant-action', action) as Promise<AssistantLaunchResultPayload>;
  },

  createRunHelloWorldC: (app: string | { app: string; targetDir?: string }): Promise<{
    ok: boolean;
    cancelled?: boolean;
    message: string;
    filePath?: string;
    output?: string;
  }> => {
    if (typeof app === 'string') {
      if (!app.trim() || app.length > 80) {
        throw new Error('Invalid IDE name');
      }
      return ipcRenderer.invoke('desktop:create-run-hello-world-c', app.trim());
    }
    if (!app || typeof app !== 'object' || typeof app.app !== 'string' || !app.app.trim()) {
      throw new Error('Invalid IDE name');
    }
    return ipcRenderer.invoke('desktop:create-run-hello-world-c', app);
  },

  executeCodeTask: (task: {
    app?: string;
    language?: string;
    filename?: string;
    code?: string;
    targetDir?: string;
    run?: boolean;
  }): Promise<{
    ok: boolean;
    message: string;
    filePath?: string;
    output?: string;
  }> => {
    if (!task || typeof task !== 'object') {
      throw new Error('Invalid code task payload');
    }
    return ipcRenderer.invoke('desktop:execute-code-task', task);
  },

  speakText: (text: string): Promise<{ spoken: boolean; error?: string }> => {
    if (typeof text !== 'string') {
      return Promise.resolve({ spoken: false, error: 'invalid_text' });
    }
    return ipcRenderer.invoke('desktop:speak-text', text) as Promise<{ spoken: boolean; error?: string }>;
  },

  stopSpeech: (): Promise<{ stopped: boolean }> => {
    return ipcRenderer.invoke('desktop:stop-speech') as Promise<{ stopped: boolean }>;
  },

  setCompactOrbMode: (compact: boolean): Promise<DesktopWindowState> => {
    if (typeof compact !== 'boolean') {
      throw new Error('Compact orb mode must be a boolean');
    }
    return ipcRenderer.invoke('desktop:set-compact-orb', compact) as Promise<DesktopWindowState>;
  },

  resetHudPosition: (): Promise<DesktopWindowState> => {
    return ipcRenderer.invoke('desktop:reset-hud-position') as Promise<DesktopWindowState>;
  },

  focusMiniHud: (): Promise<{ focused: boolean }> => {
    return ipcRenderer.invoke('desktop:focus-hud') as Promise<{ focused: boolean }>;
  },

  readThirdPartyApp: (appQuery?: string): Promise<unknown> => {
    const safeQuery = typeof appQuery === 'string' ? appQuery.slice(0, 120) : undefined;
    return ipcRenderer.invoke('desktop:read-third-party-app', safeQuery);
  },

  listInstalledApps: (appQuery?: string): Promise<unknown[]> => {
    const safeQuery = typeof appQuery === 'string' ? appQuery.slice(0, 120) : undefined;
    return ipcRenderer.invoke('desktop:list-installed-apps', safeQuery) as Promise<unknown[]>;
  },

  listApplications: (appQuery?: string): Promise<unknown[]> => {
    const safeQuery = typeof appQuery === 'string' ? appQuery.slice(0, 120) : undefined;
    return ipcRenderer.invoke('desktop:list-applications', safeQuery) as Promise<unknown[]>;
  },

  getAutomationStatus: (): Promise<unknown> => {
    return ipcRenderer.invoke('desktop:get-automation-status');
  },

  getActionManagerStatus: (): Promise<unknown> => {
    return ipcRenderer.invoke('desktop:get-action-manager-status');
  },

  resumeActions: (): Promise<unknown> => {
    return ipcRenderer.invoke('desktop:resume-actions');
  },

  resolveApplication: (appQuery?: string): Promise<unknown> => {
    const safeQuery = typeof appQuery === 'string' ? appQuery.slice(0, 200) : undefined;
    return ipcRenderer.invoke('desktop:resolve-application', safeQuery);
  },

  inspectApplicationState: (appQuery?: string): Promise<unknown> => {
    const safeQuery = typeof appQuery === 'string' ? appQuery.slice(0, 200) : undefined;
    return ipcRenderer.invoke('desktop:inspect-application-state', safeQuery);
  },

  readAppContent: (appQuery?: string): Promise<unknown> => {
    const safeQuery = typeof appQuery === 'string' ? appQuery.slice(0, 200) : undefined;
    return ipcRenderer.invoke('desktop:read-app-content', safeQuery);
  },

  findUiElements: (appQuery: string | undefined, labelQuery: string): Promise<unknown> => {
    if (typeof labelQuery !== 'string') {
      throw new Error('A label query is required');
    }
    return ipcRenderer.invoke(
      'desktop:find-ui-elements',
      typeof appQuery === 'string' ? appQuery.slice(0, 200) : undefined,
      labelQuery.slice(0, 200)
    );
  },

  performApplicationAction: (
    appQuery: string | undefined,
    action: string,
    params: Record<string, unknown> = {}
  ): Promise<unknown> => {
    if (typeof action !== 'string' || !action.trim()) {
      throw new Error('An action name is required');
    }
    return ipcRenderer.invoke('desktop:perform-application-action', {
      app: typeof appQuery === 'string' ? appQuery.slice(0, 200) : undefined,
      action: action.slice(0, 80),
      params: params && typeof params === 'object' ? params : {},
    });
  },

  getApplicationContexts: (): Promise<unknown> => {
    return ipcRenderer.invoke('desktop:get-application-contexts');
  },

  switchApplication: (fromQuery: string | undefined, toQuery: string): Promise<unknown> => {
    if (typeof toQuery !== 'string' || !toQuery.trim()) {
      throw new Error('A target application is required');
    }
    return ipcRenderer.invoke(
      'desktop:switch-application',
      typeof fromQuery === 'string' ? fromQuery.slice(0, 200) : undefined,
      toQuery.slice(0, 200)
    );
  },

  reopenApplication: (appQuery: string): Promise<unknown> => {
    if (typeof appQuery !== 'string' || !appQuery.trim()) {
      throw new Error('An application query is required');
    }
    return ipcRenderer.invoke('desktop:reopen-application', appQuery.slice(0, 200));
  },

  getPermissionMode: (): Promise<unknown> => {
    return ipcRenderer.invoke('desktop:get-permission-mode');
  },

  setPermissionMode: (mode: 'restriction' | 'safe' | 'turbo'): Promise<unknown> => {
    if (mode !== 'restriction' && mode !== 'safe' && mode !== 'turbo') {
      throw new Error('Invalid permission mode');
    }
    return ipcRenderer.invoke('desktop:set-permission-mode', mode);
  },

  getAuditTrail: (limit?: number): Promise<unknown[]> => {
    const safeLimit = typeof limit === 'number' ? Math.max(1, Math.min(2000, Math.round(limit))) : 100;
    return ipcRenderer.invoke('desktop:get-audit-trail', safeLimit) as Promise<unknown[]>;
  },

  performUniversalFileOperation: (operation: unknown): Promise<unknown> => {
    if (!operation || typeof operation !== 'object') {
      throw new Error('Invalid file operation payload');
    }
    return ipcRenderer.invoke('desktop:universal-file-operation', operation);
  },

  getVisualStatus: (): Promise<unknown> => {
    return ipcRenderer.invoke('desktop:visual-status');
  },

  readScreenText: (): Promise<unknown> => {
    return ipcRenderer.invoke('desktop:visual-read-screen-text');
  },

  findVisualText: (text: string): Promise<unknown> => {
    if (typeof text !== 'string' || !text.trim()) {
      throw new Error('A visual search text is required');
    }
    return ipcRenderer.invoke('desktop:visual-find-text', text.slice(0, 200));
  },

  executeAgentSteps: (steps: unknown[]): Promise<unknown> => {
    if (!Array.isArray(steps)) {
      throw new Error('Agent steps must be an array');
    }
    return ipcRenderer.invoke('desktop:execute-agent-steps', steps);
  },

  performFileOperation: (op: unknown): Promise<unknown> => {
    if (!op || typeof op !== 'object') {
      throw new Error('Invalid file operation payload');
    }
    return ipcRenderer.invoke('desktop:file-operation', op);
  },

  confirmFileDelete: (payload: { deleteToken: string; approve: boolean }): Promise<unknown> => {
    if (!payload || typeof payload.deleteToken !== 'string') {
      throw new Error('Invalid delete confirmation payload');
    }
    return ipcRenderer.invoke('desktop:confirm-delete-path', payload);
  },

  onActionProgress: (callback: (progress: DesktopStepProgressEvent) => void): (() => void) => {
    if (typeof callback !== 'function') {
      return () => {};
    }
    const listener = (_event: IpcRendererEvent, progress: unknown) => {
      if (progress && typeof progress === 'object') {
        callback(progress as DesktopStepProgressEvent);
      }
    };
    ipcRenderer.on('desktop:action-progress', listener);
    return () => {
      ipcRenderer.removeListener('desktop:action-progress', listener);
    };
  },

  onEmergencyStopTriggered: (callback: (info: { stopped: boolean; sequenceId: string | null }) => void): (() => void) => {
    if (typeof callback !== 'function') {
      return () => {};
    }
    const listener = (_event: IpcRendererEvent, info: unknown) => {
      if (info && typeof info === 'object') {
        callback(info as { stopped: boolean; sequenceId: string | null });
      }
    };
    ipcRenderer.on('desktop:emergency-stop-triggered', listener);
    return () => {
      ipcRenderer.removeListener('desktop:emergency-stop-triggered', listener);
    };
  },

  onActivateShortcut: (callback: () => void): (() => void) => {
    if (typeof callback !== 'function') {
      return () => {};
    }
    const listener = (_event: IpcRendererEvent) => {
      callback();
    };
    ipcRenderer.on('desktop:shortcut-activate', listener);
    return () => {
      ipcRenderer.removeListener('desktop:shortcut-activate', listener);
    };
  },

  onWindowModeChanged: (callback: (mode: DesktopWindowMode) => void): (() => void) => {
    if (typeof callback !== 'function') {
      return () => {};
    }
    const listener = (_event: IpcRendererEvent, mode: unknown) => {
      if (typeof mode === 'string' && VALID_MODES.has(mode as DesktopWindowMode)) {
        callback(mode as DesktopWindowMode);
      }
    };
    ipcRenderer.on('desktop:mode-changed', listener);
    return () => {
      ipcRenderer.removeListener('desktop:mode-changed', listener);
    };
  },

  onDockPlacementChanged: (
    callback: (placement: { vertical: 'below' | 'above'; horizontal: 'left' | 'center' | 'right' }) => void
  ): (() => void) => {
    if (typeof callback !== 'function') {
      return () => {};
    }
    const listener = (_event: IpcRendererEvent, placement: unknown) => {
      if (placement && typeof placement === 'object') {
        callback(
          placement as { vertical: 'below' | 'above'; horizontal: 'left' | 'center' | 'right' }
        );
      }
    };
    ipcRenderer.on('desktop:dock-placement', listener);
    return () => {
      ipcRenderer.removeListener('desktop:dock-placement', listener);
    };
  },

  onStartupChanged: (callback: (state: DesktopStartupState) => void): (() => void) => {
    if (typeof callback !== 'function') {
      return () => {};
    }
    const listener = (_event: IpcRendererEvent, state: unknown) => {
      if (state && typeof state === 'object') {
        callback(state as DesktopStartupState);
      }
    };
    ipcRenderer.on('desktop:startup-changed', listener);
    return () => {
      ipcRenderer.removeListener('desktop:startup-changed', listener);
    };
  },
});

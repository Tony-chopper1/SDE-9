import { contextBridge, ipcRenderer, IpcRendererEvent } from 'electron';

export type DesktopWindowMode = 'mini' | 'studio';

export interface DesktopWindowState {
  mode: DesktopWindowMode;
  alwaysOnTop: boolean;
  bounds: { x: number; y: number; width: number; height: number };
  scaleFactor: number;
  miniExpanded?: boolean;
  windowPositioningSupported?: boolean;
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

export interface DesktopContextSnapshot {
  permissionGranted: boolean;
  activeWindow: ExternalWindowInfo;
  screenshot?: {
    imageBase64: string;
    mimeType: 'image/jpeg';
    width: number;
    height: number;
    byteLength: number;
    displayId?: string;
    capturedAt: number;
  };
  captureError?: string;
  capturedAt: number;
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

export interface DesktopPermissionsStatus {
  platform: string;
  displayServer: 'win32' | 'darwin' | 'x11' | 'wayland' | 'unknown';
  microphone: 'granted' | 'denied' | 'not-determined' | 'restricted' | 'unknown';
  screen: 'granted' | 'denied' | 'not-determined' | 'restricted' | 'unknown';
  accessibility: 'granted' | 'denied' | 'unknown';
  automationSupported: boolean;
  windowPositioningSupported?: boolean;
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

  setMiniHudExpanded: (expanded: boolean): Promise<DesktopWindowState> => {
    if (typeof expanded !== 'boolean') {
      throw new Error('Mini-HUD expanded state must be a boolean');
    }
    return ipcRenderer.invoke('desktop:set-mini-expanded', expanded) as Promise<DesktopWindowState>;
  },

  resetDockPosition: (): Promise<DesktopWindowState> => {
    return ipcRenderer.invoke('desktop:reset-dock-position') as Promise<DesktopWindowState>;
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

  getActiveExternalWindow: (): Promise<ExternalWindowInfo> => {
    return ipcRenderer.invoke('desktop:get-active-window') as Promise<ExternalWindowInfo>;
  },

  findTargetWindows: (appQuery: string): Promise<ExternalWindowInfo[]> => {
    if (typeof appQuery !== 'string' || !appQuery.trim() || appQuery.length > 120) {
      throw new Error('Target application query must be a non-empty string');
    }
    return ipcRenderer.invoke('desktop:find-target-windows', appQuery.trim()) as Promise<
      ExternalWindowInfo[]
    >;
  },

  captureDesktopContext: (options?: {
    includeScreenshot?: boolean;
    maxWidth?: number;
    maxHeight?: number;
  }): Promise<DesktopContextSnapshot> => {
    const safeOptions = options
      ? {
          includeScreenshot:
            typeof options.includeScreenshot === 'boolean' ? options.includeScreenshot : true,
          maxWidth:
            typeof options.maxWidth === 'number' && Number.isFinite(options.maxWidth)
              ? Math.round(options.maxWidth)
              : undefined,
          maxHeight:
            typeof options.maxHeight === 'number' && Number.isFinite(options.maxHeight)
              ? Math.round(options.maxHeight)
              : undefined,
        }
      : { includeScreenshot: true };
    return ipcRenderer.invoke('desktop:capture-context', safeOptions) as Promise<DesktopContextSnapshot>;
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

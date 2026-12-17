export type DesktopWindowMode = 'mini' | 'studio';

export interface DesktopWindowState {
  mode: DesktopWindowMode;
  alwaysOnTop: boolean;
  bounds: { x: number; y: number; width: number; height: number };
  scaleFactor: number;
  miniExpanded?: boolean;
  windowPositioningSupported?: boolean;
}

export type ExternalAppType = 'ide' | 'browser' | 'terminal' | 'document' | 'other';

export interface ExternalWindowInfo {
  available: boolean;
  appName: string;
  processName: string;
  windowTitle: string;
  appType: ExternalAppType;
  pid?: number;
  hwnd?: string;
  windowId?: string;
  bundleId?: string;
  unavailableReason?: string;
  bounds?: { x: number; y: number; width: number; height: number };
}

export interface DesktopScreenshotPayload {
  imageBase64: string;
  mimeType: 'image/jpeg';
  width: number;
  height: number;
  byteLength: number;
  displayId?: string;
  capturedAt: number;
}

export interface DesktopContextSnapshot {
  permissionGranted: boolean;
  activeWindow: ExternalWindowInfo;
  screenshot?: DesktopScreenshotPayload;
  captureError?: string;
  capturedAt: number;
}

export type DesktopActionKind =
  | 'click'
  | 'type_text'
  | 'hotkey'
  | 'scroll'
  | 'switch_window'
  | 'focus_window'
  | 'minimize_window'
  | 'restore_window';

export type ActionStepExecutionStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type SequenceExecutionState =
  | 'idle'
  | 'awaiting_approval'
  | 'executing'
  | 'completed'
  | 'rejected'
  | 'cancelled'
  | 'expired'
  | 'halted_window_changed'
  | 'emergency_stopped'
  | 'failed';

export interface DesktopActionStep {
  stepId: string;
  kind: DesktopActionKind;
  description: string;
  targetLabel: string;
  expectedResult: string;
  x?: number;
  y?: number;
  button?: 'left' | 'right' | 'double';
  text?: string;
  shortcut?: string;
  direction?: 'up' | 'down';
  amount?: number;
  targetAppName?: string;
  targetWindowTitle?: string;
  targetPid?: number;
  targetHwnd?: string;
  targetWindowId?: string;
  isConsequential?: boolean;
  consequentialReason?: string;
}

export interface DesktopTargetWindow {
  appName: string;
  processName?: string;
  windowTitle: string;
  pid?: number;
  hwnd?: string;
  windowId?: string;
}

export interface DesktopActionSequence {
  sequenceId: string;
  title: string;
  intentSummary: string;
  targetWindow: DesktopTargetWindow;
  steps: DesktopActionStep[];
  createdAt: number;
  expiresAt: number;
  sourceTrust: 'user_query' | 'untrusted_screen';
  sequenceDigest: string;
  requiresActionSpecificConfirm: boolean;
}

export interface DesktopApprovalProof {
  sequenceId: string;
  approved: boolean;
  approvedDigest: string;
  approvedAt: number;
  expiresAt: number;
  consequentialConfirmed: boolean;
}

export interface DesktopStepProgress {
  sequenceId: string;
  stepId: string;
  stepIndex: number;
  totalSteps: number;
  status: ActionStepExecutionStatus;
  sequenceState: SequenceExecutionState;
  currentAppName?: string;
  message: string;
  timestamp: number;
}

export interface DesktopSequenceExecutionResult {
  sequenceId: string;
  state: SequenceExecutionState;
  executedSteps: number;
  totalSteps: number;
  stepStatuses: Record<string, ActionStepExecutionStatus>;
  error?: string;
  verifiedTargetApp?: string;
  completedAt: number;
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

export interface DesktopAPI {
  isDesktop: boolean;
  platform: string;
  setWindowMode: (mode: DesktopWindowMode) => Promise<DesktopWindowState>;
  setMiniHudExpanded?: (expanded: boolean) => Promise<DesktopWindowState>;
  resetDockPosition?: () => Promise<DesktopWindowState>;
  minimizeWindow: () => Promise<void>;
  closeWindow: () => Promise<void>;
  hideWindow?: () => Promise<void>;
  exitApplication?: () => Promise<void>;
  getStartupSetting?: () => Promise<DesktopStartupState>;
  setStartupSetting?: (enabled: boolean) => Promise<DesktopStartupState>;
  getPermissionsStatus?: () => Promise<DesktopPermissionsStatus>;
  moveWindowBy: (dx: number, dy: number) => Promise<void>;
  getWindowState: () => Promise<DesktopWindowState>;
  setScreenContextEnabled?: (enabled: boolean) => Promise<{ enabled: boolean }>;
  getActiveExternalWindow?: () => Promise<ExternalWindowInfo>;
  findTargetWindows?: (appQuery: string) => Promise<ExternalWindowInfo[]>;
  captureDesktopContext?: (options?: {
    includeScreenshot?: boolean;
    maxWidth?: number;
    maxHeight?: number;
  }) => Promise<DesktopContextSnapshot>;
  executeActionSequence?: (
    sequence: DesktopActionSequence,
    approval: DesktopApprovalProof
  ) => Promise<DesktopSequenceExecutionResult>;
  cancelActionSequence?: (sequenceId?: string) => Promise<{ cancelled: boolean }>;
  emergencyStopActions?: () => Promise<{ stopped: boolean; sequenceId: string | null }>;
  onActionProgress?: (callback: (progress: DesktopStepProgress) => void) => () => void;
  onEmergencyStopTriggered?: (
    callback: (info: { stopped: boolean; sequenceId: string | null }) => void
  ) => () => void;
  onActivateShortcut: (callback: () => void) => () => void;
  onWindowModeChanged: (callback: (mode: DesktopWindowMode) => void) => () => void;
  onStartupChanged?: (callback: (state: DesktopStartupState) => void) => () => void;
}

declare global {
  interface Window {
    desktopAPI?: DesktopAPI;
  }
}

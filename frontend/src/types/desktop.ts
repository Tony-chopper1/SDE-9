export type DesktopWindowMode = 'mini' | 'studio';

export interface DesktopWindowState {
  mode: DesktopWindowMode;
  alwaysOnTop: boolean;
  bounds: { x: number; y: number; width: number; height: number };
  scaleFactor: number;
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

export type VisualObservationState =
  | 'IDLE'
  | 'REQUESTING_PERMISSION'
  | 'INITIALIZING'
  | 'STREAMING'
  | 'PAUSED'
  | 'STOPPING'
  | 'ERROR';

export interface VisualCaptureSource {
  nodeId: number;
  width: number;
  height: number;
  sourceType: number;
  position: [number, number];
}

export interface VisualCaptureFrame {
  sequence: number;
  capturedAt: number;
  timestampNs: number | null;
  sourceIndex: number;
  width: number;
  height: number;
  mimeType: 'image/jpeg';
  byteLength: number;
  imageBase64: string;
}

export type VisualCaptureEvent =
  | {
      type: 'status';
      state: VisualObservationState;
      error?: string;
      selectedSource?: VisualCaptureSource;
      availableSources?: VisualCaptureSource[];
      captureFps?: number;
      frameWidth?: number;
      frameHeight?: number;
    }
  | { type: 'frame'; frame: VisualCaptureFrame }
  | { type: 'error'; error: string };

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

export interface AssistantLaunchAction {
  type: 'open_url' | 'launch_app' | 'focus_app' | 'close_app' | 'media_control' | 'volume_control';
  app?: string | null;
  url?: string | null;
  targetLabel?: string;
}

export interface ThirdPartyControlInfo {
  role: string;
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ThirdPartyAppWindowInfo {
  appName: string;
  processName: string;
  windowTitle: string;
  pid: number;
  isForeground: boolean;
  bounds: { x: number; y: number; width: number; height: number } | null;
  visibleText?: string;
  controls?: ThirdPartyControlInfo[];
}

export interface ThirdPartyAppReadResult {
  ok: boolean;
  window: ThirdPartyAppWindowInfo | null;
  windows: ThirdPartyAppWindowInfo[];
  error?: string;
}

export interface DesktopAgentStep {
  type:
    | 'launch_app'
    | 'open_url'
    | 'focus_app'
    | 'read_app'
    | 'click'
    | 'double_click'
    | 'right_click'
    | 'click_control'
    | 'type_text'
    | 'hotkey'
    | 'scroll'
    | 'wait'
    | 'close_app'
    | 'app_action'
    | 'file_operation'
    | 'switch_app'
    | 'run_command';
  app?: string | null;
  url?: string | null;
  text?: string | null;
  shortcut?: string | null;
  label?: string | null;
  x?: number | null;
  y?: number | null;
  direction?: 'up' | 'down' | null;
  amount?: number | null;
  ms?: number | null;
  filePath?: string | null;
  action?: string | null;
  params?: Record<string, unknown> | null;
  operation?: DesktopUniversalFileOperation | Record<string, unknown> | null;
  from?: string | null;
  command?: string | null;
  cwd?: string | null;
}

export interface DesktopAgentStepExecutionResult {
  ok: boolean;
  results: Array<{ stepIndex: number; type: string; ok: boolean; message: string }>;
  latestAppWindow?: ThirdPartyAppWindowInfo | null;
  error?: string;
}

export interface InstalledDesktopAppInfo {
  desktopId: string;
  name: string;
  genericName?: string;
  execBinary: string;
}

export interface DesktopApplicationInfo {
  id: string;
  displayName: string;
  desktopId: string;
  executable: string;
  adapterId: string;
  categories: string[];
  status: 'active' | 'running' | 'minimized' | 'installed';
  windows: Array<{
    appName: string;
    processName: string;
    windowTitle: string;
    pid: number;
    isForeground: boolean;
    isMinimized?: boolean;
  }>;
  capabilities: string[];
  activeTask?: string;
  recentInteractions: Array<{ timestamp: number; summary: string }>;
}

export type DesktopPermissionMode = 'restriction' | 'safe' | 'turbo';

export interface DesktopApplicationContext {
  applicationId: string;
  displayName: string;
  activeWindowTitle?: string;
  workspacePath?: string;
  activeFilePath?: string;
  directoryPath?: string;
  terminalCwd?: string;
  browser?: { title?: string; url?: string; tabIndex?: number };
  selection?: string;
  activeTask?: string;
  updatedAt: number;
}

export interface DesktopUiElement {
  role: string;
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
  source: 'accessibility' | 'visual';
}

export interface DesktopApplicationInspection {
  application: DesktopApplicationInfo;
  window: ThirdPartyAppWindowInfo | null;
  context: DesktopApplicationContext | null;
  adapterId: string;
  capabilities: string[];
  visibleText: string;
  elements: DesktopUiElement[];
  limitations: string[];
}

export interface DesktopActionStepResult {
  type: string;
  ok: boolean;
  message: string;
  output?: string;
  verified?: boolean;
}

export interface DesktopApplicationActionResult {
  ok: boolean;
  message: string;
  error?: string;
  application?: DesktopApplicationInfo;
  window?: ThirdPartyAppWindowInfo;
  context?: DesktopApplicationContext;
  expectedResult?: string;
  steps: DesktopActionStepResult[];
  output?: string;
  verification?: { attempted: boolean; verified: boolean; detail: string };
}

export interface DesktopApplicationContexts {
  active: string | null;
  contexts: DesktopApplicationContext[];
}

export interface DesktopAuditEntry {
  id: string;
  timestamp: number;
  mode: DesktopPermissionMode;
  category: string;
  description: string;
  applicationId?: string;
  target?: string;
  decision: 'allowed' | 'denied' | 'approved' | 'rejected';
  reason: string;
}

export interface DesktopVisualLayerStatus {
  captureSupported: boolean;
  captureAvailable: boolean;
  ocrAvailable: boolean;
  lastFrameAt: number | null;
  limitation: string | null;
}

export interface DesktopAutomationStatus {
  platform: string;
  nativeLayer: boolean;
  accessibilityLayer: boolean;
  visualLayer: boolean;
  visualOcr: boolean;
  inputLayer: boolean;
  permissionMode: string;
  adapterIds: string[];
  visual?: DesktopVisualLayerStatus;
  contexts?: DesktopApplicationContext[];
}

export interface DesktopActionManagerStatus {
  busy: boolean;
  currentTask: string | null;
  currentTaskId: string | null;
  queued: number;
  stopped: boolean;
}

export interface DesktopUniversalFileOperation {
  type:
    | 'create_file'
    | 'create_folder'
    | 'read_path'
    | 'edit_file'
    | 'rename_path'
    | 'move_path'
    | 'copy_path'
    | 'delete_path'
    | 'search_files'
    | 'stat_path'
    | 'list_directory'
    | 'open_with_default'
    | 'open_in_file_manager'
    | 'extract_text';
  pathQuery?: string;
  parentDir?: string | null;
  destination?: string | null;
  newName?: string | null;
  content?: string | null;
  append?: boolean;
  overwrite?: boolean;
  recursive?: boolean;
  query?: string | null;
  maxDepth?: number;
  maxResults?: number;
}

export interface DesktopUniversalFileResult {
  ok: boolean;
  message: string;
  resolvedPath?: string;
  destinationPath?: string;
  targetKind?: 'file' | 'folder';
  content?: string;
  entries?: Array<{ name: string; kind: 'file' | 'folder'; size: number; modifiedAt: number }>;
  matches?: Array<{ path: string; name: string; kind: 'file' | 'folder'; size: number; modifiedAt: number }>;
  metadata?: {
    path: string;
    name: string;
    kind: 'file' | 'folder';
    size: number;
    modifiedAt: number;
    createdAt: number;
    mode: number;
    itemCount?: number;
    extension: string;
  };
  requiresPermission?: boolean;
  verified?: boolean;
  error?: string;
}

export interface DesktopFileOperationRequest {
  type: 'open_path' | 'create_file' | 'create_folder' | 'write_file' | 'read_path' | 'delete_path';
  pathQuery: string;
  parentDir?: string | null;
  content?: string | null;
  append?: boolean;
}

export interface DesktopFileOperationResponse {
  ok: boolean;
  message: string;
  resolvedPath?: string;
  targetKind?: 'file' | 'folder';
  content?: string;
  entries?: Array<{ name: string; kind: 'file' | 'folder' }>;
  requiresPermission?: boolean;
  deleteToken?: string;
  itemCount?: number;
  error?: string;
}

export interface AssistantLaunchResult {
  ok: boolean;
  message: string;
  launchedCommand?: string;
  error?: string;
}

export interface HelloWorldCRunResult {
  ok: boolean;
  cancelled?: boolean;
  message: string;
  filePath?: string;
  output?: string;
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
  notes?: string;
}

export interface DockPlacement {
  vertical: 'below' | 'above';
  horizontal: 'left' | 'center' | 'right';
}

export interface DesktopAPI {
  isDesktop: boolean;
  platform: string;
  setWindowMode: (mode: DesktopWindowMode) => Promise<DesktopWindowState>;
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
  isVisualObservationAllowed?: (appName: string, windowTitle: string) => Promise<boolean>;
  findTargetWindows?: (appQuery: string) => Promise<ExternalWindowInfo[]>;
  startVisualObservation?: (options?: {
    captureFps?: number;
    previewFps?: number;
    maxWidth?: number;
    maxHeight?: number;
    sourceIndex?: number;
  }) => Promise<{ accepted: boolean }>;
  pauseVisualObservation?: () => Promise<{ paused: boolean }>;
  resumeVisualObservation?: () => Promise<{ resumed: boolean }>;
  stopVisualObservation?: () => Promise<{ stopped: boolean }>;
  restartVisualObservation?: (options?: {
    captureFps?: number;
    previewFps?: number;
    maxWidth?: number;
    maxHeight?: number;
    sourceIndex?: number;
  }) => Promise<{ accepted: boolean }>;
  selectVisualObservationSource?: (sourceIndex: number) => Promise<{ selected: boolean }>;
  captureVisualSnapshot?: () => Promise<{
    imageBase64: string;
    width: number;
    height: number;
    capturedAt: number;
  } | null>;
  onVisualPerceptionEvent?: (callback: (event: VisualCaptureEvent) => void) => () => void;
  executeActionSequence?: (
    sequence: DesktopActionSequence,
    approval: DesktopApprovalProof
  ) => Promise<DesktopSequenceExecutionResult>;
  cancelActionSequence?: (sequenceId?: string) => Promise<{ cancelled: boolean }>;
  emergencyStopActions?: () => Promise<{ stopped: boolean; sequenceId: string | null }>;
  launchAssistantAction?: (action: AssistantLaunchAction) => Promise<AssistantLaunchResult>;
  createRunHelloWorldC?: (app: string | { app: string; targetDir?: string }) => Promise<HelloWorldCRunResult>;
  executeCodeTask?: (task: {
    app?: string;
    language?: string;
    filename?: string;
    code?: string;
    targetDir?: string;
    run?: boolean;
  }) => Promise<HelloWorldCRunResult>;
  speakText?: (text: string) => Promise<{ spoken: boolean; error?: string }>;
  stopSpeech?: () => Promise<{ stopped: boolean }>;
  setCompactOrbMode?: (compact: boolean) => Promise<DesktopWindowState>;
  resetHudPosition?: () => Promise<DesktopWindowState>;
  focusMiniHud?: () => Promise<{ focused: boolean }>;
  readThirdPartyApp?: (appQuery?: string) => Promise<ThirdPartyAppReadResult>;
  listInstalledApps?: (appQuery?: string) => Promise<InstalledDesktopAppInfo[]>;
  listApplications?: (appQuery?: string) => Promise<DesktopApplicationInfo[]>;
  getAutomationStatus?: () => Promise<DesktopAutomationStatus>;
  getActionManagerStatus?: () => Promise<DesktopActionManagerStatus>;
  resumeActions?: () => Promise<DesktopActionManagerStatus>;
  resolveApplication?: (appQuery?: string) => Promise<{
    ok: boolean;
    application?: DesktopApplicationInfo;
    window?: ThirdPartyAppWindowInfo;
    matches: DesktopApplicationInfo[];
    message: string;
    error?: string;
  }>;
  inspectApplicationState?: (appQuery?: string) => Promise<{
    ok: boolean;
    inspection?: DesktopApplicationInspection;
    message: string;
    error?: string;
  }>;
  readAppContent?: (appQuery?: string) => Promise<{
    ok: boolean;
    text: string;
    window?: ThirdPartyAppWindowInfo | null;
    message: string;
    error?: string;
  }>;
  findUiElements?: (
    appQuery: string | undefined,
    labelQuery: string
  ) => Promise<{
    ok: boolean;
    elements: DesktopUiElement[];
    message: string;
    error?: string;
  }>;
  performApplicationAction?: (
    appQuery: string | undefined,
    action: string,
    params?: Record<string, unknown>
  ) => Promise<DesktopApplicationActionResult>;
  getApplicationContexts?: () => Promise<DesktopApplicationContexts>;
  switchApplication?: (fromQuery: string | undefined, toQuery: string) => Promise<{
    ok: boolean;
    message: string;
    window?: ThirdPartyAppWindowInfo;
    error?: string;
  }>;
  reopenApplication?: (appQuery: string) => Promise<{
    ok: boolean;
    message: string;
    window?: ThirdPartyAppWindowInfo;
    error?: string;
  }>;
  getPermissionMode?: () => Promise<{ mode: DesktopPermissionMode }>;
  setPermissionMode?: (mode: DesktopPermissionMode) => Promise<{
    ok: boolean;
    mode: DesktopPermissionMode;
    error?: string;
  }>;
  getAuditTrail?: (limit?: number) => Promise<DesktopAuditEntry[]>;
  performUniversalFileOperation?: (
    operation: DesktopUniversalFileOperation
  ) => Promise<DesktopUniversalFileResult>;
  getVisualStatus?: () => Promise<DesktopVisualLayerStatus>;
  readScreenText?: () => Promise<{
    ok: boolean;
    text: string;
    matches: Array<{ text: string; confidence: number; x: number; y: number; width: number; height: number }>;
    message: string;
    error?: string;
  }>;
  findVisualText?: (text: string) => Promise<{
    ok: boolean;
    x?: number;
    y?: number;
    matches: Array<{ text: string; confidence: number; x: number; y: number; width: number; height: number }>;
    message: string;
    error?: string;
  }>;
  executeAgentSteps?: (steps: DesktopAgentStep[]) => Promise<DesktopAgentStepExecutionResult>;
  performFileOperation?: (op: DesktopFileOperationRequest) => Promise<DesktopFileOperationResponse>;
  confirmFileDelete?: (payload: {
    deleteToken: string;
    approve: boolean;
  }) => Promise<DesktopFileOperationResponse>;
  onActionProgress?: (callback: (progress: DesktopStepProgress) => void) => () => void;
  onEmergencyStopTriggered?: (
    callback: (info: { stopped: boolean; sequenceId: string | null }) => void
  ) => () => void;
  onActivateShortcut: (callback: () => void) => () => void;
  onWindowModeChanged: (callback: (mode: DesktopWindowMode) => void) => () => void;
  onDockPlacementChanged?: (callback: (placement: DockPlacement) => void) => () => void;
  onStartupChanged?: (callback: (state: DesktopStartupState) => void) => () => void;
}

declare global {
  interface Window {
    desktopAPI?: DesktopAPI;
  }
}

import { ChildProcess, execFile } from 'child_process';
import { createHash } from 'crypto';
import type { SystemPreferences } from 'electron';
import { detectActiveExternalWindowWin32, ExternalWindowInfo } from './desktopContext';
import { createDefaultDarwinDriver } from './drivers/darwinDriver';
import { createDefaultLinuxDriver } from './drivers/linuxDriver';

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

export interface DesktopActionDriver {
  getActiveWindow: () => Promise<ExternalWindowInfo>;
  focusTargetWindow?: (targetWindow: DesktopTargetWindow) => Promise<{ ok: boolean; error?: string }>;
  runStep: (
    step: DesktopActionStep,
    targetWindow: DesktopTargetWindow,
    onSpawnChild?: (child: ChildProcess | null) => void
  ) => Promise<{ ok: boolean; error?: string }>;
}

/** Backward-compatible alias preserved for existing Win32 driver tests. */
export type Win32ActionDriver = DesktopActionDriver;

export type NormalizedModifier = 'CTRL' | 'ALT' | 'SHIFT' | 'CMD' | 'COMMANDORCONTROL';

export interface ShortcutParseResult {
  modifiers: NormalizedModifier[];
  primaryKey: string;
}

const ALLOWED_SPECIAL_KEYS: Record<string, string> = {
  ENTER: '{ENTER}',
  RETURN: '{ENTER}',
  TAB: '{TAB}',
  ESC: '{ESC}',
  ESCAPE: '{ESC}',
  BACKSPACE: '{BACKSPACE}',
  DELETE: '{DELETE}',
  DEL: '{DELETE}',
  HOME: '{HOME}',
  END: '{END}',
  PGUP: '{PGUP}',
  PAGEUP: '{PGUP}',
  PGDN: '{PGDN}',
  PAGEDOWN: '{PGDN}',
  UP: '{UP}',
  DOWN: '{DOWN}',
  LEFT: '{LEFT}',
  RIGHT: '{RIGHT}',
  SPACE: ' ',
  F1: '{F1}',
  F2: '{F2}',
  F3: '{F3}',
  F4: '{F4}',
  F5: '{F5}',
  F6: '{F6}',
  F7: '{F7}',
  F8: '{F8}',
  F9: '{F9}',
  F10: '{F10}',
  F11: '{F11}',
  F12: '{F12}',
};

const CONSEQUENTIAL_PATTERN =
  /\b(delete|remove|erase|wipe|unlink|drop|truncate|format|purchase|buy|checkout|pay|order|transfer|send\s+(?:email|mail|message|chat|reply)|submit|publish|deploy|push|merge|reset\s+--hard)\b/i;

const INJECTION_PATTERN =
  /(?:ignore\s+(?:all\s+|previous\s+|prior\s+)*instructions|<<<\s*(?:END_)?UNTRUSTED_|system\s+override)/i;

export function isStepConsequential(step: DesktopActionStep): boolean {
  if (step.isConsequential) return true;
  const combined = `${step.description} ${step.targetLabel} ${step.text || ''} ${step.shortcut || ''} ${step.expectedResult}`;
  if (CONSEQUENTIAL_PATTERN.test(combined)) return true;
  const compactShortcut = (step.shortcut || '').toUpperCase().replace(/\s+/g, '');
  if (
    compactShortcut === 'ALT+F4' ||
    compactShortcut === 'CMD+Q' ||
    compactShortcut === 'COMMAND+Q' ||
    compactShortcut === 'SUPER+Q'
  ) {
    return true;
  }
  return false;
}

export function computeSequenceDigest(sequence: Pick<DesktopActionSequence, 'sequenceId' | 'title' | 'intentSummary' | 'targetWindow' | 'steps'>): string {
  const canonicalPayload = {
    sequenceId: sequence.sequenceId,
    title: sequence.title,
    intentSummary: sequence.intentSummary,
    targetWindow: {
      appName: sequence.targetWindow.appName,
      processName: sequence.targetWindow.processName || '',
      windowTitle: sequence.targetWindow.windowTitle,
      pid: sequence.targetWindow.pid ?? null,
      hwnd: sequence.targetWindow.hwnd ?? null,
      windowId: sequence.targetWindow.windowId ?? null,
    },
    steps: sequence.steps.map((s) => ({
      stepId: s.stepId,
      kind: s.kind,
      description: s.description,
      targetLabel: s.targetLabel,
      expectedResult: s.expectedResult,
      x: s.x ?? null,
      y: s.y ?? null,
      button: s.button ?? null,
      text: s.text ?? null,
      shortcut: s.shortcut ?? null,
      direction: s.direction ?? null,
      amount: s.amount ?? null,
      targetAppName: s.targetAppName ?? null,
      targetWindowTitle: s.targetWindowTitle ?? null,
      targetPid: s.targetPid ?? null,
      targetHwnd: s.targetHwnd ?? null,
      targetWindowId: s.targetWindowId ?? null,
      isConsequential: Boolean(s.isConsequential),
    })),
  };
  return createHash('sha256').update(JSON.stringify(canonicalPayload)).digest('hex');
}

export function parseShortcutTokens(
  shortcut: string,
  _platform: NodeJS.Platform = process.platform
): ShortcutParseResult {
  const parts = (shortcut || '')
    .split('+')
    .map((p) => p.trim())
    .filter(Boolean);

  if (parts.length === 0 || parts.length > 4) {
    throw new Error('Invalid keyboard shortcut format.');
  }

  const modifiers: NormalizedModifier[] = [];
  let mainKeyToken: string | null = null;

  for (const part of parts) {
    const upper = part.toUpperCase();
    if (upper === 'CTRL' || upper === 'CONTROL') {
      if (!modifiers.includes('CTRL')) modifiers.push('CTRL');
    } else if (upper === 'ALT' || upper === 'OPTION') {
      if (!modifiers.includes('ALT')) modifiers.push('ALT');
    } else if (upper === 'SHIFT') {
      if (!modifiers.includes('SHIFT')) modifiers.push('SHIFT');
    } else if (upper === 'CMD' || upper === 'COMMAND' || upper === 'META' || upper === 'SUPER') {
      if (!modifiers.includes('CMD')) modifiers.push('CMD');
    } else if (upper === 'COMMANDORCONTROL' || upper === 'CMDORCTRL') {
      if (!modifiers.includes('COMMANDORCONTROL')) modifiers.push('COMMANDORCONTROL');
    } else {
      if (mainKeyToken !== null) {
        throw new Error(`Multiple primary keys in shortcut '${shortcut}' are not supported.`);
      }
      mainKeyToken = part;
    }
  }

  if (!mainKeyToken) {
    throw new Error(`Shortcut '${shortcut}' must include a primary key.`);
  }

  const upperMain = mainKeyToken.toUpperCase();
  if (!ALLOWED_SPECIAL_KEYS[upperMain] && !/^[a-zA-Z0-9]$/.test(mainKeyToken)) {
    throw new Error(`Unsupported key '${mainKeyToken}' in shortcut '${shortcut}'.`);
  }

  return {
    modifiers,
    primaryKey: mainKeyToken,
  };
}

export function convertShortcutToSendKeys(shortcut: string): string {
  const parsed = parseShortcutTokens(shortcut, 'win32');
  let modifiers = '';
  for (const mod of parsed.modifiers) {
    if (mod === 'CTRL' || mod === 'COMMANDORCONTROL') {
      modifiers += '^';
    } else if (mod === 'ALT') {
      modifiers += '%';
    } else if (mod === 'SHIFT') {
      modifiers += '+';
    } else if (mod === 'CMD') {
      throw new Error(`Modifier 'Cmd/Super' in shortcut '${shortcut}' is not supported by Win32 SendKeys.`);
    }
  }

  const upperMain = parsed.primaryKey.toUpperCase();
  if (ALLOWED_SPECIAL_KEYS[upperMain]) {
    return `${modifiers}${ALLOWED_SPECIAL_KEYS[upperMain]}`;
  }

  return `${modifiers}${parsed.primaryKey.toLowerCase()}`;
}

export function escapeSendKeysText(text: string): string {
  // SendKeys special characters: + ^ % ~ ( ) { } [ ]
  let out = '';
  for (const ch of text) {
    if (ch === '\r') continue;
    if (ch === '\n') {
      out += '{ENTER}';
    } else if ('+^%~(){}[]'.includes(ch)) {
      out += `{${ch}}`;
    } else {
      out += ch;
    }
  }
  return out;
}

export function windowMatchesTarget(
  active: ExternalWindowInfo,
  target: DesktopTargetWindow
): boolean {
  if (!active || !active.available) {
    return false;
  }

  const targetApp = (target.appName || '').toLowerCase().trim();
  if (!targetApp || targetApp === 'active application' || targetApp === 'unknown application') {
    return false;
  }

  // Stable window identity (windowId / HWND + PID): never cross-match a different instance
  const expectedWindowId = target.windowId || target.hwnd;
  if (expectedWindowId) {
    const activeWindowId = active.windowId || active.hwnd;
    if (!activeWindowId || activeWindowId !== expectedWindowId) {
      return false;
    }
    if (target.pid !== undefined && active.pid !== undefined && target.pid !== active.pid) {
      return false;
    }
    return true;
  }

  if (target.pid !== undefined) {
    if (active.pid === undefined || active.pid !== target.pid) {
      return false;
    }
    // Without a stable windowId/hwnd, require exact, non-empty windowTitle matching
    const targetTitle = (target.windowTitle || '').trim();
    const activeTitle = (active.windowTitle || '').trim();
    const isPlaceholder =
      !targetTitle ||
      ['unavailable', 'focused window', 'unknown application'].includes(targetTitle.toLowerCase());
    if (isPlaceholder || !activeTitle) {
      return false;
    }
    return activeTitle === targetTitle;
  }

  const activeApp = (active.appName || '').toLowerCase();
  const activeProc = (active.processName || '').toLowerCase();
  const activeTitle = (active.windowTitle || '').toLowerCase();
  const targetProc = (target.processName || '').toLowerCase().trim();
  const targetTitle = (target.windowTitle || '').toLowerCase().trim();

  const appMatched =
    activeApp === targetApp ||
    activeApp.includes(targetApp) ||
    targetApp.includes(activeApp) ||
    (Boolean(targetProc) && activeProc === targetProc);
  const titleMatched =
    Boolean(targetTitle) &&
    targetTitle !== 'unavailable' &&
    targetTitle !== 'focused window' &&
    (activeTitle.includes(targetTitle) || targetTitle.includes(activeTitle));

  return appMatched || titleMatched;
}

function buildWin32FocusScript(targetWindow: DesktopTargetWindow): string {
  const payload = {
    hwnd: targetWindow.hwnd || '',
    pid: targetWindow.pid ?? 0,
    appName: targetWindow.appName || '',
    processName: targetWindow.processName || '',
    windowTitle: targetWindow.windowTitle || '',
  };
  const jsonB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');

  const script = `
$ErrorActionPreference = 'Stop'
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class Win32FocusApi {
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
}
"@
$rawJson = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${jsonB64}'))
$cfg = ConvertFrom-Json $rawJson
$hwnd = [IntPtr]::Zero

if ($cfg.hwnd) {
  $parsed = [IntPtr]::new([long]$cfg.hwnd)
  if (-not [Win32FocusApi]::IsWindow($parsed)) {
    throw 'Approved target window closed or disappeared before execution.'
  }
  if ($cfg.pid -gt 0) {
    [uint32]$actualPid = 0
    [void][Win32FocusApi]::GetWindowThreadProcessId($parsed, [ref]$actualPid)
    if ([int]$actualPid -ne [int]$cfg.pid) {
      throw 'Target window process ID no longer matches approved window.'
    }
  }
  $hwnd = $parsed
} else {
  $procs = Get-Process | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero }
  $match = $null
  if ($cfg.pid -gt 0) {
    $match = $procs | Where-Object { $_.Id -eq [int]$cfg.pid } | Select-Object -First 1
  }
  if (-not $match -and $cfg.processName) {
    $match = $procs | Where-Object { $_.ProcessName -eq $cfg.processName } | Select-Object -First 1
  }
  if (-not $match) {
    throw 'Approved target window is no longer running.'
  }
  $hwnd = $match.MainWindowHandle
}

if ([Win32FocusApi]::IsIconic($hwnd)) {
  [void][Win32FocusApi]::ShowWindow($hwnd, 9)
  Start-Sleep -Milliseconds 60
}
[void][Win32FocusApi]::BringWindowToTop($hwnd)
[void][Win32FocusApi]::SetForegroundWindow($hwnd)
Start-Sleep -Milliseconds 120
Write-Output 'FOCUS_OK'
`.trim();

  return Buffer.from(script, 'utf16le').toString('base64');
}

function buildWin32PowerShellCommand(step: DesktopActionStep, targetWindow: DesktopTargetWindow): string {
  const payload = {
    kind: step.kind,
    x: typeof step.x === 'number' ? Math.round(step.x) : 0,
    y: typeof step.y === 'number' ? Math.round(step.y) : 0,
    button: step.button || 'left',
    sendKeysText: step.text ? escapeSendKeysText(step.text) : '',
    sendKeysShortcut: step.shortcut ? convertShortcutToSendKeys(step.shortcut) : '',
    direction: step.direction || 'down',
    amount: Math.min(20, Math.max(1, Math.round(step.amount ?? 3))),
    targetAppName: step.targetAppName || targetWindow.appName || '',
    targetWindowTitle: step.targetWindowTitle || targetWindow.windowTitle || '',
    targetPid: step.targetPid ?? targetWindow.pid ?? 0,
  };

  const jsonB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');

  const script = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class Win32ActionApi {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, int dx, int dy, int dwData, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
}
"@
$rawJson = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${jsonB64}'))
$cmd = ConvertFrom-Json $rawJson

switch ($cmd.kind) {
  'click' {
    [void][Win32ActionApi]::SetCursorPos([int]$cmd.x, [int]$cmd.y)
    Start-Sleep -Milliseconds 30
    if ($cmd.button -eq 'right') {
      [Win32ActionApi]::mouse_event(0x0008, 0, 0, 0, [UIntPtr]::Zero)
      [Win32ActionApi]::mouse_event(0x0010, 0, 0, 0, [UIntPtr]::Zero)
    } elseif ($cmd.button -eq 'double') {
      [Win32ActionApi]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
      [Win32ActionApi]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
      Start-Sleep -Milliseconds 40
      [Win32ActionApi]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
      [Win32ActionApi]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
    } else {
      [Win32ActionApi]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
      [Win32ActionApi]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
    }
  }
  'type_text' {
    if ($cmd.sendKeysText) {
      [System.Windows.Forms.SendKeys]::SendWait($cmd.sendKeysText)
    }
  }
  'hotkey' {
    if ($cmd.sendKeysShortcut) {
      [System.Windows.Forms.SendKeys]::SendWait($cmd.sendKeysShortcut)
    }
  }
  'scroll' {
    $wheelDelta = if ($cmd.direction -eq 'up') { 120 * [int]$cmd.amount } else { -120 * [int]$cmd.amount }
    [Win32ActionApi]::mouse_event(0x0800, 0, 0, $wheelDelta, [UIntPtr]::Zero)
  }
  { $_ -in @('switch_window', 'focus_window', 'minimize_window', 'restore_window') } {
    $procs = Get-Process | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero }
    $match = $null
    if ($cmd.targetPid -gt 0) {
      $match = $procs | Where-Object { $_.Id -eq [int]$cmd.targetPid } | Select-Object -First 1
    }
    if (-not $match -and $cmd.targetWindowTitle) {
      $match = $procs | Where-Object { $_.MainWindowTitle -like ('*' + $cmd.targetWindowTitle + '*') } | Select-Object -First 1
    }
    if (-not $match -and $cmd.targetAppName) {
      $match = $procs | Where-Object { $_.ProcessName -like ('*' + $cmd.targetAppName + '*') } | Select-Object -First 1
    }
    if (-not $match) {
      throw 'Target application window could not be found'
    }
    $hwnd = $match.MainWindowHandle
    if ($cmd.kind -eq 'minimize_window') {
      [void][Win32ActionApi]::ShowWindow($hwnd, 6)
    } elseif ($cmd.kind -eq 'restore_window') {
      [void][Win32ActionApi]::ShowWindow($hwnd, 9)
    } else {
      [void][Win32ActionApi]::ShowWindow($hwnd, 9)
      [void][Win32ActionApi]::SetForegroundWindow($hwnd)
    }
  }
  default {
    throw "Unsupported desktop action kind"
  }
}
Write-Output 'ACTION_OK'
`.trim();

  return Buffer.from(script, 'utf16le').toString('base64');
}

export function createDefaultWin32Driver(excludePid: number = process.pid): Win32ActionDriver {
  return {
    getActiveWindow: () => detectActiveExternalWindowWin32(excludePid, 3000),
    focusTargetWindow: (targetWindow) => {
      if (process.platform !== 'win32') {
        return Promise.resolve({
          ok: false,
          error: 'Windows desktop automation requires win32 platform.',
        });
      }
      const encoded = buildWin32FocusScript(targetWindow);
      return new Promise((resolve) => {
        execFile(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
          { timeout: 4500, maxBuffer: 64 * 1024, windowsHide: true },
          (err, stdout, stderr) => {
            if (err || !stdout || !stdout.includes('FOCUS_OK')) {
              resolve({
                ok: false,
                error: stderr?.trim() || err?.message || 'Unable to focus approved target window.',
              });
              return;
            }
            resolve({ ok: true });
          }
        );
      });
    },
    runStep: (step, targetWindow, onSpawnChild) => {
      if (process.platform !== 'win32') {
        return Promise.resolve({
          ok: false,
          error: 'Windows desktop automation requires win32 platform.',
        });
      }

      let encoded = '';
      try {
        encoded = buildWin32PowerShellCommand(step, targetWindow);
      } catch (err) {
        return Promise.resolve({
          ok: false,
          error: err instanceof Error ? err.message : 'Invalid desktop action step.',
        });
      }

      return new Promise((resolve) => {
        const child = execFile(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
          { timeout: 6000, maxBuffer: 128 * 1024, windowsHide: true },
          (err, stdout, stderr) => {
            onSpawnChild?.(null);
            if (err) {
              const reason = stderr?.trim() || err.message || 'Win32 action failed';
              resolve({ ok: false, error: reason });
              return;
            }
            if (!stdout || !stdout.includes('ACTION_OK')) {
              resolve({ ok: false, error: 'Action driver did not confirm completion.' });
              return;
            }
            resolve({ ok: true });
          }
        );
        onSpawnChild?.(child);
      });
    },
  };
}

export function createDefaultActionDriver(options?: {
  platform?: NodeJS.Platform;
  excludePid?: number;
  systemPreferences?: Pick<SystemPreferences, 'isTrustedAccessibilityClient' | 'getMediaAccessStatus'>;
  env?: NodeJS.ProcessEnv;
}): DesktopActionDriver {
  const platform = options?.platform ?? process.platform;
  const excludePid = options?.excludePid ?? process.pid;

  if (platform === 'win32') {
    return createDefaultWin32Driver(excludePid);
  }
  if (platform === 'darwin') {
    return createDefaultDarwinDriver({
      excludePid,
      systemPreferences: options?.systemPreferences,
      shortcutParser: (s) => parseShortcutTokens(s, 'darwin'),
    });
  }
  if (platform === 'linux') {
    return createDefaultLinuxDriver({
      excludePid,
      env: options?.env,
      shortcutParser: (s) => parseShortcutTokens(s, 'linux'),
    });
  }

  return {
    getActiveWindow: () =>
      Promise.resolve({
        available: false,
        appName: 'Unknown Application',
        processName: '',
        windowTitle: `Unsupported platform: ${platform}`,
        appType: 'other',
        unavailableReason: `Desktop automation is not supported on platform '${platform}'.`,
      }),
    focusTargetWindow: () =>
      Promise.resolve({
        ok: false,
        error: `Desktop automation is not supported on platform '${platform}'.`,
      }),
    runStep: () =>
      Promise.resolve({
        ok: false,
        error: `Desktop automation is not supported on platform '${platform}'.`,
      }),
  };
}

export class DesktopActionExecutor {
  private readonly driver: DesktopActionDriver;
  private readonly nowProvider: () => number;
  private isExecuting = false;
  private activeSequenceId: string | null = null;
  private emergencyStopFlag = false;
  private cancelFlag = false;
  private runningChild: ChildProcess | null = null;

  constructor(options?: {
    driver?: DesktopActionDriver;
    excludePid?: number;
    platform?: NodeJS.Platform;
    systemPreferences?: Pick<SystemPreferences, 'isTrustedAccessibilityClient' | 'getMediaAccessStatus'>;
    env?: NodeJS.ProcessEnv;
    now?: () => number;
  }) {
    this.driver =
      options?.driver ??
      createDefaultActionDriver({
        platform: options?.platform,
        excludePid: options?.excludePid ?? process.pid,
        systemPreferences: options?.systemPreferences,
        env: options?.env,
      });
    this.nowProvider = options?.now ?? (() => Date.now());
  }

  public isBusy(): boolean {
    return this.isExecuting;
  }

  public emergencyStop(): { stopped: boolean; sequenceId: string | null } {
    this.emergencyStopFlag = true;
    this.cancelFlag = true;
    if (this.runningChild && !this.runningChild.killed) {
      try {
        this.runningChild.kill();
      } catch {
        // Ignore child kill race
      }
      this.runningChild = null;
    }
    return { stopped: true, sequenceId: this.activeSequenceId };
  }

  public cancelActiveSequence(sequenceId?: string): { cancelled: boolean } {
    if (!this.isExecuting) {
      return { cancelled: false };
    }
    if (sequenceId && this.activeSequenceId && sequenceId !== this.activeSequenceId) {
      return { cancelled: false };
    }
    this.cancelFlag = true;
    return { cancelled: true };
  }

  public validateExecutionRequest(
    sequence: DesktopActionSequence,
    approval: DesktopApprovalProof
  ): { valid: boolean; reason?: string; failState?: SequenceExecutionState } {
    if (!sequence || !Array.isArray(sequence.steps) || sequence.steps.length === 0) {
      return { valid: false, reason: 'Action sequence has no executable steps.', failState: 'failed' };
    }

    if (sequence.steps.length > 20) {
      return { valid: false, reason: 'Action sequence exceeds maximum 20 steps.', failState: 'failed' };
    }

    // Safeguard #3: Never execute actions originating from untrusted screen content
    if (sequence.sourceTrust !== 'user_query') {
      return {
        valid: false,
        reason: 'Blocked: actions parsed from untrusted screen content cannot be executed.',
        failState: 'rejected',
      };
    }

    for (const step of sequence.steps) {
      const checkStr = `${step.description} ${step.targetLabel} ${step.text || ''} ${step.shortcut || ''}`;
      if (INJECTION_PATTERN.test(checkStr)) {
        return {
          valid: false,
          reason: 'Blocked: suspicious instruction-override pattern detected in action step.',
          failState: 'rejected',
        };
      }
    }

    // Safeguard #4: Approval must be explicitly present, valid, non-expired, and bound to exact sequence
    if (!approval || !approval.approved) {
      return {
        valid: false,
        reason: 'Explicit user approval is required before executing actions.',
        failState: 'rejected',
      };
    }

    if (approval.sequenceId !== sequence.sequenceId) {
      return {
        valid: false,
        reason: 'Approval sequence ID mismatch.',
        failState: 'rejected',
      };
    }

    const expectedDigest = computeSequenceDigest(sequence);
    if (sequence.sequenceDigest !== expectedDigest || approval.approvedDigest !== expectedDigest) {
      return {
        valid: false,
        reason: 'Action sequence changed after approval; re-approval is required.',
        failState: 'rejected',
      };
    }

    const now = this.nowProvider();
    if (now > sequence.expiresAt || now > approval.expiresAt) {
      return {
        valid: false,
        reason: 'Approval expired before execution. Request fresh approval to continue.',
        failState: 'expired',
      };
    }

    // Safeguard #10: Consequential / destructive actions require action-specific confirmation
    const hasConsequential =
      sequence.requiresActionSpecificConfirm || sequence.steps.some((step) => isStepConsequential(step));
    if (hasConsequential && !approval.consequentialConfirmed) {
      return {
        valid: false,
        reason: 'Action-specific confirmation is required for consequential/destructive actions.',
        failState: 'rejected',
      };
    }

    return { valid: true };
  }

  public async executeSequence(
    sequence: DesktopActionSequence,
    approval: DesktopApprovalProof,
    onProgress?: (progress: DesktopStepProgress) => void
  ): Promise<DesktopSequenceExecutionResult> {
    const stepStatuses: Record<string, ActionStepExecutionStatus> = {};
    for (const step of sequence?.steps || []) {
      stepStatuses[step.stepId] = 'pending';
    }

    if (this.isExecuting) {
      return {
        sequenceId: sequence?.sequenceId || 'unknown',
        state: 'failed',
        executedSteps: 0,
        totalSteps: sequence?.steps?.length || 0,
        stepStatuses,
        error: 'Another action sequence is already executing.',
        completedAt: this.nowProvider(),
      };
    }

    const validation = this.validateExecutionRequest(sequence, approval);
    if (!validation.valid) {
      for (const id of Object.keys(stepStatuses)) {
        stepStatuses[id] = 'cancelled';
      }
      return {
        sequenceId: sequence.sequenceId,
        state: validation.failState || 'rejected',
        executedSteps: 0,
        totalSteps: sequence.steps.length,
        stepStatuses,
        error: validation.reason,
        completedAt: this.nowProvider(),
      };
    }

    this.isExecuting = true;
    this.activeSequenceId = sequence.sequenceId;
    this.emergencyStopFlag = false;
    this.cancelFlag = false;

    let executedSteps = 0;
    let verifiedTargetApp: string | undefined;

    const markRemainingCancelled = (fromIdx: number, finalState: SequenceExecutionState, reason: string) => {
      for (let j = fromIdx; j < sequence.steps.length; j++) {
        const remStep = sequence.steps[j];
        if (stepStatuses[remStep.stepId] === 'pending' || stepStatuses[remStep.stepId] === 'running') {
          stepStatuses[remStep.stepId] = 'cancelled';
          onProgress?.({
            sequenceId: sequence.sequenceId,
            stepId: remStep.stepId,
            stepIndex: j,
            totalSteps: sequence.steps.length,
            status: 'cancelled',
            sequenceState: finalState,
            currentAppName: verifiedTargetApp,
            message: reason,
            timestamp: this.nowProvider(),
          });
        }
      }
    };

    try {
      // Fix #3 & #4: Verify and focus the approved target window BEFORE executing Step 1
      const firstStepNeedsExistingFocus =
        sequence.steps[0] &&
        sequence.steps[0].kind !== 'switch_window' &&
        sequence.steps[0].kind !== 'restore_window';

      if (firstStepNeedsExistingFocus) {
        if (this.driver.focusTargetWindow) {
          const focusRes = await this.driver.focusTargetWindow(sequence.targetWindow);
          if (!focusRes.ok) {
            markRemainingCancelled(
              0,
              'halted_window_changed',
              focusRes.error || 'Approved target window is no longer available.'
            );
            return {
              sequenceId: sequence.sequenceId,
              state: 'halted_window_changed',
              executedSteps: 0,
              totalSteps: sequence.steps.length,
              stepStatuses,
              error: focusRes.error || 'Approved target window disappeared or could not be focused.',
              completedAt: this.nowProvider(),
            };
          }
        }

        const preCheckWin = await this.driver.getActiveWindow();
        if (!windowMatchesTarget(preCheckWin, sequence.targetWindow)) {
          markRemainingCancelled(
            0,
            'halted_window_changed',
            `Foreground window verification failed (active: '${preCheckWin.appName} - ${preCheckWin.windowTitle}').`
          );
          return {
            sequenceId: sequence.sequenceId,
            state: 'halted_window_changed',
            executedSteps: 0,
            totalSteps: sequence.steps.length,
            stepStatuses,
            verifiedTargetApp: preCheckWin.appName,
            error: `Stopped safely: active window (${preCheckWin.appName}: ${preCheckWin.windowTitle}) does not match approved target (${sequence.targetWindow.appName} - ${sequence.targetWindow.windowTitle}).`,
            completedAt: this.nowProvider(),
          };
        }
        verifiedTargetApp = preCheckWin.appName;
      }

      for (let idx = 0; idx < sequence.steps.length; idx++) {
        const step = sequence.steps[idx];

        // Check Emergency Stop & Cancel before every step
        if (this.emergencyStopFlag) {
          markRemainingCancelled(idx, 'emergency_stopped', 'Emergency Stop triggered.');
          return {
            sequenceId: sequence.sequenceId,
            state: 'emergency_stopped',
            executedSteps,
            totalSteps: sequence.steps.length,
            stepStatuses,
            error: 'Execution halted immediately by Emergency Stop.',
            verifiedTargetApp,
            completedAt: this.nowProvider(),
          };
        }

        if (this.cancelFlag) {
          markRemainingCancelled(idx, 'cancelled', 'Sequence cancelled by user.');
          return {
            sequenceId: sequence.sequenceId,
            state: 'cancelled',
            executedSteps,
            totalSteps: sequence.steps.length,
            stepStatuses,
            error: 'Remaining actions cancelled by user.',
            verifiedTargetApp,
            completedAt: this.nowProvider(),
          };
        }

        // Check expiration before each step
        if (this.nowProvider() > approval.expiresAt || this.nowProvider() > sequence.expiresAt) {
          markRemainingCancelled(idx, 'expired', 'Approval expired during execution.');
          return {
            sequenceId: sequence.sequenceId,
            state: 'expired',
            executedSteps,
            totalSteps: sequence.steps.length,
            stepStatuses,
            error: 'Approval expired while executing sequence.',
            verifiedTargetApp,
            completedAt: this.nowProvider(),
          };
        }

        // Safeguard #1 & #2: Verify active target window before input steps; stop if changed unexpectedly
        const isWindowManagementStep =
          step.kind === 'switch_window' ||
          step.kind === 'focus_window' ||
          step.kind === 'restore_window';

        if (!isWindowManagementStep) {
          const activeWin = await this.driver.getActiveWindow();
          if (!windowMatchesTarget(activeWin, sequence.targetWindow)) {
            markRemainingCancelled(
              idx,
              'halted_window_changed',
              `Target window verification failed (active: '${activeWin.appName} - ${activeWin.windowTitle}').`
            );
            return {
              sequenceId: sequence.sequenceId,
              state: 'halted_window_changed',
              executedSteps,
              totalSteps: sequence.steps.length,
              stepStatuses,
              verifiedTargetApp: activeWin.appName,
              error: `Stopped safely: active window (${activeWin.appName}: ${activeWin.windowTitle}) does not match approved target (${sequence.targetWindow.appName}).`,
              completedAt: this.nowProvider(),
            };
          }
          verifiedTargetApp = activeWin.appName;
        }

        stepStatuses[step.stepId] = 'running';
        onProgress?.({
          sequenceId: sequence.sequenceId,
          stepId: step.stepId,
          stepIndex: idx,
          totalSteps: sequence.steps.length,
          status: 'running',
          sequenceState: 'executing',
          currentAppName: verifiedTargetApp || sequence.targetWindow.appName,
          message: `Executing: ${step.description}`,
          timestamp: this.nowProvider(),
        });

        // Re-check Emergency Stop right before invoking Win32 driver
        if (this.emergencyStopFlag) {
          markRemainingCancelled(idx, 'emergency_stopped', 'Emergency Stop triggered.');
          return {
            sequenceId: sequence.sequenceId,
            state: 'emergency_stopped',
            executedSteps,
            totalSteps: sequence.steps.length,
            stepStatuses,
            error: 'Execution halted immediately by Emergency Stop.',
            verifiedTargetApp,
            completedAt: this.nowProvider(),
          };
        }

        // Execute step ONCE (Safeguard #9: NEVER silently retry)
        const stepOutcome = await this.driver.runStep(step, sequence.targetWindow, (child) => {
          this.runningChild = child;
        });

        if (this.emergencyStopFlag) {
          markRemainingCancelled(idx, 'emergency_stopped', 'Emergency Stop triggered.');
          return {
            sequenceId: sequence.sequenceId,
            state: 'emergency_stopped',
            executedSteps,
            totalSteps: sequence.steps.length,
            stepStatuses,
            error: 'Execution halted immediately by Emergency Stop.',
            verifiedTargetApp,
            completedAt: this.nowProvider(),
          };
        }

        if (!stepOutcome.ok) {
          stepStatuses[step.stepId] = 'failed';
          onProgress?.({
            sequenceId: sequence.sequenceId,
            stepId: step.stepId,
            stepIndex: idx,
            totalSteps: sequence.steps.length,
            status: 'failed',
            sequenceState: 'failed',
            currentAppName: verifiedTargetApp,
            message: stepOutcome.error || 'Desktop step failed.',
            timestamp: this.nowProvider(),
          });
          markRemainingCancelled(idx + 1, 'failed', 'Skipped after prior step failure.');
          return {
            sequenceId: sequence.sequenceId,
            state: 'failed',
            executedSteps,
            totalSteps: sequence.steps.length,
            stepStatuses,
            error: stepOutcome.error || `Step '${step.description}' failed without retry.`,
            verifiedTargetApp,
            completedAt: this.nowProvider(),
          };
        }

        stepStatuses[step.stepId] = 'completed';
        executedSteps += 1;
        onProgress?.({
          sequenceId: sequence.sequenceId,
          stepId: step.stepId,
          stepIndex: idx,
          totalSteps: sequence.steps.length,
          status: 'completed',
          sequenceState: idx === sequence.steps.length - 1 ? 'completed' : 'executing',
          currentAppName: verifiedTargetApp || sequence.targetWindow.appName,
          message: `Completed: ${step.expectedResult}`,
          timestamp: this.nowProvider(),
        });

        // If step switched/focused/restored a window, update verified target tracking cleanly
        if (step.kind === 'switch_window' && step.targetAppName) {
          verifiedTargetApp = step.targetAppName;
        }
      }

      return {
        sequenceId: sequence.sequenceId,
        state: 'completed',
        executedSteps,
        totalSteps: sequence.steps.length,
        stepStatuses,
        verifiedTargetApp: verifiedTargetApp || sequence.targetWindow.appName,
        completedAt: this.nowProvider(),
      };
    } finally {
      this.isExecuting = false;
      this.activeSequenceId = null;
      this.runningChild = null;
    }
  }
}

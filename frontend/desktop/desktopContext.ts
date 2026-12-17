import { execFile } from 'child_process';
import {
  detectWindowsLinux,
  detectWindowsMac,
  RawWindowCandidate,
  WindowDetectorDeps,
} from './platform/windowDetector';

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

const OWN_WINDOW_TITLE_PREFIX = 'AcademiaAI // Emerald Vortex';

const IGNORED_PROCESS_NAMES = new Set([
  'shellexperiencehost',
  'startmenuexperiencehost',
  'searchhost',
  'applicationframehost',
  'textinputhost',
  'lockapp',
]);

const IGNORED_TITLES = new Set([
  'Program Manager',
  'Windows Input Experience',
  'Setup',
  '',
]);

const FRIENDLY_PROCESS_MAP: Record<string, string> = {
  code: 'Visual Studio Code',
  'code - insiders': 'Visual Studio Code Insiders',
  cursor: 'Cursor',
  pycharm64: 'PyCharm',
  pycharm: 'PyCharm',
  idea64: 'IntelliJ IDEA',
  idea: 'IntelliJ IDEA',
  devenv: 'Visual Studio',
  chrome: 'Google Chrome',
  'google chrome': 'Google Chrome',
  msedge: 'Microsoft Edge',
  'microsoft edge': 'Microsoft Edge',
  firefox: 'Mozilla Firefox',
  brave: 'Brave Browser',
  'brave browser': 'Brave Browser',
  safari: 'Safari',
  winword: 'Microsoft Word',
  'microsoft word': 'Microsoft Word',
  excel: 'Microsoft Excel',
  'microsoft excel': 'Microsoft Excel',
  powerpnt: 'Microsoft PowerPoint',
  explorer: 'File Explorer',
  finder: 'Finder',
  nautilus: 'Files',
  dolphin: 'Dolphin',
  windowsterminal: 'Windows Terminal',
  powershell: 'PowerShell',
  pwsh: 'PowerShell',
  cmd: 'Command Prompt',
  terminal: 'Terminal',
  iterm2: 'iTerm2',
  'gnome-terminal': 'GNOME Terminal',
  'gnome-terminal-server': 'GNOME Terminal',
  konsole: 'Konsole',
  kitty: 'Kitty',
  notepad: 'Notepad',
  'notepad++': 'Notepad++',
  textedit: 'TextEdit',
  notes: 'Notes',
  preview: 'Preview',
  gedit: 'Text Editor (gedit)',
  'gnome-text-editor': 'Text Editor',
  kate: 'Kate',
};

export function classifyAppType(processName: string, windowTitle: string): ExternalAppType {
  const proc = (processName || '').toLowerCase().trim();
  const title = (windowTitle || '').toLowerCase();

  if (
    [
      'code',
      'code - insiders',
      'cursor',
      'pycharm64',
      'pycharm',
      'idea64',
      'idea',
      'devenv',
      'notepad++',
      'sublime_text',
      'xcode',
    ].includes(proc) ||
    title.includes('visual studio code') ||
    title.includes('.py') ||
    title.includes('.ts')
  ) {
    return 'ide';
  }

  if (
    ['chrome', 'google chrome', 'msedge', 'microsoft edge', 'firefox', 'brave', 'brave browser', 'opera', 'arc', 'safari'].includes(
      proc
    )
  ) {
    return 'browser';
  }

  if (
    [
      'windowsterminal',
      'wt',
      'powershell',
      'pwsh',
      'cmd',
      'mintty',
      'alacritty',
      'wezterm',
      'terminal',
      'iterm2',
      'gnome-terminal',
      'gnome-terminal-server',
      'konsole',
      'kitty',
    ].includes(proc)
  ) {
    return 'terminal';
  }

  if (
    [
      'winword',
      'microsoft word',
      'excel',
      'microsoft excel',
      'powerpnt',
      'acrord32',
      'acrobat',
      'obsidian',
      'notion',
      'notepad',
      'textedit',
      'notes',
      'preview',
      'gedit',
      'gnome-text-editor',
      'kate',
    ].includes(proc)
  ) {
    return 'document';
  }

  return 'other';
}

export function resolveFriendlyAppName(processName: string, windowTitle: string): string {
  const cleanProc = (processName || '').trim();
  if (!cleanProc) {
    return 'Unknown Application';
  }
  const mapped = FRIENDLY_PROCESS_MAP[cleanProc.toLowerCase()];
  if (mapped) return mapped;
  if (windowTitle.toLowerCase().includes('visual studio code')) {
    return 'Visual Studio Code';
  }
  return cleanProc;
}

export function unavailableWindowFallback(reason = 'Unavailable'): ExternalWindowInfo {
  return {
    available: false,
    appName: 'Unknown Application',
    processName: '',
    windowTitle: reason,
    appType: 'other',
    unavailableReason: reason,
  };
}

const APP_ALIAS_PROCESSES: Record<string, string[]> = {
  notepad: ['notepad'],
  'notepad.exe': ['notepad'],
  textedit: ['textedit'],
  'text edit': ['textedit'],
  notes: ['notes'],
  gedit: ['gedit', 'gnome-text-editor'],
  'text editor': ['gedit', 'gnome-text-editor', 'kate', 'textedit'],
  kate: ['kate'],
  vscode: ['code', 'code - insiders'],
  'vs code': ['code', 'code - insiders'],
  'visual studio code': ['code', 'code - insiders'],
  cursor: ['cursor'],
  chrome: ['chrome', 'google chrome'],
  'google chrome': ['chrome', 'google chrome'],
  edge: ['msedge', 'microsoft edge'],
  'microsoft edge': ['msedge', 'microsoft edge'],
  firefox: ['firefox'],
  safari: ['safari'],
  word: ['winword', 'microsoft word'],
  'microsoft word': ['winword', 'microsoft word'],
  excel: ['excel', 'microsoft excel'],
  powerpoint: ['powerpnt', 'microsoft powerpoint'],
  explorer: ['explorer'],
  'file explorer': ['explorer'],
  finder: ['finder'],
  files: ['nautilus', 'dolphin', 'explorer', 'finder'],
  nautilus: ['nautilus'],
  dolphin: ['dolphin'],
  terminal: [
    'windowsterminal',
    'wt',
    'powershell',
    'pwsh',
    'cmd',
    'terminal',
    'iterm2',
    'gnome-terminal',
    'gnome-terminal-server',
    'konsole',
    'kitty',
    'alacritty',
  ],
  'windows terminal': ['windowsterminal', 'wt'],
  iterm: ['iterm2'],
  iterm2: ['iterm2'],
  konsole: ['konsole'],
  'gnome terminal': ['gnome-terminal', 'gnome-terminal-server'],
  powershell: ['powershell', 'pwsh'],
  cmd: ['cmd'],
};

export function normalizeRawCandidates(
  list: RawWindowCandidate[],
  excludePid: number,
  options?: { includeMinimized?: boolean; ownTitlePrefix?: string }
): ExternalWindowInfo[] {
  const ownTitlePrefix = options?.ownTitlePrefix ?? OWN_WINDOW_TITLE_PREFIX;
  const includeMinimized = Boolean(options?.includeMinimized);
  const out: ExternalWindowInfo[] = [];

  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const pid = typeof item.pid === 'number' ? item.pid : undefined;
    const hwnd = typeof item.hwnd === 'string' && item.hwnd.trim() ? item.hwnd.trim() : undefined;
    const windowId =
      typeof item.windowId === 'string' && item.windowId.trim()
        ? item.windowId.trim()
        : hwnd;
    const bundleId =
      typeof item.bundleId === 'string' && item.bundleId.trim() ? item.bundleId.trim() : undefined;
    const proc = typeof item.processName === 'string' ? item.processName.trim() : '';
    const title = typeof item.title === 'string' ? item.title.trim() : '';

    if (pid !== undefined && pid === excludePid) continue;
    if (title.startsWith(ownTitlePrefix)) continue;
    if (IGNORED_TITLES.has(title)) continue;
    if (proc && IGNORED_PROCESS_NAMES.has(proc.toLowerCase())) continue;
    if (!includeMinimized && item.isMinimized) continue;
    if (!proc && !title) continue;

    const appName = resolveFriendlyAppName(proc, title);
    const appType = classifyAppType(proc, title);
    const bounds =
      typeof item.x === 'number' &&
      typeof item.y === 'number' &&
      typeof item.width === 'number' &&
      typeof item.height === 'number' &&
      item.width > 0 &&
      item.height > 0
        ? { x: item.x, y: item.y, width: item.width, height: item.height }
        : undefined;

    out.push({
      available: true,
      appName,
      processName: proc,
      windowTitle: title || appName,
      appType,
      pid,
      hwnd,
      windowId,
      bundleId,
      bounds,
    });
  }

  return out;
}

export function parseWindowListCandidates(
  rawJson: string,
  excludePid: number,
  options?: { includeMinimized?: boolean; ownTitlePrefix?: string }
): ExternalWindowInfo[] {
  if (!rawJson || !rawJson.trim()) {
    return [];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson.trim());
  } catch {
    return [];
  }

  const list: RawWindowCandidate[] = Array.isArray(parsed)
    ? (parsed as RawWindowCandidate[])
    : [parsed as RawWindowCandidate];

  return normalizeRawCandidates(list, excludePid, options);
}

export function parseActiveWindowCandidates(
  rawJson: string,
  excludePid: number,
  ownTitlePrefix: string = OWN_WINDOW_TITLE_PREFIX
): ExternalWindowInfo {
  const candidates = parseWindowListCandidates(rawJson, excludePid, {
    includeMinimized: false,
    ownTitlePrefix,
  });
  return candidates[0] ?? unavailableWindowFallback();
}

export function matchWindowsByAppQuery(
  windows: ExternalWindowInfo[],
  appQuery: string
): ExternalWindowInfo[] {
  const cleanQuery = (appQuery || '')
    .trim()
    .toLowerCase()
    .replace(/\.(exe|app)$/i, '');
  if (!cleanQuery) return [];

  const aliasProcs = APP_ALIAS_PROCESSES[cleanQuery] || APP_ALIAS_PROCESSES[`${cleanQuery}.exe`];

  return windows.filter((win) => {
    if (!win.available) return false;
    const proc = (win.processName || '').toLowerCase().replace(/\.(exe|app)$/i, '');
    const app = (win.appName || '').toLowerCase();
    const title = (win.windowTitle || '').toLowerCase();

    if (aliasProcs && aliasProcs.some((alias) => proc === alias)) {
      return true;
    }
    return proc === cleanQuery || proc.includes(cleanQuery) || app.includes(cleanQuery) || title.includes(cleanQuery);
  });
}

function buildEnumWindowsScript(includeMinimized: boolean): string {
  const minGuard = includeMinimized ? '' : 'if ([Win32WindowFinder]::IsIconic($hWnd)) { return $true }';
  const script = `
$ErrorActionPreference = 'SilentlyContinue'
Add-Type @"
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public class Win32WindowFinder {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int maxCount);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern long GetWindowLong(IntPtr hWnd, int nIndex);
}
"@
$fgHwnd = [Win32WindowFinder]::GetForegroundWindow()
$results = New-Object System.Collections.Generic.List[object]
$callback = [Win32WindowFinder+EnumWindowsProc]{
  param($hWnd, $lParam)
  if (-not [Win32WindowFinder]::IsWindowVisible($hWnd)) { return $true }
  $isMin = [Win32WindowFinder]::IsIconic($hWnd)
  ${minGuard}
  $len = [Win32WindowFinder]::GetWindowTextLength($hWnd)
  if ($len -le 0) { return $true }
  $sb = New-Object System.Text.StringBuilder ($len + 1)
  [void][Win32WindowFinder]::GetWindowText($hWnd, $sb, $sb.Capacity)
  $title = $sb.ToString().Trim()
  if (-not $title) { return $true }
  $exStyle = [Win32WindowFinder]::GetWindowLong($hWnd, -20)
  if (($exStyle -band 0x00000080) -ne 0) { return $true }
  [uint32]$procId = 0
  [void][Win32WindowFinder]::GetWindowThreadProcessId($hWnd, [ref]$procId)
  $rect = New-Object Win32WindowFinder+RECT
  [void][Win32WindowFinder]::GetWindowRect($hWnd, [ref]$rect)
  $w = $rect.Right - $rect.Left
  $h = $rect.Bottom - $rect.Top
  if (-not $isMin -and ($w -lt 80 -or $h -lt 80)) { return $true }
  $proc = Get-Process -Id $procId -ErrorAction SilentlyContinue
  $pname = if ($proc) { $proc.ProcessName } else { '' }
  $results.Add([PSCustomObject]@{
    pid = [int]$procId
    hwnd = [string]$hWnd.ToInt64()
    processName = $pname
    title = $title
    isForeground = ($hWnd -eq $fgHwnd)
    isMinimized = [bool]$isMin
    x = $rect.Left
    y = $rect.Top
    width = $w
    height = $h
  })
  if ($results.Count -ge 25) { return $false }
  return $true
}
[void][Win32WindowFinder]::EnumWindows($callback, [IntPtr]::Zero)
if ($results.Count -eq 0) {
  Get-Process | Where-Object { $_.MainWindowTitle } | Select-Object -First 12 | ForEach-Object {
    $hInt = $_.MainWindowHandle.ToInt64()
    $results.Add([PSCustomObject]@{
      pid = [int]$_.Id
      hwnd = [string]$hInt
      processName = $_.ProcessName
      title = $_.MainWindowTitle
      isForeground = ($hInt -eq $fgHwnd.ToInt64())
      isMinimized = $false
      x = 0; y = 0; width = 0; height = 0
    })
  }
}
$results | ConvertTo-Json -Compress
`.trim();
  return Buffer.from(script, 'utf16le').toString('base64');
}

const WIN32_ENUM_VISIBLE_ENCODED = buildEnumWindowsScript(false);
const WIN32_ENUM_ALL_ENCODED = buildEnumWindowsScript(true);

export function detectActiveExternalWindowWin32(
  excludePid: number = process.pid,
  timeoutMs: number = 3500
): Promise<ExternalWindowInfo> {
  if (process.platform !== 'win32') {
    return Promise.resolve(unavailableWindowFallback('Non-Windows host'));
  }

  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', WIN32_ENUM_VISIBLE_ENCODED],
      { timeout: timeoutMs, maxBuffer: 256 * 1024, windowsHide: true },
      (err, stdout) => {
        if (err || !stdout) {
          resolve(unavailableWindowFallback());
          return;
        }
        resolve(parseActiveWindowCandidates(stdout, excludePid));
      }
    );
  });
}

export function findMatchingWindowsWin32(
  appQuery: string,
  excludePid: number = process.pid,
  timeoutMs: number = 3500
): Promise<ExternalWindowInfo[]> {
  if (process.platform !== 'win32') {
    return Promise.resolve([]);
  }

  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', WIN32_ENUM_ALL_ENCODED],
      { timeout: timeoutMs, maxBuffer: 256 * 1024, windowsHide: true },
      (err, stdout) => {
        if (err || !stdout) {
          resolve([]);
          return;
        }
        const all = parseWindowListCandidates(stdout, excludePid, { includeMinimized: true });
        resolve(matchWindowsByAppQuery(all, appQuery));
      }
    );
  });
}

export interface PlatformWindowQueryOptions extends WindowDetectorDeps {
  platform?: NodeJS.Platform;
  excludePid?: number;
}

export interface TargetWindowSearchResult {
  windows: ExternalWindowInfo[];
  unavailableReason?: string;
}

export async function detectActiveExternalWindow(
  options: PlatformWindowQueryOptions = {}
): Promise<ExternalWindowInfo> {
  const platform = options.platform ?? process.platform;
  const excludePid = options.excludePid ?? process.pid;
  const timeoutMs = options.timeoutMs ?? 3500;

  if (platform === 'win32') {
    return detectActiveExternalWindowWin32(excludePid, timeoutMs);
  }

  if (platform === 'darwin') {
    const res = await detectWindowsMac(false, { ...options, timeoutMs });
    if (res.unavailableReason) {
      return unavailableWindowFallback(res.unavailableReason);
    }
    const normalized = normalizeRawCandidates(res.candidates, excludePid, { includeMinimized: false });
    return normalized[0] ?? unavailableWindowFallback();
  }

  if (platform === 'linux') {
    const res = await detectWindowsLinux(false, { ...options, timeoutMs });
    if (res.unavailableReason) {
      return unavailableWindowFallback(res.unavailableReason);
    }
    const normalized = normalizeRawCandidates(res.candidates, excludePid, { includeMinimized: false });
    return normalized[0] ?? unavailableWindowFallback();
  }

  return unavailableWindowFallback(`Unsupported desktop platform: ${platform}`);
}

export async function findMatchingWindowsWithStatus(
  appQuery: string,
  options: PlatformWindowQueryOptions = {}
): Promise<TargetWindowSearchResult> {
  const platform = options.platform ?? process.platform;
  const excludePid = options.excludePid ?? process.pid;
  const timeoutMs = options.timeoutMs ?? 3500;

  if (platform === 'win32') {
    const windows = await findMatchingWindowsWin32(appQuery, excludePid, timeoutMs);
    return { windows };
  }

  if (platform === 'darwin') {
    const res = await detectWindowsMac(true, { ...options, timeoutMs });
    if (res.unavailableReason) {
      return { windows: [], unavailableReason: res.unavailableReason };
    }
    const normalized = normalizeRawCandidates(res.candidates, excludePid, { includeMinimized: true });
    return { windows: matchWindowsByAppQuery(normalized, appQuery) };
  }

  if (platform === 'linux') {
    const res = await detectWindowsLinux(true, { ...options, timeoutMs });
    if (res.unavailableReason) {
      return { windows: [], unavailableReason: res.unavailableReason };
    }
    const normalized = normalizeRawCandidates(res.candidates, excludePid, { includeMinimized: true });
    return { windows: matchWindowsByAppQuery(normalized, appQuery) };
  }

  return {
    windows: [],
    unavailableReason: `Window matching is not supported on platform: ${platform}`,
  };
}

export async function findMatchingWindows(
  appQuery: string,
  excludePid: number = process.pid,
  options: Omit<PlatformWindowQueryOptions, 'excludePid'> = {}
): Promise<ExternalWindowInfo[]> {
  const res = await findMatchingWindowsWithStatus(appQuery, { ...options, excludePid });
  return res.windows;
}

export class DesktopWindowContextManager {
  private consentGranted = false;
  private lastExternalWindow: ExternalWindowInfo | null = null;

  constructor(
    private readonly deps: {
      detectWindow?: (excludePid?: number) => Promise<ExternalWindowInfo>;
      defaultConsent?: boolean;
      excludePid?: number;
    }
  ) {
    this.consentGranted = Boolean(deps.defaultConsent);
  }

  public isConsentGranted(): boolean {
    return this.consentGranted;
  }

  public setConsent(enabled: boolean): { enabled: boolean } {
    this.consentGranted = enabled;
    if (!enabled) this.lastExternalWindow = null;
    return { enabled };
  }

  public async getActiveExternalWindow(): Promise<ExternalWindowInfo> {
    if (!this.consentGranted) return unavailableWindowFallback('Screen Context is OFF');
    const detector =
      this.deps.detectWindow ??
      ((pid?: number) => detectActiveExternalWindow({ excludePid: pid }));
    const info = await detector(this.deps.excludePid ?? process.pid);
    if (info.available) {
      this.lastExternalWindow = info;
      return info;
    }
    if (info.unavailableReason) {
      this.lastExternalWindow = null;
      return info;
    }
    return this.lastExternalWindow ?? info;
  }
}

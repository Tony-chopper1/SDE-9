import { execFile } from 'child_process';
import type { SystemPreferences } from 'electron';

export type LinuxDisplayServer = 'x11' | 'wayland' | 'unknown';

export interface RawWindowCandidate {
  pid?: number;
  hwnd?: string;
  windowId?: string;
  bundleId?: string;
  processName?: string;
  title?: string;
  isForeground?: boolean;
  isMinimized?: boolean;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
}

export interface PlatformDetectionOutcome {
  candidates: RawWindowCandidate[];
  unavailableReason?: string;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
}

export type ExecFileRunner = (
  file: string,
  args: string[],
  options: { timeout: number; maxBuffer: number }
) => Promise<ExecResult>;

export interface WindowDetectorDeps {
  env?: NodeJS.ProcessEnv;
  execFileFn?: ExecFileRunner;
  systemPreferences?: Pick<SystemPreferences, 'isTrustedAccessibilityClient' | 'getMediaAccessStatus'>;
  timeoutMs?: number;
}

const defaultExecFileRunner: ExecFileRunner = (file, args, options) => {
  return new Promise((resolve, reject) => {
    execFile(file, args, options, (err, stdout, stderr) => {
      if (err) {
        const enriched = err as Error & { stderr?: string; stdout?: string };
        enriched.stderr = typeof stderr === 'string' ? stderr : '';
        enriched.stdout = typeof stdout === 'string' ? stdout : '';
        reject(enriched);
        return;
      }
      resolve({
        stdout: typeof stdout === 'string' ? stdout : '',
        stderr: typeof stderr === 'string' ? stderr : '',
      });
    });
  });
};

export function detectLinuxDisplayServer(env: NodeJS.ProcessEnv = process.env): LinuxDisplayServer {
  const sessionType = (env.XDG_SESSION_TYPE || '').trim().toLowerCase();
  if (sessionType === 'wayland' || Boolean(env.WAYLAND_DISPLAY)) {
    return 'wayland';
  }
  if (sessionType === 'x11' || Boolean(env.DISPLAY)) {
    return 'x11';
  }
  return 'unknown';
}

export interface MacPermissionCheckResult {
  accessibilityGranted: boolean;
  screenStatus: string;
  reason?: string;
}

export function inspectMacPermissions(
  sysPrefs?: Pick<SystemPreferences, 'isTrustedAccessibilityClient' | 'getMediaAccessStatus'>
): MacPermissionCheckResult {
  if (!sysPrefs) {
    return {
      accessibilityGranted: false,
      screenStatus: 'unknown',
      reason: 'macOS systemPreferences API is unavailable for window detection.',
    };
  }

  let accessibilityGranted = false;
  let screenStatus = 'unknown';

  try {
    accessibilityGranted = Boolean(sysPrefs.isTrustedAccessibilityClient(false));
  } catch {
    accessibilityGranted = false;
  }

  try {
    screenStatus = String(sysPrefs.getMediaAccessStatus('screen') || 'unknown');
  } catch {
    screenStatus = 'unknown';
  }

  if (!accessibilityGranted) {
    return {
      accessibilityGranted: false,
      screenStatus,
      reason:
        'macOS Accessibility permission is required for window detection. Grant access in System Settings -> Privacy & Security -> Accessibility.',
    };
  }

  return {
    accessibilityGranted: true,
    screenStatus,
  };
}

// Static JXA script: zero interpolated runtime values or untrusted strings.
// Never uses mutable window array index as a stable windowId; only records AXWindowNumber if genuine.
const MAC_JXA_WINDOW_LIST_SCRIPT = `
ObjC.import('Foundation');
var se = Application('System Events');
var procs = se.applicationProcesses.whose({ backgroundOnly: false })();
var out = [];
for (var i = 0; i < procs.length && out.length < 30; i++) {
  var proc = procs[i];
  var pname = '';
  var bundleId = '';
  var pid = 0;
  var isFront = false;
  try { pname = String(proc.name() || ''); } catch (e) {}
  try { bundleId = String(proc.bundleIdentifier() || ''); } catch (e) {}
  try { pid = Number(proc.unixId() || 0); } catch (e) {}
  try { isFront = Boolean(proc.frontmost()); } catch (e) {}
  var wins = [];
  try { wins = proc.windows(); } catch (e) { wins = []; }
  for (var j = 0; j < wins.length && out.length < 30; j++) {
    var win = wins[j];
    var title = '';
    var winId = undefined;
    var pos = [0, 0];
    var size = [0, 0];
    var isMin = false;
    try { title = String(win.name() || ''); } catch (e) {}
    try {
      var axNum = win.attributes.byName('AXWindowNumber').value();
      if (typeof axNum === 'number' && axNum > 0) {
        winId = String(axNum);
      }
    } catch (e) {}
    try { pos = win.position(); } catch (e) {}
    try { size = win.size(); } catch (e) {}
    try {
      var minAttr = win.attributes.byName('AXMinimized').value();
      isMin = Boolean(minAttr);
    } catch (e) {}
    var item = {
      pid: pid,
      bundleId: bundleId,
      processName: pname,
      title: title,
      isForeground: isFront && j === 0,
      isMinimized: isMin,
      x: Number(pos[0] || 0),
      y: Number(pos[1] || 0),
      width: Number(size[0] || 0),
      height: Number(size[1] || 0)
    };
    if (winId) {
      item.windowId = winId;
    }
    out.push(item);
  }
}
JSON.stringify(out);
`.trim();

export function parseMacOsascriptError(err: unknown): string {
  const errObj = err as { stderr?: string; message?: string; code?: string };
  const detail = `${errObj?.stderr || ''} ${errObj?.message || ''}`.toLowerCase();

  if (detail.includes('-1743') || detail.includes('not authorized to send apple events')) {
    return 'macOS Automation permission (Apple Events -> System Events) was denied. Grant Automation access in System Settings -> Privacy & Security -> Automation.';
  }
  if (detail.includes('-25211') || detail.includes('not allowed assistive access')) {
    return 'macOS Accessibility permission was denied by the operating system. Grant access in System Settings -> Privacy & Security -> Accessibility.';
  }
  if (errObj?.code === 'ENOENT') {
    return 'macOS window detector requires /usr/bin/osascript, which was not found.';
  }
  return 'macOS window metadata could not be read from System Events.';
}

export async function detectWindowsMac(
  includeMinimized: boolean,
  deps: WindowDetectorDeps = {}
): Promise<PlatformDetectionOutcome> {
  const perm = inspectMacPermissions(deps.systemPreferences);
  if (!perm.accessibilityGranted) {
    return {
      candidates: [],
      unavailableReason: perm.reason,
    };
  }

  const exec = deps.execFileFn ?? defaultExecFileRunner;
  const timeoutMs = deps.timeoutMs ?? 3500;

  let rawStdout = '';
  try {
    const res = await exec(
      'osascript',
      ['-l', 'JavaScript', '-e', MAC_JXA_WINDOW_LIST_SCRIPT],
      { timeout: timeoutMs, maxBuffer: 256 * 1024 }
    );
    rawStdout = res.stdout.trim();
  } catch (err) {
    return {
      candidates: [],
      unavailableReason: parseMacOsascriptError(err),
    };
  }

  if (!rawStdout) {
    return {
      candidates: [],
      unavailableReason: 'macOS System Events returned empty window metadata.',
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawStdout);
  } catch {
    return {
      candidates: [],
      unavailableReason: 'macOS window detector received malformed JSON metadata.',
    };
  }

  if (!Array.isArray(parsed)) {
    return {
      candidates: [],
      unavailableReason: 'macOS window detector returned an unexpected payload shape.',
    };
  }

  const list = (parsed as RawWindowCandidate[])
    .filter((item) => {
      if (!item || typeof item !== 'object') return false;
      if (!includeMinimized && item.isMinimized) return false;
      return true;
    })
    .map((item) => {
      // Never accept synthetic pid:index strings as stable window identifiers
      const rawId = typeof item.windowId === 'string' ? item.windowId.trim() : '';
      const isIndexLike = /^\d+:\d+$/.test(rawId);
      return {
        ...item,
        windowId: rawId && !isIndexLike ? rawId : undefined,
      };
    });

  // Sort foreground window first so index 0 accurately reflects active window
  list.sort((a, b) => Number(Boolean(b.isForeground)) - Number(Boolean(a.isForeground)));

  // Accessibility permission alone does not guarantee titles if Screen Recording TCC restricts window names
  const hasCompleteMetadata = list.some(
    (item) => typeof item.title === 'string' && item.title.trim().length > 0
  );
  if (list.length > 0 && !hasCompleteMetadata && perm.screenStatus !== 'granted') {
    return {
      candidates: [],
      unavailableReason:
        'macOS window titles are unavailable without Screen Recording permission (System Settings -> Privacy & Security -> Screen Recording).',
    };
  }

  return { candidates: list };
}

export function normalizeX11WindowId(rawId: string): string | null {
  const trimmed = (rawId || '').trim();
  if (/^0x[0-9a-f]+$/i.test(trimmed)) {
    const dec = parseInt(trimmed, 16);
    return Number.isFinite(dec) && dec > 0 ? `0x${dec.toString(16)}` : null;
  }
  if (/^\d+$/.test(trimmed)) {
    const dec = parseInt(trimmed, 10);
    return Number.isFinite(dec) && dec > 0 ? `0x${dec.toString(16)}` : null;
  }
  return null;
}

export function parseXpropActiveWindowId(stdout: string): string | null {
  const match = (stdout || '').match(/window id #\s*(0x[0-9a-f]+)/i);
  if (!match) return null;
  return normalizeX11WindowId(match[1]);
}

export function parseWmctrlWindowList(
  stdout: string,
  activeWindowId: string | null,
  pidToProcessName: Record<number, string> = {}
): RawWindowCandidate[] {
  const lines = (stdout || '').split(/\r?\n/).filter((line) => line.trim().length > 0);
  const candidates: RawWindowCandidate[] = [];

  for (const line of lines) {
    // Format: <win_id> <desktop> <pid> <x> <y> <w> <h> <host> <title...>
    const match = line.match(
      /^\s*(0x[0-9a-f]+)\s+(-?\d+)\s+(\d+)\s+(-?\d+)\s+(-?\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/i
    );
    if (!match) continue;

    const normId = normalizeX11WindowId(match[1]);
    if (!normId) continue;

    const pid = Number(match[3]);
    const x = Number(match[4]);
    const y = Number(match[5]);
    const width = Number(match[6]);
    const height = Number(match[7]);
    const title = (match[9] || '').trim();
    const processName = Number.isFinite(pid) && pid > 0 ? pidToProcessName[pid] || '' : '';

    candidates.push({
      pid: Number.isFinite(pid) && pid > 0 ? pid : undefined,
      windowId: normId,
      processName,
      title,
      isForeground: Boolean(activeWindowId && normId === activeWindowId),
      isMinimized: false,
      x,
      y,
      width,
      height,
    });
  }

  candidates.sort((a, b) => Number(Boolean(b.isForeground)) - Number(Boolean(a.isForeground)));
  return candidates;
}

export async function detectWindowsLinux(
  includeMinimized: boolean,
  deps: WindowDetectorDeps = {}
): Promise<PlatformDetectionOutcome> {
  const displayServer = detectLinuxDisplayServer(deps.env ?? process.env);

  if (displayServer === 'wayland') {
    return {
      candidates: [],
      unavailableReason:
        'Wayland session detected: cross-app window detection is unsupported natively on Wayland without desktop portal integration. Run in an X11 session for window detection.',
    };
  }

  if (displayServer !== 'x11') {
    return {
      candidates: [],
      unavailableReason:
        'No active X11 display server detected (DISPLAY/XDG_SESSION_TYPE missing). Window detection cannot run.',
    };
  }

  const exec = deps.execFileFn ?? defaultExecFileRunner;
  const timeoutMs = deps.timeoutMs ?? 3500;

  let activeWindowId: string | null = null;
  try {
    const xpropRes = await exec(
      'xprop',
      ['-root', '_NET_ACTIVE_WINDOW'],
      { timeout: timeoutMs, maxBuffer: 64 * 1024 }
    );
    activeWindowId = parseXpropActiveWindowId(xpropRes.stdout);
  } catch {
    activeWindowId = null;
  }

  // Primary path: wmctrl -lpG (lists window ID, PID, geometry, and title with zero shell usage)
  try {
    const wmctrlRes = await exec('wmctrl', ['-lpG'], { timeout: timeoutMs, maxBuffer: 256 * 1024 });
    const prelim = parseWmctrlWindowList(wmctrlRes.stdout, activeWindowId);
    const uniquePids = Array.from(
      new Set(
        prelim
          .map((c) => c.pid)
          .filter((p): p is number => typeof p === 'number' && Number.isInteger(p) && p > 0)
      )
    );

    const pidMap: Record<number, string> = {};
    if (uniquePids.length > 0) {
      try {
        const psRes = await exec(
          'ps',
          ['-p', uniquePids.join(','), '-o', 'pid=,comm='],
          { timeout: timeoutMs, maxBuffer: 64 * 1024 }
        );
        for (const psLine of psRes.stdout.split(/\r?\n/)) {
          const m = psLine.trim().match(/^(\d+)\s+(.+)$/);
          if (m) {
            pidMap[Number(m[1])] = m[2].trim();
          }
        }
      } catch {
        // Non-fatal: proceed cleanly with window titles if ps metadata is partial
      }
    }

    const enriched = parseWmctrlWindowList(wmctrlRes.stdout, activeWindowId, pidMap).filter((w) => {
      if (!includeMinimized && w.isMinimized) return false;
      return true;
    });
    return { candidates: enriched };
  } catch (wmctrlErr) {
    const code = (wmctrlErr as { code?: string })?.code;
    if (code !== 'ENOENT') {
      return {
        candidates: [],
        unavailableReason: 'Failed to enumerate X11 windows via wmctrl.',
      };
    }
  }

  // Fallback path: xdotool getactivewindow
  try {
    const activeRes = await exec('xdotool', ['getactivewindow'], {
      timeout: timeoutMs,
      maxBuffer: 32 * 1024,
    });
    const rawNumericId = activeRes.stdout.trim();
    if (!/^\d+$/.test(rawNumericId)) {
      return { candidates: [] };
    }
    const normId = normalizeX11WindowId(rawNumericId);
    let pid: number | undefined;
    let title = '';
    let processName = '';

    try {
      const pidRes = await exec('xdotool', ['getwindowpid', rawNumericId], {
        timeout: timeoutMs,
        maxBuffer: 32 * 1024,
      });
      const parsedPid = Number(pidRes.stdout.trim());
      if (Number.isInteger(parsedPid) && parsedPid > 0) {
        pid = parsedPid;
      }
    } catch {
      pid = undefined;
    }

    try {
      const nameRes = await exec('xdotool', ['getwindowname', rawNumericId], {
        timeout: timeoutMs,
        maxBuffer: 64 * 1024,
      });
      title = nameRes.stdout.trim();
    } catch {
      title = '';
    }

    if (pid !== undefined) {
      try {
        const psRes = await exec('ps', ['-p', String(pid), '-o', 'comm='], {
          timeout: timeoutMs,
          maxBuffer: 32 * 1024,
        });
        processName = psRes.stdout.trim();
      } catch {
        processName = '';
      }
    }

    if (!title && !processName) {
      return { candidates: [] };
    }

    return {
      candidates: [
        {
          pid,
          windowId: normId || rawNumericId,
          processName,
          title,
          isForeground: true,
          isMinimized: false,
        },
      ],
    };
  } catch (xdotoolErr) {
    const code = (xdotoolErr as { code?: string })?.code;
    if (code === 'ENOENT') {
      return {
        candidates: [],
        unavailableReason:
          'Linux X11 window detection requires wmctrl or xdotool (plus xprop). Install wmctrl or xdotool on X11 to enable window detection.',
      };
    }
    return {
      candidates: [],
      unavailableReason: 'Unable to inspect X11 windows via xdotool.',
    };
  }
}

import { ChildProcess, execFile } from 'child_process';
import type { SystemPreferences } from 'electron';
import { detectActiveExternalWindow, ExternalWindowInfo } from '../desktopContext';
import { inspectMacPermissions } from '../platform/windowDetector';
import type {
  DesktopActionDriver,
  DesktopActionStep,
  DesktopTargetWindow,
  ShortcutParseResult,
} from '../desktopActionExecutor';

export type DarwinExecFileFn = (
  file: string,
  args: string[],
  options: { timeout: number; maxBuffer: number; env?: NodeJS.ProcessEnv },
  callback: (err: Error | null, stdout: string, stderr: string) => void
) => ChildProcess | null;

export interface DarwinDriverDeps {
  excludePid?: number;
  systemPreferences?: Pick<SystemPreferences, 'isTrustedAccessibilityClient' | 'getMediaAccessStatus'>;
  execFileFn?: DarwinExecFileFn;
  getActiveWindowFn?: () => Promise<ExternalWindowInfo>;
  shortcutParser?: (shortcut: string, platform: 'darwin') => ShortcutParseResult;
}

const MAC_KEY_CODES: Record<string, number> = {
  ENTER: 36,
  RETURN: 36,
  TAB: 48,
  SPACE: 49,
  BACKSPACE: 51,
  ESC: 53,
  ESCAPE: 53,
  DELETE: 117,
  DEL: 117,
  HOME: 115,
  END: 119,
  PGUP: 116,
  PAGEUP: 116,
  PGDN: 121,
  PAGEDOWN: 121,
  LEFT: 123,
  RIGHT: 124,
  DOWN: 125,
  UP: 126,
  F1: 122,
  F2: 120,
  F3: 99,
  F4: 118,
  F5: 96,
  F6: 97,
  F7: 98,
  F8: 100,
  F9: 101,
  F10: 109,
  F11: 103,
  F12: 111,
};

// Static JXA scripts: structured parameters arrive strictly via EV_ACTION_PAYLOAD env var (JSON).
// Never interpolates user text, window titles, or untrusted input into script source.
const MAC_FOCUS_JXA_SCRIPT = `
ObjC.import('Foundation');
var rawEnv = ObjC.unwrap($.NSProcessInfo.processInfo.environment.objectForKey('EV_ACTION_PAYLOAD'));
if (!rawEnv) { throw new Error('Missing focus payload.'); }
var cfg = JSON.parse(rawEnv);
if (!cfg.pid || cfg.pid <= 0) { throw new Error('Target PID is required to focus a macOS window.'); }
if (!cfg.windowId && (!cfg.windowTitle || !cfg.windowTitle.trim())) {
  throw new Error('Stable window ID or exact non-empty window title is required on macOS.');
}
var se = Application('System Events');
var procs = se.applicationProcesses.whose({ unixId: Number(cfg.pid) })();
if (!procs || procs.length === 0) {
  throw new Error('Approved macOS target process is no longer running.');
}
var proc = procs[0];
var wins = [];
try { wins = proc.windows(); } catch (e) { wins = []; }
var matches = [];
for (var i = 0; i < wins.length; i++) {
  var w = wins[i];
  var t = '';
  var axNum = '';
  try { t = String(w.name() || '').trim(); } catch (e) {}
  try {
    var rawNum = w.attributes.byName('AXWindowNumber').value();
    if (typeof rawNum === 'number' && rawNum > 0) axNum = String(rawNum);
  } catch (e) {}
  if (cfg.windowId) {
    if (axNum && axNum === String(cfg.windowId)) matches.push(w);
  } else if (t && t === String(cfg.windowTitle).trim()) {
    matches.push(w);
  }
}
if (matches.length === 0) {
  throw new Error('Approved macOS target window closed or could not be uniquely verified.');
}
if (matches.length > 1) {
  throw new Error('Ambiguous macOS target window: multiple windows share the same PID and title.');
}
var targetWin = matches[0];
try {
  var minAttr = targetWin.attributes.byName('AXMinimized');
  if (Boolean(minAttr.value())) minAttr.value = false;
} catch (e) {}
proc.frontmost = true;
try { targetWin.actions.byName('AXRaise').perform(); } catch (e) {}
delay(0.08);
if (!Boolean(proc.frontmost())) {
  throw new Error('macOS target application did not come to the foreground.');
}
'FOCUS_OK';
`.trim();

export const MAC_ACTION_JXA_SCRIPT = `
ObjC.import('Foundation');
var rawEnv = ObjC.unwrap($.NSProcessInfo.processInfo.environment.objectForKey('EV_ACTION_PAYLOAD'));
if (!rawEnv) { throw new Error('Missing action payload.'); }
var cmd = JSON.parse(rawEnv);
var se = Application('System Events');

function resolveUniqueTargetWindow(pid, windowId, windowTitle) {
  if (!pid || pid <= 0) { throw new Error('Target PID is required.'); }
  var procs = se.applicationProcesses.whose({ unixId: Number(pid) })();
  if (!procs || procs.length === 0) { throw new Error('Target application process is no longer running.'); }
  var proc = procs[0];
  var wins = [];
  try { wins = proc.windows(); } catch (e) { wins = []; }
  var matches = [];
  for (var i = 0; i < wins.length; i++) {
    var w = wins[i];
    var t = '';
    var axNum = '';
    try { t = String(w.name() || '').trim(); } catch (e) {}
    try {
      var rawNum = w.attributes.byName('AXWindowNumber').value();
      if (typeof rawNum === 'number' && rawNum > 0) axNum = String(rawNum);
    } catch (e) {}
    if (windowId) {
      if (axNum && axNum === String(windowId)) matches.push(w);
    } else if (windowTitle && t === String(windowTitle).trim()) {
      matches.push(w);
    }
  }
  if (matches.length === 0) { throw new Error('Target window disappeared before step execution.'); }
  if (matches.length > 1) { throw new Error('Ambiguous target window on macOS (duplicate PID + title).'); }
  return { proc: proc, win: matches[0] };
}

function verifyForegroundMatches(pid, windowId, windowTitle) {
  var resolved = resolveUniqueTargetWindow(pid, windowId, windowTitle);
  if (!Boolean(resolved.proc.frontmost())) {
    throw new Error('Foreground application changed before step execution.');
  }
  var frontWins = [];
  try { frontWins = resolved.proc.windows(); } catch (e) { frontWins = []; }
  if (!frontWins || frontWins.length === 0) {
    throw new Error('Target application has no accessible frontmost window.');
  }
  var frontWin = frontWins[0];
  if (windowId) {
    var frontAxNum = '';
    try {
      var rawFrontNum = frontWin.attributes.byName('AXWindowNumber').value();
      if (typeof rawFrontNum === 'number' && rawFrontNum > 0) frontAxNum = String(rawFrontNum);
    } catch (e) {}
    if (!frontAxNum || frontAxNum !== String(windowId)) {
      throw new Error('Foreground macOS window ID (' + (frontAxNum || 'unavailable') + ') does not match approved target (' + String(windowId) + ').');
    }
  } else {
    var expectedTitle = String(windowTitle || '').trim();
    if (!expectedTitle) {
      throw new Error('Approved macOS window title is empty; refusing unverified foreground window.');
    }
    var frontTitle = '';
    try { frontTitle = String(frontWin.name() || '').trim(); } catch (e) {}
    if (!frontTitle || frontTitle !== expectedTitle) {
      throw new Error('Foreground macOS window title no longer matches approved target.');
    }
  }
}

if (cmd.kind === 'type_text') {
  verifyForegroundMatches(cmd.targetPid, cmd.targetWindowId, cmd.targetWindowTitle);
  var parts = String(cmd.text || '').split('\\n');
  for (var idx = 0; idx < parts.length; idx++) {
    if (parts[idx].length > 0) {
      se.keystroke(parts[idx]);
    }
    if (idx < parts.length - 1) {
      se.keyCode(36);
    }
  }
} else if (cmd.kind === 'hotkey') {
  verifyForegroundMatches(cmd.targetPid, cmd.targetWindowId, cmd.targetWindowTitle);
  var opts = { using: cmd.modifiers || [] };
  if (typeof cmd.keyCode === 'number') {
    se.keyCode(cmd.keyCode, opts);
  } else if (cmd.keyChar) {
    se.keystroke(String(cmd.keyChar), opts);
  } else {
    throw new Error('Unsupported macOS hotkey payload.');
  }
} else if (cmd.kind === 'focus_window' || cmd.kind === 'switch_window') {
  var res = resolveUniqueTargetWindow(cmd.targetPid, cmd.targetWindowId, cmd.targetWindowTitle);
  try {
    var m = res.win.attributes.byName('AXMinimized');
    if (Boolean(m.value())) m.value = false;
  } catch (e) {}
  res.proc.frontmost = true;
  try { res.win.actions.byName('AXRaise').perform(); } catch (e) {}
} else if (cmd.kind === 'minimize_window') {
  var resMin = resolveUniqueTargetWindow(cmd.targetPid, cmd.targetWindowId, cmd.targetWindowTitle);
  resMin.win.attributes.byName('AXMinimized').value = true;
} else if (cmd.kind === 'restore_window') {
  var resRest = resolveUniqueTargetWindow(cmd.targetPid, cmd.targetWindowId, cmd.targetWindowTitle);
  try { resRest.win.attributes.byName('AXMinimized').value = false; } catch (e) {}
  resRest.proc.frontmost = true;
  try { resRest.win.actions.byName('AXRaise').perform(); } catch (e) {}
} else {
  throw new Error('Unsupported macOS action kind.');
}
'ACTION_OK';
`.trim();

function mapMacOsError(err: Error | null, stderr: string, fallback: string): string {
  const detail = `${stderr || ''} ${err?.message || ''}`.toLowerCase();
  if (detail.includes('-1743') || detail.includes('not authorized to send apple events')) {
    return 'macOS Automation permission (Apple Events -> System Events) was denied.';
  }
  if (detail.includes('-25211') || detail.includes('not allowed assistive access')) {
    return 'macOS Accessibility permission was denied by the OS.';
  }
  return stderr?.trim() || err?.message || fallback;
}

export function translateShortcutForDarwin(
  shortcut: string,
  parser: (s: string, platform: 'darwin') => ShortcutParseResult
): { modifiers: string[]; keyCode?: number; keyChar?: string } {
  const parsed = parser(shortcut, 'darwin');
  const modifiers: string[] = [];

  for (const mod of parsed.modifiers) {
    if (mod === 'CMD' || mod === 'COMMANDORCONTROL') {
      modifiers.push('command down');
    } else if (mod === 'CTRL') {
      modifiers.push('control down');
    } else if (mod === 'ALT') {
      modifiers.push('option down');
    } else if (mod === 'SHIFT') {
      modifiers.push('shift down');
    }
  }

  const upperKey = parsed.primaryKey.toUpperCase();
  if (MAC_KEY_CODES[upperKey] !== undefined) {
    return { modifiers, keyCode: MAC_KEY_CODES[upperKey] };
  }

  if (/^[a-zA-Z0-9]$/.test(parsed.primaryKey)) {
    return { modifiers, keyChar: parsed.primaryKey.toLowerCase() };
  }

  throw new Error(`Unsupported key '${parsed.primaryKey}' for macOS shortcut.`);
}

export function createDefaultDarwinDriver(deps: DarwinDriverDeps = {}): DesktopActionDriver {
  const excludePid = deps.excludePid ?? process.pid;
  const execFn: DarwinExecFileFn =
    deps.execFileFn ??
    ((file, args, options, callback) => execFile(file, args, options, callback));

  const runShortcutParser =
    deps.shortcutParser ??
    (() => {
      throw new Error('Shortcut parser not configured.');
    });

  return {
    getActiveWindow: () =>
      deps.getActiveWindowFn
        ? deps.getActiveWindowFn()
        : detectActiveExternalWindow({
            platform: 'darwin',
            excludePid,
            systemPreferences: deps.systemPreferences,
            timeoutMs: 3000,
          }),

    focusTargetWindow: (targetWindow: DesktopTargetWindow) => {
      const perm = inspectMacPermissions(deps.systemPreferences);
      if (!perm.accessibilityGranted) {
        return Promise.resolve({
          ok: false,
          error: perm.reason || 'macOS Accessibility permission is required.',
        });
      }

      if (!targetWindow.pid || targetWindow.pid <= 0) {
        return Promise.resolve({
          ok: false,
          error: 'Target PID is missing; refusing macOS focus without verified process identity.',
        });
      }

      if (!targetWindow.windowId && (!targetWindow.windowTitle || !targetWindow.windowTitle.trim())) {
        return Promise.resolve({
          ok: false,
          error: 'macOS target requires a genuine window ID or non-empty exact window title.',
        });
      }

      const payload = {
        pid: targetWindow.pid,
        windowId: targetWindow.windowId || '',
        windowTitle: targetWindow.windowTitle || '',
      };

      return new Promise((resolve) => {
        execFn(
          'osascript',
          ['-l', 'JavaScript', '-e', MAC_FOCUS_JXA_SCRIPT],
          {
            timeout: 4500,
            maxBuffer: 64 * 1024,
            env: { ...process.env, EV_ACTION_PAYLOAD: JSON.stringify(payload) },
          },
          (err, stdout, stderr) => {
            if (err || !stdout || !stdout.includes('FOCUS_OK')) {
              resolve({
                ok: false,
                error: mapMacOsError(err, stderr, 'Unable to focus approved macOS target window.'),
              });
              return;
            }
            resolve({ ok: true });
          }
        );
      });
    },

    runStep: (step: DesktopActionStep, targetWindow: DesktopTargetWindow, onSpawnChild) => {
      const perm = inspectMacPermissions(deps.systemPreferences);
      if (!perm.accessibilityGranted) {
        return Promise.resolve({
          ok: false,
          error: perm.reason || 'macOS Accessibility permission is required.',
        });
      }

      // Option A explicit refusal for unsupported mouse/scroll automation on macOS
      if (step.kind === 'scroll' || step.kind === 'click') {
        return Promise.resolve({
          ok: false,
          error: `Unsupported on macOS (Option A JXA mode): '${step.kind}' cannot be executed reliably without verified CoreGraphics input support.`,
        });
      }

      const targetPid = step.targetPid ?? targetWindow.pid;
      const targetWindowId = step.targetWindowId ?? targetWindow.windowId ?? '';
      const targetWindowTitle = (step.targetWindowTitle ?? targetWindow.windowTitle ?? '').trim();

      if (!targetPid || targetPid <= 0 || (!targetWindowId && !targetWindowTitle)) {
        return Promise.resolve({
          ok: false,
          error: 'Refusing macOS action: missing verified target PID, window ID, or exact window title.',
        });
      }

      let hotkeyData: { modifiers: string[]; keyCode?: number; keyChar?: string } | null = null;
      if (step.kind === 'hotkey') {
        if (!step.shortcut) {
          return Promise.resolve({ ok: false, error: 'Missing keyboard shortcut.' });
        }
        try {
          hotkeyData = translateShortcutForDarwin(step.shortcut, runShortcutParser);
        } catch (err) {
          return Promise.resolve({
            ok: false,
            error: err instanceof Error ? err.message : 'Invalid macOS shortcut.',
          });
        }
      }

      if (step.kind === 'type_text') {
        if (typeof step.text !== 'string' || step.text.length === 0 || step.text.length > 4000) {
          return Promise.resolve({
            ok: false,
            error: 'Invalid text length for macOS text entry.',
          });
        }
      }

      const payload = {
        kind: step.kind,
        text: step.text || '',
        modifiers: hotkeyData?.modifiers || [],
        keyCode: hotkeyData?.keyCode,
        keyChar: hotkeyData?.keyChar,
        targetPid,
        targetWindowId,
        targetWindowTitle,
      };

      return new Promise((resolve) => {
        const child = execFn(
          'osascript',
          ['-l', 'JavaScript', '-e', MAC_ACTION_JXA_SCRIPT],
          {
            timeout: 6000,
            maxBuffer: 128 * 1024,
            env: { ...process.env, EV_ACTION_PAYLOAD: JSON.stringify(payload) },
          },
          (err, stdout, stderr) => {
            onSpawnChild?.(null);
            if (err) {
              resolve({
                ok: false,
                error: mapMacOsError(err, stderr, 'macOS JXA action failed.'),
              });
              return;
            }
            if (!stdout || !stdout.includes('ACTION_OK')) {
              resolve({ ok: false, error: 'macOS driver did not confirm action completion.' });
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

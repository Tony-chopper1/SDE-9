import { ChildProcess, execFile } from 'child_process';
import { detectActiveExternalWindow, ExternalWindowInfo } from '../desktopContext';
import { detectLinuxDisplayServer, normalizeX11WindowId } from '../platform/windowDetector';
import type {
  DesktopActionDriver,
  DesktopActionStep,
  DesktopTargetWindow,
  ShortcutParseResult,
} from '../desktopActionExecutor';

export type LinuxExecFileFn = (
  file: string,
  args: string[],
  options: { timeout: number; maxBuffer: number; env?: NodeJS.ProcessEnv },
  callback: (err: Error | null, stdout: string, stderr: string) => void
) => ChildProcess | null;

export interface LinuxDriverDeps {
  excludePid?: number;
  env?: NodeJS.ProcessEnv;
  execFileFn?: LinuxExecFileFn;
  getActiveWindowFn?: () => Promise<ExternalWindowInfo>;
  shortcutParser?: (shortcut: string, platform: 'linux') => ShortcutParseResult;
}

const LINUX_KEYSYM_MAP: Record<string, string> = {
  ENTER: 'Return',
  RETURN: 'Return',
  TAB: 'Tab',
  ESC: 'Escape',
  ESCAPE: 'Escape',
  BACKSPACE: 'BackSpace',
  DELETE: 'Delete',
  DEL: 'Delete',
  HOME: 'Home',
  END: 'End',
  PGUP: 'Page_Up',
  PAGEUP: 'Page_Up',
  PGDN: 'Page_Down',
  PAGEDOWN: 'Page_Down',
  UP: 'Up',
  DOWN: 'Down',
  LEFT: 'Left',
  RIGHT: 'Right',
  SPACE: 'space',
  F1: 'F1',
  F2: 'F2',
  F3: 'F3',
  F4: 'F4',
  F5: 'F5',
  F6: 'F6',
  F7: 'F7',
  F8: 'F8',
  F9: 'F9',
  F10: 'F10',
  F11: 'F11',
  F12: 'F12',
};

export function translateShortcutForLinux(
  shortcut: string,
  parser: (s: string, platform: 'linux') => ShortcutParseResult
): string {
  const parsed = parser(shortcut, 'linux');
  const mods: string[] = [];

  for (const mod of parsed.modifiers) {
    if (mod === 'CTRL' || mod === 'COMMANDORCONTROL') {
      mods.push('ctrl');
    } else if (mod === 'ALT') {
      mods.push('alt');
    } else if (mod === 'SHIFT') {
      mods.push('shift');
    } else if (mod === 'CMD') {
      mods.push('super');
    }
  }

  const upperKey = parsed.primaryKey.toUpperCase();
  let keySym = LINUX_KEYSYM_MAP[upperKey];
  if (!keySym) {
    if (/^[a-zA-Z0-9]$/.test(parsed.primaryKey)) {
      keySym = parsed.primaryKey.toLowerCase();
    } else {
      throw new Error(`Unsupported key '${parsed.primaryKey}' for Linux X11 shortcut.`);
    }
  }

  return [...mods, keySym].join('+');
}

function parseDecimalX11WindowId(windowId?: string): string | null {
  if (!windowId) return null;
  const norm = normalizeX11WindowId(windowId);
  if (!norm) return null;
  const parsed = parseInt(norm, 16);
  return Number.isFinite(parsed) && parsed > 0 ? String(parsed) : null;
}

export interface X11WindowBounds {
  windowIdHex?: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export function parseX11WindowGeometryShell(stdout: string): X11WindowBounds | null {
  const kv: Record<string, number> = {};
  let windowHex: string | undefined;

  for (const rawLine of (stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().toUpperCase();
    const valStr = line.slice(eq + 1).trim();
    if (key === 'WINDOW') {
      const norm = normalizeX11WindowId(valStr);
      if (norm) windowHex = norm;
      continue;
    }
    const num = Number(valStr);
    if (Number.isFinite(num)) {
      kv[key] = num;
    }
  }

  if (
    typeof kv.X !== 'number' ||
    typeof kv.Y !== 'number' ||
    typeof kv.WIDTH !== 'number' ||
    typeof kv.HEIGHT !== 'number' ||
    kv.WIDTH <= 0 ||
    kv.HEIGHT <= 0
  ) {
    return null;
  }

  return {
    windowIdHex: windowHex,
    x: Math.round(kv.X),
    y: Math.round(kv.Y),
    width: Math.round(kv.WIDTH),
    height: Math.round(kv.HEIGHT),
  };
}

export function isPointInsideBounds(x: number, y: number, bounds: X11WindowBounds): boolean {
  return (
    x >= bounds.x &&
    y >= bounds.y &&
    x < bounds.x + bounds.width &&
    y < bounds.y + bounds.height
  );
}

function mapLinuxToolError(err: Error | null, stderr: string, toolName: string): string {
  const errWithCode = err as (Error & { code?: string }) | null;
  if (errWithCode?.code === 'ENOENT') {
    return `Linux X11 automation requires '${toolName}', which is not installed or not on PATH.`;
  }
  return stderr?.trim() || err?.message || `Linux X11 command '${toolName}' failed.`;
}

export function createDefaultLinuxDriver(deps: LinuxDriverDeps = {}): DesktopActionDriver {
  const excludePid = deps.excludePid ?? process.pid;
  const env = deps.env ?? process.env;
  const execFn: LinuxExecFileFn =
    deps.execFileFn ??
    ((file, args, options, callback) => execFile(file, args, options, callback));

  const runShortcutParser =
    deps.shortcutParser ??
    (() => {
      throw new Error('Shortcut parser not configured.');
    });

  const ensureX11Session = (): string | null => {
    const server = detectLinuxDisplayServer(env);
    if (server === 'wayland') {
      return 'Wayland session detected: automated Linux mouse, keyboard, and window actions are unsupported on Wayland. Switch to an X11 session.';
    }
    if (server !== 'x11') {
      return 'No active X11 display server detected (DISPLAY/XDG_SESSION_TYPE missing). Refusing Linux automation.';
    }
    return null;
  };

  const runExecPromise = (
    file: string,
    args: string[],
    timeout: number,
    onSpawnChild?: (child: ChildProcess | null) => void
  ): Promise<{ ok: boolean; stdout: string; error?: string }> => {
    return new Promise((resolve) => {
      const child = execFn(
        file,
        args,
        { timeout, maxBuffer: 64 * 1024, env },
        (err, stdout, stderr) => {
          onSpawnChild?.(null);
          if (err) {
            resolve({
              ok: false,
              stdout: typeof stdout === 'string' ? stdout : '',
              error: mapLinuxToolError(err, stderr, file),
            });
            return;
          }
          resolve({
            ok: true,
            stdout: typeof stdout === 'string' ? stdout : '',
          });
        }
      );
      onSpawnChild?.(child);
    });
  };

  const verifyLiveX11ActiveWindow = async (
    expectedHexId: string
  ): Promise<{ ok: boolean; error?: string }> => {
    const activeRes = await runExecPromise('xdotool', ['getactivewindow'], 2500);
    if (!activeRes.ok) {
      return {
        ok: false,
        error: activeRes.error || 'Could not verify live active X11 window before input.',
      };
    }
    const liveHex = normalizeX11WindowId(activeRes.stdout.trim());
    if (!liveHex || liveHex !== expectedHexId) {
      return {
        ok: false,
        error: `Live active X11 window (${liveHex || 'none'}) does not match approved target (${expectedHexId}).`,
      };
    }
    return { ok: true };
  };

  const getActiveWindow = (): Promise<ExternalWindowInfo> => {
    if (deps.getActiveWindowFn) {
      return deps.getActiveWindowFn();
    }
    return detectActiveExternalWindow({
      platform: 'linux',
      excludePid,
      env,
      timeoutMs: 3000,
    });
  };

  return {
    getActiveWindow,

    focusTargetWindow: async (targetWindow: DesktopTargetWindow) => {
      const sessionErr = ensureX11Session();
      if (sessionErr) {
        return { ok: false, error: sessionErr };
      }

      const rawId = targetWindow.windowId;
      const expectedHexId = rawId ? normalizeX11WindowId(rawId) : null;
      const decimalId = parseDecimalX11WindowId(rawId);
      if (!expectedHexId || !decimalId) {
        return {
          ok: false,
          error: 'Cannot focus Linux target window without a verified X11 windowId.',
        };
      }

      const actRes = await runExecPromise('xdotool', ['windowactivate', '--sync', decimalId], 4000);
      if (!actRes.ok) {
        return { ok: false, error: actRes.error };
      }

      return verifyLiveX11ActiveWindow(expectedHexId);
    },

    runStep: async (step: DesktopActionStep, targetWindow: DesktopTargetWindow, onSpawnChild) => {
      const sessionErr = ensureX11Session();
      if (sessionErr) {
        return { ok: false, error: sessionErr };
      }

      const rawId = step.targetWindowId ?? targetWindow.windowId;
      const expectedHexId = rawId ? normalizeX11WindowId(rawId) : null;
      const decimalId = parseDecimalX11WindowId(rawId);
      if (!expectedHexId || !decimalId) {
        return {
          ok: false,
          error: 'Refusing Linux X11 step: verified X11 windowId is missing.',
        };
      }

      // Window management actions operate cleanly on explicit numeric X11 ID
      if (step.kind === 'focus_window' || step.kind === 'switch_window') {
        const res = await runExecPromise(
          'xdotool',
          ['windowactivate', '--sync', decimalId],
          4000,
          onSpawnChild
        );
        if (!res.ok) return { ok: false, error: res.error };
        return verifyLiveX11ActiveWindow(expectedHexId);
      }

      if (step.kind === 'minimize_window') {
        const res = await runExecPromise('xdotool', ['windowminimize', decimalId], 4000, onSpawnChild);
        return res.ok ? { ok: true } : { ok: false, error: res.error };
      }

      if (step.kind === 'restore_window') {
        const res = await runExecPromise(
          'xdotool',
          ['windowactivate', '--sync', decimalId],
          4000,
          onSpawnChild
        );
        if (!res.ok) return { ok: false, error: res.error };
        return verifyLiveX11ActiveWindow(expectedHexId);
      }

      // Verify the intended window is genuinely active before ANY input command (no --window assumption)
      const liveCheck = await verifyLiveX11ActiveWindow(expectedHexId);
      if (!liveCheck.ok) {
        return liveCheck;
      }

      if (step.kind === 'type_text') {
        if (typeof step.text !== 'string' || step.text.length === 0 || step.text.length > 4000) {
          return { ok: false, error: 'Invalid text length for Linux X11 text entry.' };
        }
        const res = await runExecPromise(
          'xdotool',
          ['type', '--clearmodifiers', '--delay', '12', '--', step.text],
          6000,
          onSpawnChild
        );
        return res.ok ? { ok: true } : { ok: false, error: res.error };
      }

      if (step.kind === 'hotkey') {
        if (!step.shortcut) {
          return { ok: false, error: 'Missing keyboard shortcut.' };
        }
        let keysymCombo = '';
        try {
          keysymCombo = translateShortcutForLinux(step.shortcut, runShortcutParser);
        } catch (err) {
          return {
            ok: false,
            error: err instanceof Error ? err.message : 'Invalid Linux shortcut.',
          };
        }
        const res = await runExecPromise(
          'xdotool',
          ['key', '--clearmodifiers', '--', keysymCombo],
          4500,
          onSpawnChild
        );
        return res.ok ? { ok: true } : { ok: false, error: res.error };
      }

      if (step.kind === 'click') {
        const x = typeof step.x === 'number' && Number.isFinite(step.x) ? Math.round(step.x) : -1;
        const y = typeof step.y === 'number' && Number.isFinite(step.y) ? Math.round(step.y) : -1;
        if (x < 0 || x > 10000 || y < 0 || y > 10000) {
          return { ok: false, error: 'Click coordinates out of valid bounds (0..10000).' };
        }

        // Verify click coordinates fall strictly inside live target-window geometry bounds
        const geomRes = await runExecPromise(
          'xdotool',
          ['getwindowgeometry', '--shell', decimalId],
          2500
        );
        if (!geomRes.ok) {
          return {
            ok: false,
            error:
              geomRes.error ||
              'Unable to query live X11 target-window bounds; refusing click without bounds verification.',
          };
        }
        const bounds = parseX11WindowGeometryShell(geomRes.stdout);
        if (!bounds || (bounds.windowIdHex && bounds.windowIdHex !== expectedHexId)) {
          return {
            ok: false,
            error: 'Live X11 target-window bounds are unavailable or stale; refusing click.',
          };
        }
        if (!isPointInsideBounds(x, y, bounds)) {
          return {
            ok: false,
            error: `Click coordinates (${x}, ${y}) fall outside verified X11 target window bounds (${bounds.x}, ${bounds.y}, ${bounds.width}x${bounds.height}); refusing click.`,
          };
        }

        const button = step.button || 'left';
        const args = ['mousemove', '--sync', String(x), String(y), 'click'];
        if (button === 'double') {
          args.push('--repeat', '2', '1');
        } else if (button === 'right') {
          args.push('3');
        } else {
          args.push('1');
        }
        const res = await runExecPromise('xdotool', args, 4500, onSpawnChild);
        return res.ok ? { ok: true } : { ok: false, error: res.error };
      }

      if (step.kind === 'scroll') {
        const direction = step.direction === 'up' ? 'up' : 'down';
        const amount = Math.min(20, Math.max(1, Math.round(step.amount ?? 3)));
        const btn = direction === 'up' ? '4' : '5';
        const res = await runExecPromise(
          'xdotool',
          ['click', '--repeat', String(amount), btn],
          4500,
          onSpawnChild
        );
        return res.ok ? { ok: true } : { ok: false, error: res.error };
      }

      return { ok: false, error: 'Unsupported Linux desktop action kind.' };
    },
  };
}

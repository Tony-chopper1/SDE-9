import { execFile, spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  app,
  BrowserWindow,
  desktopCapturer,
  dialog,
  globalShortcut,
  ipcMain,
  IpcMainInvokeEvent,
  Menu,
  nativeImage,
  screen,
  session,
  shell,
  systemPreferences,
  Tray,
} from 'electron';
import {
  detectActiveExternalWindow,
  findMatchingWindowsWithStatus,
  DesktopWindowContextManager,
} from './desktopContext';
import {
  createDefaultActionDriver,
  DesktopActionExecutor,
  DesktopActionSequence,
  DesktopApprovalProof,
} from './desktopActionExecutor';
import {
  buildTrayMenuTemplate,
  DesktopLifecycleController,
  DesktopStartupManager,
  resolveDesktopAssetPath,
} from './appLifecycle';
import {
  AssistantLaunchRequest,
  DesktopAssistantLauncher,
  LinuxHostSpeechController,
} from './desktopLauncher';
import {
  DesktopFileManager,
  type DesktopFileActionType,
  type DesktopFileOperationResult,
} from './desktopFiles';
import { buildTerminalFileCommand, type TerminalFileAction } from './terminalFileOperations';
import { WaylandDesktopAgentClient } from './waylandDesktopAgent';
import { WaylandVisualCaptureClient } from './waylandVisualCapture';
import { UniversalDesktopControlEngine, createApplicationControlDriver } from './applicationControl';
import { DesktopApplicationRegistry } from './applicationRegistry';
import { createDefaultAdapterRegistry } from './adapters';
import { PermissionManager, type PermissionMode } from './desktopPermissions';
import { UniversalFileSystemEngine } from './universalFileSystem';
import { VisualInteractionLayer } from './visualInteraction';
import { discoverRunningProcesses } from './applicationDiscovery';
import { DesktopActionManager } from './desktopActionManager';
import type { CommandResult } from './adapters/types';

type DesktopWindowMode = 'mini' | 'studio';

interface DesktopWindowState {
  mode: DesktopWindowMode;
  alwaysOnTop: boolean;
  bounds: { x: number; y: number; width: number; height: number };
  scaleFactor: number;
}

const MINI_HUD_SIZE = { width: 540, height: 520 };
const MINI_ORB_SIZE = { width: 156, height: 42 };
const MINI_MARGIN = 14;
const MINI_TOP_MARGIN = 6;
const ALLOWED_DEV_ORIGINS = new Set(['http://127.0.0.1:5173', 'http://localhost:5173']);
const HELLO_WORLD_C_SOURCE = [
  '#include <stdio.h>',
  '',
  'int main(void) {',
  '    puts("Hello, World!");',
  '    return 0;',
  '}',
  '',
].join('\n');

let mainWindow: BrowserWindow | null = null;
let backendProcess: ChildProcess | null = null;
let topPinTimer: ReturnType<typeof setInterval> | null = null;
let appTray: Tray | null = null;
let currentMode: DesktopWindowMode = 'mini';
let isCompactOrbMode = true;
let isExplicitlyHidden = false;
let initialWindowShown = false;
let registeredShortcut: string | null = null;
let startupManager: DesktopStartupManager | null = null;
let lastObservedWorkspace: number | null = null;
let workspaceSyncInFlight = false;

interface DockPlacement {
  vertical: 'below' | 'above';
  horizontal: 'left' | 'center' | 'right';
}

let currentDockPlacement: DockPlacement = { vertical: 'below', horizontal: 'center' };

const isSmokeTest = process.argv.includes('--smoke-test');
if (process.platform === 'linux') {
  if (process.env.DISPLAY) {
    // Use XWayland with ANGLE SwiftShader so EWMH always-on-top (_NET_WM_STATE_ABOVE),
    // sticky-on-all-workspaces (_NET_WM_DESKTOP = 0xFFFFFFFF), and transparent visuals
    // actually stay above every native/X11 window on GNOME Shell without NVIDIA GL crashes.
    app.commandLine.appendSwitch('ozone-platform', 'x11');
    // SwiftShader is software rendering: reliable on GNOME/XWayland but CPU-hungry.
    // Opt into the real GPU with SDE_DESKTOP_HARDWARE_GL=1 if the window still layers
    // correctly on this machine (useful on low-core systems).
    if (process.env.SDE_DESKTOP_HARDWARE_GL !== '1') {
      app.commandLine.appendSwitch('use-gl', 'angle');
      app.commandLine.appendSwitch('use-angle', 'swiftshader');
      app.commandLine.appendSwitch('enable-unsafe-swiftshader');
    }
  } else {
    app.commandLine.appendSwitch('ozone-platform-hint', 'auto');
  }
  app.commandLine.appendSwitch('enable-transparent-visuals');
  app.commandLine.appendSwitch('enable-features', 'WebRTCPipeWireCapturer');
}
const gotSingleInstanceLock = isSmokeTest ? true : app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  console.log('[desktop] Another instance is already running; focusing the existing dock window and exiting.');
  app.quit();
}

const waylandCapture = new WaylandDesktopAgentClient();
const visualCapture = new WaylandVisualCaptureClient({ desktopCapturer });
const portableActionDriver = createDefaultActionDriver({
  excludePid: process.pid,
  systemPreferences,
});

let lastVisualFrame: {
  imageBase64: string;
  width: number;
  height: number;
  capturedAt: number;
} | null = null;
let visualObservationActive = false;
const visualFrameWaiters: Array<(frame: typeof lastVisualFrame) => void> = [];

visualCapture.onEvent((event) => {
  if (event.type === 'frame') {
    lastVisualFrame = {
      imageBase64: event.frame.imageBase64,
      width: event.frame.width,
      height: event.frame.height,
      capturedAt: event.frame.capturedAt,
    };
    visualInteraction.updateFrame(lastVisualFrame);
    while (visualFrameWaiters.length > 0) {
      const waiter = visualFrameWaiters.shift();
      waiter?.(lastVisualFrame);
    }
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('desktop:visual-perception-event', event);
  }
});

/** Grab a single frame without disrupting an active stream, falling back to the last live frame on static desktops. */
async function captureVisualFrame(): Promise<typeof lastVisualFrame> {
  if (!visualCapture.isSupportedPlatform()) return null;
  if (lastVisualFrame && Date.now() - lastVisualFrame.capturedAt < 4000) {
    return lastVisualFrame;
  }
  const startedHere = !visualObservationActive;
  const cachedFallback = visualObservationActive ? lastVisualFrame : null;
  const waitTimeoutMs = cachedFallback ? 800 : 3500;
  const framePromise = new Promise<typeof lastVisualFrame>((resolve) => {
    const timer = setTimeout(() => {
      const index = visualFrameWaiters.indexOf(waiter);
      if (index >= 0) visualFrameWaiters.splice(index, 1);
      resolve(cachedFallback);
    }, waitTimeoutMs);
    const waiter = (frame: typeof lastVisualFrame) => {
      clearTimeout(timer);
      resolve(frame);
    };
    visualFrameWaiters.push(waiter);
  });
  if (startedHere) {
    try {
      await visualCapture.start({ captureFps: 2, maxWidth: 1280, maxHeight: 800 });
    } catch {
      return cachedFallback;
    }
  }
  const frame = await framePromise;
  if (startedHere) {
    try {
      await visualCapture.stop();
    } catch {
      // Stream cleanup is best effort.
    }
  }
  return frame;
}


const captureManager = new DesktopWindowContextManager({
  defaultConsent: false,
  detectWindow: async (excludePid) => {
    const ownPid = excludePid ?? process.pid;
    if (waylandCapture.isSupportedPlatform()) {
      const atspiWins = await waylandCapture.listWindows(undefined, false);
      const ext =
        atspiWins.find((w) => w.pid !== ownPid && w.isForeground && !w.isMinimized) ??
        atspiWins.find((w) => w.pid !== ownPid && !w.isMinimized) ??
        atspiWins.find((w) => w.pid !== ownPid) ??
        null;
      if (ext) {
        const procLower = (ext.processName || ext.appName || '').toLowerCase();
        const inferredAppType: 'ide' | 'browser' | 'terminal' | 'document' | 'other' =
          /code|cursor|pycharm|idea|sublime|vim|emacs|gedit/.test(procLower)
            ? 'ide'
            : /brave|chrome|firefox|chromium|safari|edge/.test(procLower)
              ? 'browser'
              : /terminal|ptyxis|konsole|alacritty|kitty|gnome-terminal/.test(procLower)
                ? 'terminal'
                : /libreoffice|writer|calc|evince|okular|notion|obsidian/.test(procLower)
                  ? 'document'
                  : 'other';
        return {
          available: true,
          appName: ext.appName,
          processName: ext.processName,
          windowTitle: ext.windowTitle,
          appType: inferredAppType,
          pid: ext.pid,
          bounds: ext.bounds ?? undefined,
          isForeground: ext.isForeground,
        };
      }
    }
    return detectActiveExternalWindow({
      excludePid: ownPid,
      systemPreferences,
    });
  },
});

const actionExecutor = new DesktopActionExecutor({
  excludePid: process.pid,
  systemPreferences,
});
const assistantLauncher = new DesktopAssistantLauncher({
  openExternalFn: (url) => shell.openExternal(url),
});

const desktopActionManager = new DesktopActionManager();

const visualInteraction = new VisualInteractionLayer({
  captureSupported: () => visualCapture.isSupportedPlatform(),
  captureFrame: () => captureVisualFrame(),
  runCommand: runShellCommand,
});
// Probe OCR availability in the background so accessibility-first actions can
// mention a real limitation instead of blocking on a probe at action time.
void visualInteraction.ensureOcrAvailability();

const desktopPermissions = new PermissionManager({
  mode: 'safe',
  confirm: (detail) => requestDesktopActionApproval(detail),
  auditFilePath: (() => {
    try {
      return path.join(app.getPath('userData'), 'desktop-audit.log');
    } catch {
      return undefined;
    }
  })(),
});

const universalFiles = new UniversalFileSystemEngine({
  runCommand: runShellCommand,
  openWithDefault: async (targetPath) => {
    try {
      const error = await shell.openPath(targetPath);
      if (error) {
        return { ok: false, message: error };
      }
      return { ok: true, message: `Opened ${path.basename(targetPath)} with its default application.` };
    } catch (error) {
      return {
        ok: false,
        message: error instanceof Error ? error.message : 'Could not open the file.',
      };
    }
  },
  openInFileManager: async (directoryPath) => {
    try {
      const error = await shell.openPath(directoryPath);
      if (error) {
        return { ok: false, message: error };
      }
      return { ok: true, message: `Opened ${directoryPath} in the file manager.` };
    } catch (error) {
      return {
        ok: false,
        message: error instanceof Error ? error.message : 'Could not open the folder.',
      };
    }
  },
});

const applicationAdapterRegistry = createDefaultAdapterRegistry();
const applicationRegistry = new DesktopApplicationRegistry(applicationAdapterRegistry);

const applicationControl = new UniversalDesktopControlEngine(
  createApplicationControlDriver(
    assistantLauncher,
    (query, includeTree) => waylandCapture.listWindows(query, includeTree),
    () => waylandCapture.hasRemoteInput(),
    (x, y) => waylandCapture.performInput({ kind: 'click', x, y, button: 'left' }),
    () => assistantLauncher.getInstalledApps(),
    (shortcut) => waylandCapture.performInput({ kind: 'hotkey', shortcut }),
    {
      cycleWindows: (steps, reverse) =>
        waylandCapture.performInput({ kind: 'switcher', steps, reverse }),
      typeText: (text) => waylandCapture.performInput({ kind: 'type_text', text }),
      scroll: (direction, amount) =>
        waylandCapture.performInput({ kind: 'scroll', direction, amount }),
      listProcesses: async () => discoverRunningProcesses(),
      warmRemoteInput: () => waylandCapture.warmPortal(),
      runCommand: runShellCommand,
    }
  ),
  applicationRegistry,
  {
    permissions: desktopPermissions,
    files: universalFiles,
    adapters: applicationAdapterRegistry,
    runCommand: runShellCommand,
    visual: {
      available: visualCapture.isSupportedPlatform(),
      ocrAvailable: visualInteraction.isOcrAvailable(),
      isOcrAvailable: () => visualInteraction.isOcrAvailable(),
      findText: (text) => visualInteraction.findText(text),
    },
  }
);

/**
 * Resolve the installed IDE to open code in without baking a specific product
 * name into the engine. An already-running IDE wins so we do not spawn a
 * duplicate window.
 */
async function resolvePreferredIdeApplication(): Promise<string | null> {
  try {
    await applicationControl.discover();
    const ides = applicationRegistry
      .list()
      .filter((application) => application.adapterId === 'ide');
    const running =
      ides.find(
        (application) =>
          application.status === 'active' ||
          application.status === 'running' ||
          application.status === 'minimized'
      ) ?? ides[0];
    return running?.displayName ?? null;
  } catch {
    return null;
  }
}

const fileManager = new DesktopFileManager();
const linuxTts = new LinuxHostSpeechController();
let emergencyStopShortcut: string | null = null;

const lifecycle = new DesktopLifecycleController({
  getWindow: () => mainWindow,
  onBeforeQuit: () => {
    actionExecutor.emergencyStop();
  },
  destroyTray: () => {
    if (appTray && !appTray.isDestroyed()) {
      appTray.destroy();
    }
    appTray = null;
  },
  quitApp: () => {
    app.quit();
  },
});

function showMainWindowAndPin(): void {
  isExplicitlyHidden = false;
  lifecycle.showWindow();
  pinMiniWindowOnTop(mainWindow, true);
}

function resolveBackendRoot(): string {
  const candidates = [
    path.resolve(__dirname, '..', '..'),
    path.resolve(process.cwd()),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, 'backend', 'main.py'))) {
      return candidate;
    }
  }
  return candidates[1];
}

async function startLocalBackend(): Promise<void> {
  if (backendProcess && !backendProcess.killed) {
    return;
  }

  try {
    const health = await fetch('http://127.0.0.1:8000/ready', { signal: AbortSignal.timeout(700) });
    if (health.ok) {
      return;
    }
  } catch {
    // Backend is offline; start a local child process below.
  }

  const backendRoot = resolveBackendRoot();
  const candidates =
    process.platform === 'win32'
      ? [path.join(backendRoot, '.venv', 'Scripts', 'python.exe'), 'python']
      : [path.join(backendRoot, '.venv', 'bin', 'python'), 'python3', 'python'];

  let pythonExecutable: string | null = null;
  for (const candidate of candidates) {
    if (candidate.includes(path.sep) ? fs.existsSync(candidate) : true) {
      pythonExecutable = candidate;
      break;
    }
  }
  if (!pythonExecutable) {
    return;
  }

  try {
    backendProcess = spawn(
      pythonExecutable,
      ['-m', 'uvicorn', 'backend.main:app', '--host', '127.0.0.1', '--port', '8000'],
      {
        cwd: backendRoot,
        detached: false,
        stdio: 'ignore',
        env: { ...process.env, OFFLINE_MODE: 'false' },
      }
    );
    backendProcess.on('exit', () => {
      backendProcess = null;
    });
  } catch {
    backendProcess = null;
  }
}

function execFileWithOutput(
  command: string,
  args: string[],
  timeout: number
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout, maxBuffer: 64 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(String(stderr || stdout || error.message).trim()));
        return;
      }
      resolve({ stdout: String(stdout).trim(), stderr: String(stderr).trim() });
    });
  });
}

/**
 * Non-interactive command execution used by the universal engine's Layer 1
 * CLI path. It never opens a visible terminal: the caller receives stdout,
 * stderr and the exit status directly so results can be inspected and verified.
 */
function runShellCommand(
  command: string,
  args: string[] = [],
  options: { cwd?: string; timeoutMs?: number } = {}
): Promise<CommandResult> {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      {
        cwd: options.cwd,
        timeout: options.timeoutMs ?? 120_000,
        maxBuffer: 4 * 1024 * 1024,
        env: process.env,
      },
      (error, stdout, stderr) => {
        const out = String(stdout ?? '');
        const err = String(stderr ?? '');
        if (error) {
          const code = (error as NodeJS.ErrnoException & { code?: number | string }).code;
          resolve({
            ok: false,
            stdout: out.slice(0, 400_000),
            stderr: err.slice(0, 40_000),
            exitCode: typeof code === 'number' ? code : undefined,
            error:
              typeof code === 'string'
                ? code
                : error.killed
                  ? 'command_timed_out'
                  : error.message,
          });
          return;
        }
        resolve({ ok: true, stdout: out.slice(0, 400_000), stderr: err.slice(0, 40_000), exitCode: 0 });
      }
    );
  });
}

async function compileAndRunSourceFile(
  sourcePath: string,
  language: 'c' | 'cpp' | 'python' | 'javascript' | 'bash'
): Promise<string> {
  if (language === 'python') {
    const result = await execFileWithOutput('python3', [sourcePath], 5_000);
    return result.stdout || result.stderr || '(The program ran without producing output.)';
  }
  if (language === 'javascript') {
    const result = await execFileWithOutput('node', [sourcePath], 5_000);
    return result.stdout || result.stderr || '(The program ran without producing output.)';
  }
  if (language === 'bash') {
    const result = await execFileWithOutput('bash', [sourcePath], 5_000);
    return result.stdout || result.stderr || '(The program ran without producing output.)';
  }
  const buildDir = fs.mkdtempSync(path.join(os.tmpdir(), 'emerald-vortex-code-'));
  try {
    const compiler = language === 'cpp' ? 'g++' : 'gcc';
    const executablePath = path.join(buildDir, 'program');
    await execFileWithOutput(compiler, [sourcePath, '-o', executablePath], 15_000);
    const result = await execFileWithOutput(executablePath, [], 4_000);
    return result.stdout || result.stderr || '(The program ran without producing output.)';
  } finally {
    fs.rmSync(buildDir, { recursive: true, force: true });
  }
}

async function runAutonomousCodeTask(options: {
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
}> {
  const rawLang = (options.language || 'c').trim().toLowerCase();
  const language: 'c' | 'cpp' | 'python' | 'javascript' | 'bash' =
    rawLang === 'cpp' || rawLang === 'c++'
      ? 'cpp'
      : rawLang === 'python' || rawLang === 'py'
        ? 'python'
        : rawLang === 'javascript' || rawLang === 'js'
          ? 'javascript'
          : rawLang === 'bash' || rawLang === 'sh'
            ? 'bash'
            : 'c';

  const defaultExt = { c: '.c', cpp: '.cpp', python: '.py', javascript: '.js', bash: '.sh' }[language];
  const rawName = path.basename((options.filename || `hello_world${defaultExt}`).trim());
  const safeBase = rawName.replace(/[^a-zA-Z0-9._-]/g, '_') || `program${defaultExt}`;
  const finalName = path.extname(safeBase) ? safeBase : `${safeBase}${defaultExt}`;

  const homeDir = path.resolve(app.getPath('home'));
  const desktopDir = path.resolve(app.getPath('desktop'));
  const targetHint = (options.targetDir || 'desktop').trim().toLowerCase();
  const baseDir =
    targetHint === 'home'
      ? homeDir
      : fs.existsSync(desktopDir)
        ? desktopDir
        : homeDir;
  const sourcePath = path.resolve(baseDir, finalName);
  if (sourcePath !== homeDir && !sourcePath.startsWith(homeDir + path.sep)) {
    return { ok: false, message: 'Code path must remain inside your home directory.' };
  }

  const sourceCode =
    typeof options.code === 'string' && options.code.trim()
      ? options.code
      : language === 'c'
        ? HELLO_WORLD_C_SOURCE
        : '';
  if (!sourceCode) {
    return { ok: false, message: 'No code provided to write and execute.' };
  }

  try {
    fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
    fs.writeFileSync(sourcePath, sourceCode, { encoding: 'utf8', flag: 'w' });
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'Could not write code file.';
    return { ok: false, filePath: sourcePath, message: `Could not save ${sourcePath}: ${detail}` };
  }

  let rawApp = (options.app || '').trim();
  if (!rawApp) {
    rawApp = (await resolvePreferredIdeApplication()) ?? '';
  }
  let ideStatus = '';
  let ideOk = true;
  if (rawApp && rawApp.length <= 80 && /^[a-zA-Z0-9][a-zA-Z0-9 ._+-]*$/.test(rawApp)) {
    const ideResult = await assistantLauncher.launch({
      type: 'launch_app',
      app: rawApp,
      filePath: sourcePath,
      targetLabel: rawApp,
    });
    ideOk = ideResult.ok;
    ideStatus = ideResult.ok
      ? ` Opened in ${rawApp}.`
      : ` (IDE launch note: ${ideResult.message})`;
    if (ideResult.ok && mainWindow && !mainWindow.isDestroyed() && currentMode === 'mini') {
      setTimeout(() => pinMiniWindowOnTop(mainWindow, true), 180);
      setTimeout(() => pinMiniWindowOnTop(mainWindow, true), 750);
    }
  }

  if (options.run === false) {
    return {
      ok: ideOk,
      filePath: sourcePath,
      message: `Saved ${sourcePath}.${ideStatus}`,
    };
  }

  try {
    const output = await compileAndRunSourceFile(sourcePath, language);
    return {
      ok: true,
      filePath: sourcePath,
      output,
      message: `Saved ${sourcePath}.${ideStatus}\nOutput:\n${output}`,
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'Unknown compile or run error.';
    return {
      ok: false,
      filePath: sourcePath,
      message: `Saved ${sourcePath}.${ideStatus}\nExecution error: ${detail}`,
    };
  }
}

const MAX_TERMINAL_FILE_CONTENT_BYTES = 64 * 1024;

async function runCommandInTerminal(command: string): Promise<{
  ok: boolean;
  message: string;
}> {
  if (process.platform !== 'linux') {
    return { ok: false, message: 'Terminal file operations are currently supported on Linux only.' };
  }

  const terminalCandidates: Array<{
    binary: string;
    args: (commandText: string) => string[];
  }> = [
    {
      binary: 'gnome-terminal',
      args: (script) => ['--', 'bash', '--noprofile', '--norc', '-c', script],
    },
    {
      binary: 'x-terminal-emulator',
      args: (script) => ['-e', 'bash', '--noprofile', '--norc', '-c', script],
    },
    {
      binary: 'konsole',
      args: (script) => ['-e', 'bash', '--noprofile', '--norc', '-c', script],
    },
    {
      binary: 'xterm',
      args: (script) => ['-e', 'bash', '--noprofile', '--norc', '-c', script],
    },
  ];
  const pathDirectories = (process.env.PATH || '').split(path.delimiter);
  const terminal = terminalCandidates
    .map((candidate) => {
      for (const directory of pathDirectories) {
        const executable = path.join(directory, candidate.binary);
        try {
          fs.accessSync(executable, fs.constants.X_OK);
          return { ...candidate, executable };
        } catch {
          // Check the next PATH entry.
        }
      }
      return null;
    })
    .find((candidate) => candidate !== null);
  if (!terminal) {
    return { ok: false, message: 'No supported Terminal application is installed.' };
  }

  const script = `${command}\nprintf '\\nPress Enter to close this window...'\nIFS= read -r _`;
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(terminal.executable, terminal.args(script), {
        detached: true,
        stdio: 'ignore',
      });
    } catch (error) {
      resolve({
        ok: false,
        message: error instanceof Error ? error.message : 'Could not open a Terminal window.',
      });
      return;
    }

    child.once('error', (error) => {
      resolve({ ok: false, message: `Could not open Terminal: ${error.message}` });
    });
    child.once('spawn', () => {
      child.unref();
      resolve({ ok: true, message: 'Started the file operation in a new Terminal window.' });
    });
  });
}

async function runFileActionInTerminal(
  action: TerminalFileAction
): Promise<DesktopFileOperationResult> {
  if (
    action.content &&
    Buffer.byteLength(action.content, 'utf8') > MAX_TERMINAL_FILE_CONTENT_BYTES
  ) {
    return {
      ok: false,
      message: `Terminal file content is limited to ${MAX_TERMINAL_FILE_CONTENT_BYTES / 1024}KB per operation.`,
      error: 'payload_too_large',
    };
  }

  try {
    const command = buildTerminalFileCommand(action);
    const result = await runCommandInTerminal(command);
    const kind = action.type === 'create_folder' || action.targetKind === 'folder' ? 'folder' : 'file';
    return {
      ok: result.ok,
      message: `${result.message} ${action.targetPath}`,
      resolvedPath: action.targetPath,
      targetKind: kind,
    };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : 'Could not prepare the Terminal file operation.',
    };
  }
}

async function runTerminalFileOperation(op: {
  type: 'create_file' | 'create_folder' | 'write_file';
  pathQuery: string;
  parentDir?: string | null;
  content?: string | null;
  append?: boolean;
}): Promise<DesktopFileOperationResult> {
  const targetPath = fileManager.resolveDestinationPath(op.pathQuery, op.parentDir);
  if (!targetPath) {
    return {
      ok: false,
      message: `Refused terminal file operation for '${op.pathQuery}': invalid or restricted path.`,
      error: 'restricted_path',
    };
  }

  if (op.content && Buffer.byteLength(op.content, 'utf8') > MAX_TERMINAL_FILE_CONTENT_BYTES) {
    return {
      ok: false,
      message: `Terminal file content is limited to ${MAX_TERMINAL_FILE_CONTENT_BYTES / 1024}KB per operation.`,
      error: 'payload_too_large',
    };
  }

  try {
    if (fs.existsSync(targetPath)) {
      const targetIsDirectory = fs.statSync(targetPath).isDirectory();
      if (op.type === 'create_folder' && !targetIsDirectory) {
        return {
          ok: false,
          message: `A file already exists at ${targetPath}.`,
          error: 'already_exists_as_file',
        };
      }
      if (op.type !== 'create_folder' && targetIsDirectory) {
        return {
          ok: false,
          message: `'${path.basename(targetPath)}' is a folder, not a file.`,
          error: 'is_directory',
        };
      }
    }
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : 'Could not inspect the target path.',
      error: 'path_inspection_failed',
    };
  }

  const targetKind = op.type === 'create_folder' ? 'folder' : 'file';
  if (process.platform !== 'linux') {
    const portableOp =
      op.type === 'create_folder'
        ? { type: 'create_folder' as const, pathQuery: targetPath }
        : op.type === 'create_file'
          ? { type: 'create_file' as const, pathQuery: targetPath, content: op.content || '', overwrite: true }
          : {
              type: 'edit_file' as const,
              pathQuery: targetPath,
              content: op.content || '',
              append: Boolean(op.append),
            };
    const ufsResult = await universalFiles.execute(portableOp);
    return {
      ok: ufsResult.ok,
      message: ufsResult.message,
      resolvedPath: ufsResult.resolvedPath ?? targetPath,
      targetKind,
      error: ufsResult.error,
    };
  }
  const result = await runFileActionInTerminal({
    type: op.type,
    targetPath,
    content: typeof op.content === 'string' ? op.content : '',
    append: op.append,
  });
  if (result.ok) {
    const verb =
      op.type === 'create_folder'
        ? 'Creating folder'
        : op.type === 'create_file'
          ? 'Creating file'
          : op.append
            ? 'Appending to file'
            : 'Updating file';
    return {
      ...result,
      targetKind,
      message: `${result.message} ${verb} '${path.basename(targetPath)}' at ${targetPath}; check Terminal output for the result.`,
    };
  }
  return result;
}

function hideMainWindowToTray(): void {
  isExplicitlyHidden = true;
  lifecycle.hideWindow();
}

function getAssetSearchRoots(): string[] {
  return [
    process.resourcesPath ? path.join(process.resourcesPath, 'build') : '',
    path.join(__dirname, '..', 'build'),
  ];
}

function getStartupManager(): DesktopStartupManager {
  if (!startupManager) {
    startupManager = new DesktopStartupManager(app.getPath('userData'), {
      getLoginItemSettings: () => app.getLoginItemSettings(),
      setLoginItemSettings: (settings) => app.setLoginItemSettings(settings),
      execPath: process.execPath,
      isSmokeTest,
    });
  }
  return startupManager;
}

export interface DesktopPermissionsStatus {
  platform: NodeJS.Platform;
  displayServer: 'win32' | 'darwin' | 'x11' | 'wayland' | 'unknown';
  microphone: 'granted' | 'denied' | 'not-determined' | 'restricted' | 'unknown';
  screen: 'granted' | 'denied' | 'not-determined' | 'restricted' | 'unknown';
  accessibility: 'granted' | 'denied' | 'unknown';
  automationSupported: boolean;
  notes?: string;
}

function detectDisplayServer(): DesktopPermissionsStatus['displayServer'] {
  if (process.platform === 'win32') return 'win32';
  if (process.platform === 'darwin') return 'darwin';
  const sessionType = (process.env.XDG_SESSION_TYPE || '').toLowerCase();
  if (sessionType === 'wayland' || process.env.WAYLAND_DISPLAY) return 'wayland';
  if (sessionType === 'x11' || process.env.DISPLAY) return 'x11';
  return 'unknown';
}

function mapMediaStatus(raw: string): DesktopPermissionsStatus['microphone'] {
  if (raw === 'granted' || raw === 'denied' || raw === 'not-determined' || raw === 'restricted') {
    return raw;
  }
  return 'unknown';
}

function getPlatformPermissionsStatus(): DesktopPermissionsStatus {
  const displayServer = detectDisplayServer();
  if (process.platform === 'darwin') {
    let mic: DesktopPermissionsStatus['microphone'] = 'unknown';
    let scr: DesktopPermissionsStatus['screen'] = 'unknown';
    let ax: DesktopPermissionsStatus['accessibility'] = 'unknown';
    try {
      mic = mapMediaStatus(systemPreferences.getMediaAccessStatus('microphone'));
      scr = mapMediaStatus(systemPreferences.getMediaAccessStatus('screen'));
      ax = systemPreferences.isTrustedAccessibilityClient(false) ? 'granted' : 'denied';
    } catch {
      // Non-macOS or unavailable systemPreferences API
    }
    return {
      platform: process.platform,
      displayServer,
      microphone: mic,
      screen: scr,
      accessibility: ax,
      automationSupported: ax === 'granted',
      notes: 'macOS desktop actions require Accessibility permission (Phase B/C).',
    };
  }

  if (process.platform === 'linux') {
    const isX11 = displayServer === 'x11';
    const isWayland = displayServer === 'wayland';
    return {
      platform: process.platform,
      displayServer,
      microphone: 'unknown',
      screen: isWayland ? 'not-determined' : 'unknown',
      accessibility: isX11 || isWayland ? 'granted' : 'denied',
      automationSupported: isX11 || isWayland,
      notes: isWayland
        ? 'Ubuntu Wayland active: AT-SPI window reading and user-approved RemoteDesktop input are available.'
        : undefined,
    };
  }

  return {
    platform: process.platform,
    displayServer,
    microphone: 'unknown',
    screen: 'unknown',
    accessibility: 'granted',
    automationSupported: true,
  };
}

function refreshTrayMenu(): void {
  if (!appTray || appTray.isDestroyed()) return;
  const startupState = getStartupManager().getStartupState();
  const template = buildTrayMenuTemplate({
    startupEnabled: startupState.openAtLogin,
    startupLabel: process.platform === 'win32' ? 'Launch at Windows Startup' : 'Launch at System Startup',
    onShow: () => showMainWindowAndPin(),
    onHide: () => hideMainWindowToTray(),
    onExpandStudio: () => {
      showMainWindowAndPin();
      applyWindowMode('studio');
    },
    onReturnMiniHud: () => {
      showMainWindowAndPin();
      applyWindowMode('mini');
    },
    onToggleStartup: (enabled) => {
      const updated = getStartupManager().setStartupEnabled(enabled);
      refreshTrayMenu();
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('desktop:startup-changed', updated);
      }
    },
    onExit: () => lifecycle.exitApplication(),
  });
  appTray.setContextMenu(Menu.buildFromTemplate(template));
}

function createSystemTray(): void {
  if (appTray && !appTray.isDestroyed()) return;
  const darwinTemplatePath =
    process.platform === 'darwin'
      ? resolveDesktopAssetPath('trayTemplate.png', getAssetSearchRoots())
      : null;
  const trayIconPath =
    darwinTemplatePath ??
    resolveDesktopAssetPath('tray-icon.png', getAssetSearchRoots()) ??
    resolveDesktopAssetPath('icon.png', getAssetSearchRoots());
  const img = trayIconPath ? nativeImage.createFromPath(trayIconPath) : nativeImage.createEmpty();
  if (darwinTemplatePath && !img.isEmpty()) {
    img.setTemplateImage(true);
  }
  appTray = new Tray(img);
  appTray.setToolTip('Emerald Vortex — AI Desktop Co-Pilot');
  appTray.on('click', () => {
    if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) {
      hideMainWindowToTray();
    } else {
      showMainWindowAndPin();
    }
  });
  refreshTrayMenu();
}

function isAllowedUrl(targetUrl: string): boolean {
  if (!targetUrl) return false;
  if (targetUrl.startsWith('file://')) return true;
  try {
    const parsed = new URL(targetUrl);
    return ALLOWED_DEV_ORIGINS.has(parsed.origin);
  } catch {
    return false;
  }
}

function validateSender(event: IpcMainInvokeEvent): void {
  const frameUrl = event.senderFrame?.url || '';
  if (!isAllowedUrl(frameUrl)) {
    throw new Error('Blocked IPC call from untrusted origin');
  }
}

async function requestDesktopActionApproval(detail: string): Promise<boolean> {
  const options = {
    type: 'warning' as const,
    title: 'Approve desktop actions',
    message: 'Tony is requesting permission to interact with your desktop.',
    detail: detail.slice(0, 1800),
    buttons: ['Cancel', 'Approve actions'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
  const result = mainWindow && !mainWindow.isDestroyed()
    ? await dialog.showMessageBox(mainWindow, options)
    : await dialog.showMessageBox(options);
  return result.response === 1;
}

function computeModeBounds(mode: DesktopWindowMode): {
  x: number;
  y: number;
  width: number;
  height: number;
} {
  const display = screen.getPrimaryDisplay();
  const { x: waX, y: waY, width: waW, height: waH } = display.workArea;

  if (mode === 'mini') {
    const baseSize = isCompactOrbMode ? MINI_ORB_SIZE : MINI_HUD_SIZE;
    const width = Math.min(baseSize.width, waW - MINI_MARGIN * 2);
    const height = Math.min(baseSize.height, waH - MINI_MARGIN * 2);
    // Position flush at the top of the active workArea (right below GNOME's top bar, never occluded behind it!)
    return {
      width,
      height,
      x: Math.round(waX + (waW - width) / 2),
      y: Math.round(waY + MINI_TOP_MARGIN),
    };
  }

  return {
    x: waX,
    y: waY,
    width: waW,
    height: waH,
  };
}

let lastCompanionHintAt = 0;

function applyLinuxCompanionHints(win: BrowserWindow | null, force = false): void {
  if (process.platform !== 'linux' || isSmokeTest || !win || win.isDestroyed() || currentMode !== 'mini') {
    return;
  }
  const now = Date.now();
  if (!force && now - lastCompanionHintAt < 2000) {
    return;
  }
  lastCompanionHintAt = now;
  try {
    const handle = win.getNativeWindowHandle();
    if (!handle || handle.length < 4) return;
    const xid = `0x${handle.readUInt32LE(0).toString(16)}`;
    // Keep companion pinned above all apps, sticky across all workspaces, and off taskbar/Alt+Tab
    execFile(
      'xprop',
      [
        '-id',
        xid,
        '-f',
        '_NET_WM_STATE',
        '32a',
        '-set',
        '_NET_WM_STATE',
        '_NET_WM_STATE_ABOVE,_NET_WM_STATE_STICKY,_NET_WM_STATE_SKIP_TASKBAR,_NET_WM_STATE_SKIP_PAGER',
      ],
      { timeout: 900 },
      () => {}
    );
    execFile(
      'xprop',
      ['-id', xid, '-f', '_NET_WM_DESKTOP', '32c', '-set', '_NET_WM_DESKTOP', '4294967295'],
      { timeout: 900 },
      () => {}
    );
  } catch {
    // Ignore when native X11 handle is unavailable
  }
}

function pinMiniWindowOnTop(
  win: BrowserWindow | null,
  moveTopNow = false,
  forceHints = false
): void {
  if (!win || win.isDestroyed() || currentMode !== 'mini' || isExplicitlyHidden) return;
  try {
    if (!win.isVisible()) {
      win.showInactive();
    }
    if (win.isMinimized()) {
      win.restore();
    }
    win.setMinimizable(false);
    win.setSkipTaskbar(true);
    win.setAlwaysOnTop(true, 'screen-saver');
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    if (moveTopNow) {
      win.moveTop();
      applyLinuxCompanionHints(win, forceHints);
    }
  } catch {
    // Ignore transient WM errors
  }
}

function computePlacementForDockPoint(dockCenterX: number, dockCenterY: number, display: Electron.Display): DockPlacement {
  const { x: waX, y: waY, width: waW, height: waH } = display.workArea;
  const vertical: DockPlacement['vertical'] = dockCenterY > waY + waH * 0.52 ? 'above' : 'below';
  const halfExpanded = MINI_HUD_SIZE.width / 2 + 12;
  let horizontal: DockPlacement['horizontal'] = 'center';
  if (dockCenterX < waX + halfExpanded) {
    horizontal = 'left';
  } else if (dockCenterX > waX + waW - halfExpanded) {
    horizontal = 'right';
  }
  return { vertical, horizontal };
}

function getDockAnchorFromWindowBounds(bounds: Electron.Rectangle): {
  x: number;
  y: number;
  width: number;
  height: number;
} {
  if (isCompactOrbMode || bounds.width <= MINI_ORB_SIZE.width + 24) {
    return { x: bounds.x, y: bounds.y, width: MINI_ORB_SIZE.width, height: MINI_ORB_SIZE.height };
  }
  const dockY =
    currentDockPlacement.vertical === 'above'
      ? bounds.y + bounds.height - MINI_ORB_SIZE.height
      : bounds.y;
  let dockX = Math.round(bounds.x + (bounds.width - MINI_ORB_SIZE.width) / 2);
  if (currentDockPlacement.horizontal === 'left') {
    dockX = bounds.x;
  } else if (currentDockPlacement.horizontal === 'right') {
    dockX = bounds.x + bounds.width - MINI_ORB_SIZE.width;
  }
  return { x: dockX, y: dockY, width: MINI_ORB_SIZE.width, height: MINI_ORB_SIZE.height };
}

function emitDockPlacement(placement: DockPlacement): void {
  currentDockPlacement = placement;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('desktop:dock-placement', placement);
  }
}

function syncLinuxWindowToActiveDesktop(): void {
  if (process.platform !== 'linux' || isSmokeTest || workspaceSyncInFlight) return;
  if (!mainWindow || mainWindow.isDestroyed() || currentMode !== 'mini' || isExplicitlyHidden) return;
  workspaceSyncInFlight = true;
  execFile('xprop', ['-root', '-notype', '_NET_CURRENT_DESKTOP'], { timeout: 900 }, (err, stdout) => {
    workspaceSyncInFlight = false;
    if (err || !stdout || !mainWindow || mainWindow.isDestroyed()) return;
    const match = stdout.match(/=\s*(\d+)/);
    if (!match) return;
    const activeDesktop = Number.parseInt(match[1], 10);
    if (!Number.isFinite(activeDesktop)) return;
    if (lastObservedWorkspace === null) {
      lastObservedWorkspace = activeDesktop;
      return;
    }
    if (lastObservedWorkspace === activeDesktop) return;
    lastObservedWorkspace = activeDesktop;

    try {
      const handle = mainWindow.getNativeWindowHandle();
      if (handle && handle.length >= 4) {
        const xid = `0x${handle.readUInt32LE(0).toString(16)}`;
        execFile(
          'xprop',
          ['-id', xid, '-f', '_NET_WM_DESKTOP', '32c', '-set', '_NET_WM_DESKTOP', String(activeDesktop)],
          { timeout: 900 },
          () => {}
        );
      }
    } catch {
      // Ignore native X11 handle unavailable on pure Wayland
    }
    pinMiniWindowOnTop(mainWindow, true);
  });
}

function setCompactOrbBounds(compact: boolean): DesktopWindowState {
  const wasCompact = isCompactOrbMode;
  isCompactOrbMode = compact;
  if (!mainWindow || mainWindow.isDestroyed() || currentMode !== 'mini' || !initialWindowShown) {
    return getWindowState();
  }
  const current = mainWindow.getBounds();
  const display = screen.getDisplayMatching(current);
  const { x: waX, width: waW, height: waH } = display.workArea;

  if (compact) {
    const width = Math.min(MINI_ORB_SIZE.width, waW - MINI_MARGIN * 2);
    const height = Math.min(MINI_ORB_SIZE.height, waH - MINI_MARGIN * 2);
    const nextBounds = clampBoundsToWorkArea({
      x: Math.round(waX + (waW - width) / 2),
      y: Math.round(display.workArea.y + MINI_TOP_MARGIN),
      width,
      height,
    });
    if (
      wasCompact === compact &&
      current.x === nextBounds.x &&
      current.y === nextBounds.y &&
      current.width === nextBounds.width &&
      current.height === nextBounds.height
    ) {
      return getWindowState();
    }

    mainWindow.setMinimumSize(120, 36);
    mainWindow.setBounds(nextBounds, false);
    emitDockPlacement({ vertical: 'below', horizontal: 'center' });
    pinMiniWindowOnTop(mainWindow, true);
    return getWindowState();
  }

  const prevPlacement = currentDockPlacement;
  const dockRect =
    wasCompact
      ? { x: current.x, y: current.y, width: MINI_ORB_SIZE.width, height: MINI_ORB_SIZE.height }
      : {
          x:
            prevPlacement.horizontal === 'left'
              ? current.x
              : prevPlacement.horizontal === 'right'
                ? current.x + current.width - MINI_ORB_SIZE.width
                : Math.round(current.x + (current.width - MINI_ORB_SIZE.width) / 2),
          y:
            prevPlacement.vertical === 'above'
              ? current.y + current.height - MINI_ORB_SIZE.height
              : current.y,
          width: MINI_ORB_SIZE.width,
          height: MINI_ORB_SIZE.height,
        };

  const targetSize = compact ? MINI_ORB_SIZE : MINI_HUD_SIZE;
  const width = Math.min(targetSize.width, waW - MINI_MARGIN * 2);
  const height = Math.min(targetSize.height, waH - MINI_MARGIN * 2);
  const placement = computePlacementForDockPoint(
    dockRect.x + dockRect.width / 2,
    dockRect.y + dockRect.height / 2,
    display
  );

  let nextX = dockRect.x;
  let nextY = dockRect.y;
  if (!compact) {
    nextX =
      placement.horizontal === 'left'
        ? dockRect.x
        : placement.horizontal === 'right'
          ? dockRect.x + dockRect.width - width
          : Math.round(dockRect.x + dockRect.width / 2 - width / 2);
    nextY =
      placement.vertical === 'above'
        ? dockRect.y + dockRect.height - height
        : dockRect.y;
  }

  const nextBounds = clampBoundsToWorkArea({
    x: Math.round(nextX),
    y: Math.round(nextY),
    width,
    height,
  });

  mainWindow.setMinimumSize(120, 36);
  mainWindow.setBounds(nextBounds, false);
  emitDockPlacement(placement);
  pinMiniWindowOnTop(mainWindow, true);
  return getWindowState();
}

function clampBoundsToWorkArea(bounds: Electron.Rectangle): Electron.Rectangle {
  const display = screen.getDisplayMatching(bounds);
  const { x: waX, y: waY, width: waW, height: waH } = display.workArea;
  const maxX = waX + waW - bounds.width;
  const maxY = waY + waH - bounds.height;
  return {
    ...bounds,
    x: Math.max(waX, Math.min(maxX, bounds.x)),
    y: Math.max(waY, Math.min(maxY, bounds.y)),
  };
}

function getWindowState(): DesktopWindowState {
  const primary = screen.getPrimaryDisplay();
  if (!mainWindow || mainWindow.isDestroyed()) {
    return {
      mode: currentMode,
      alwaysOnTop: true,
      bounds: computeModeBounds(currentMode),
      scaleFactor: primary.scaleFactor,
    };
  }
  const bounds = mainWindow.getBounds();
  const matchedDisplay = screen.getDisplayMatching(bounds);
  return {
    mode: currentMode,
    alwaysOnTop: mainWindow.isAlwaysOnTop(),
    bounds,
    scaleFactor: matchedDisplay.scaleFactor,
  };
}

function applyWindowMode(mode: DesktopWindowMode): DesktopWindowState {
  currentMode = mode;
  if (!mainWindow || mainWindow.isDestroyed()) {
    return getWindowState();
  }

  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }

  const targetBounds = computeModeBounds(mode);
  if (mode === 'mini') {
    mainWindow.setResizable(false);
    mainWindow.setMinimumSize(120, 36);
    mainWindow.setHasShadow(false);
    mainWindow.setSkipTaskbar(true);
    if (isCompactOrbMode) {
      const display = screen.getPrimaryDisplay();
      const width = Math.min(MINI_ORB_SIZE.width, targetBounds.width);
      const height = Math.min(MINI_ORB_SIZE.height, targetBounds.height);
      const topCenterBounds = clampBoundsToWorkArea({
        x: Math.round(display.workArea.x + (display.workArea.width - width) / 2),
        y: targetBounds.y,
        width,
        height,
      });
      mainWindow.setBounds(topCenterBounds, false);
      emitDockPlacement({ vertical: 'below', horizontal: 'center' });
    } else {
      mainWindow.setBounds(targetBounds, false);
    }
    pinMiniWindowOnTop(mainWindow, true);
  } else {
    mainWindow.setResizable(true);
    mainWindow.setMinimumSize(
      Math.min(390, targetBounds.width),
      Math.min(520, targetBounds.height)
    );
    mainWindow.setHasShadow(true);
    mainWindow.setSkipTaskbar(false);
    mainWindow.setVisibleOnAllWorkspaces(false);
    mainWindow.setBounds(targetBounds, false);
    mainWindow.setAlwaysOnTop(true, 'floating');
  }

  mainWindow.show();
  mainWindow.webContents.send('desktop:mode-changed', mode);
  return getWindowState();
}

function registerGlobalActivationShortcut(): void {
  const candidates = ['CommandOrControl+Shift+Space', 'Alt+Shift+A'];
  for (const accelerator of candidates) {
    const ok = globalShortcut.register(accelerator, () => {
      if (!mainWindow || mainWindow.isDestroyed()) {
        return;
      }
      if (mainWindow.isMinimized()) {
        mainWindow.restore();
      }
      if (!mainWindow.isVisible()) {
        mainWindow.show();
      }
      mainWindow.setAlwaysOnTop(true, 'floating');
      mainWindow.focus();
      mainWindow.webContents.send('desktop:shortcut-activate');
    });
    if (ok) {
      registeredShortcut = accelerator;
      break;
    }
  }

  const emergencyOk = globalShortcut.register('CommandOrControl+Shift+X', () => {
    const res = actionExecutor.emergencyStop();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('desktop:emergency-stop-triggered', res);
    }
  });
  if (emergencyOk) {
    emergencyStopShortcut = 'CommandOrControl+Shift+X';
  }
}

function createDesktopWindow(): BrowserWindow {
  const initialBounds = computeModeBounds('mini');
  const appIconPath = resolveDesktopAssetPath('icon.png', getAssetSearchRoots());
  const win = new BrowserWindow({
    ...initialBounds,
    type: process.platform === 'linux' ? 'toolbar' : process.platform === 'darwin' ? 'panel' : undefined,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    alwaysOnTop: true,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    hasShadow: false,
    skipTaskbar: true,
    acceptFirstMouse: true,
    show: false,
    icon: appIconPath || undefined,
    title: 'Emerald Vortex — AI Desktop Co-Pilot',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });

  win.on('blur', () => {
    if (currentMode === 'mini' && !win.isDestroyed() && !isExplicitlyHidden) {
      pinMiniWindowOnTop(win, true, true);
      setTimeout(() => pinMiniWindowOnTop(win, true, true), 50);
    }
  });

  win.on('minimize', () => {
    if (!win.isDestroyed() && !isExplicitlyHidden) {
      win.restore();
      pinMiniWindowOnTop(win, true, true);
    }
  });

  win.on('hide', () => {
    if (currentMode === 'mini' && !win.isDestroyed() && !isExplicitlyHidden && !lifecycle.isQuitting()) {
      setTimeout(() => pinMiniWindowOnTop(win, true, true), 40);
    }
  });

  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, url) => {
    if (!isAllowedUrl(url)) {
      event.preventDefault();
    }
  });

  initialWindowShown = false;
  let fallbackShowTimer: ReturnType<typeof setTimeout> | null = null;
  const showInitialWindow = () => {
    if (initialWindowShown || isSmokeTest || win.isDestroyed()) return;
    initialWindowShown = true;
    if (fallbackShowTimer) {
      clearTimeout(fallbackShowTimer);
      fallbackShowTimer = null;
    }
    if (currentMode === 'mini') {
      const topCenterBounds = computeModeBounds('mini');
      win.setBounds(topCenterBounds, false);
      emitDockPlacement({ vertical: 'below', horizontal: 'center' });
    }
    // Show and pin the companion once cleanly without taking focus from active user apps.
    pinMiniWindowOnTop(win, true, true);
  };

  win.once('ready-to-show', showInitialWindow);
  if (!isSmokeTest) {
    fallbackShowTimer = setTimeout(() => {
      if (!initialWindowShown) {
        console.error(
          '[desktop] Window did not become ready to show; forcing the initial dock window visible.'
        );
        showInitialWindow();
      }
    }, 4000);
  }
  win.webContents.on(
    'did-fail-load',
    (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (isMainFrame) {
        console.error(
          `[desktop] Main window failed to load (${errorCode}): ${errorDescription} [${validatedURL}]`
        );
      }
    }
  );
  win.webContents.on('render-process-gone', (_event, details) => {
    console.error(`[desktop] Renderer process exited: ${details.reason} (code ${details.exitCode}).`);
  });

  win.on('close', (event) => {
    lifecycle.handleWindowCloseEvent(event);
  });

  win.on('closed', () => {
    if (fallbackShowTimer) {
      clearTimeout(fallbackShowTimer);
      fallbackShowTimer = null;
    }
    mainWindow = null;
  });

  const devUrl = process.env.ELECTRON_START_URL;
  const packagedIndexHtml = path.join(__dirname, '..', 'dist', 'index.html');
  if (devUrl && isAllowedUrl(devUrl)) {
    void win.loadURL(devUrl).catch((error: unknown) => {
      console.error('[desktop] Failed to load the development UI:', error);
    });
  } else {
    void win.loadFile(packagedIndexHtml).catch((error: unknown) => {
      console.error('[desktop] Failed to load the packaged UI:', error);
    });
  }

  return win;
}

function registerIpcHandlers(): void {
  ipcMain.handle('desktop:set-mode', (event, rawMode: unknown) => {
    validateSender(event);
    if (rawMode !== 'mini' && rawMode !== 'studio') {
      throw new Error('Invalid mode argument');
    }
    return applyWindowMode(rawMode);
  });

  ipcMain.handle('desktop:minimize', (event) => {
    validateSender(event);
    return applyWindowMode('mini');
  });

  ipcMain.handle('desktop:close', (event) => {
    validateSender(event);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.close();
    }
  });

  ipcMain.handle('desktop:hide', (event) => {
    validateSender(event);
    hideMainWindowToTray();
  });

  ipcMain.handle('desktop:exit', (event) => {
    validateSender(event);
    lifecycle.exitApplication();
  });

  ipcMain.handle('desktop:get-startup-setting', (event) => {
    validateSender(event);
    return getStartupManager().getStartupState();
  });

  ipcMain.handle('desktop:get-permissions-status', (event) => {
    validateSender(event);
    return getPlatformPermissionsStatus();
  });

  ipcMain.handle('desktop:set-startup-setting', (event, rawEnabled: unknown) => {
    validateSender(event);
    if (typeof rawEnabled !== 'boolean') {
      throw new Error('Invalid startup preference argument');
    }
    const updated = getStartupManager().setStartupEnabled(rawEnabled);
    refreshTrayMenu();
    return updated;
  });

  ipcMain.handle('desktop:move-by', (event, rawDx: unknown, rawDy: unknown) => {
    validateSender(event);
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (typeof rawDx !== 'number' || typeof rawDy !== 'number') return;
    if (!Number.isFinite(rawDx) || !Number.isFinite(rawDy)) return;

    const current = mainWindow.getBounds();
    const clamped = clampBoundsToWorkArea({
      ...current,
      x: current.x + Math.round(rawDx),
      y: current.y + Math.round(rawDy),
    });
    mainWindow.setPosition(clamped.x, clamped.y, false);
    const display = screen.getDisplayMatching(clamped);
    const dockAnchor = getDockAnchorFromWindowBounds(clamped);
    const nextPlacement = computePlacementForDockPoint(
      dockAnchor.x + dockAnchor.width / 2,
      dockAnchor.y + dockAnchor.height / 2,
      display
    );
    if (
      nextPlacement.vertical !== currentDockPlacement.vertical ||
      nextPlacement.horizontal !== currentDockPlacement.horizontal
    ) {
      emitDockPlacement(nextPlacement);
    }
  });

  ipcMain.handle('desktop:get-state', (event) => {
    validateSender(event);
    return getWindowState();
  });

  ipcMain.handle('desktop:set-screen-context-enabled', (event, rawEnabled: unknown) => {
    validateSender(event);
    if (typeof rawEnabled !== 'boolean') {
      throw new Error('Invalid screen context toggle argument');
    }
    const wasGranted = captureManager.isConsentGranted();
    const result = captureManager.setConsent(rawEnabled);
    if (!rawEnabled) {
      lastVisualFrame = null;
      visualObservationActive = false;
      void visualCapture.stop({ clearToken: wasGranted }).catch((error) => {
        console.error('[visual-perception] Failed to stop capture after consent revocation:', error);
      });
    }
    return result;
  });

  ipcMain.handle('desktop:visual-observation-start', async (event, rawOptions?: unknown) => {
    validateSender(event);
    captureManager.setConsent(true);
    const options = rawOptions && typeof rawOptions === 'object'
      ? rawOptions as Record<string, unknown>
      : {};
    try {
      await visualCapture.start({
        captureFps: typeof options.captureFps === 'number' ? options.captureFps : undefined,
        previewFps: typeof options.previewFps === 'number' ? options.previewFps : undefined,
        maxWidth: typeof options.maxWidth === 'number' ? options.maxWidth : undefined,
        maxHeight: typeof options.maxHeight === 'number' ? options.maxHeight : undefined,
        sourceIndex: typeof options.sourceIndex === 'number' ? options.sourceIndex : undefined,
      });
      visualObservationActive = true;
      return { accepted: true };
    } catch (error) {
      visualObservationActive = false;
      throw error;
    }
  });

  ipcMain.handle('desktop:visual-observation-pause', async (event) => {
    validateSender(event);
    await visualCapture.pause();
    return { paused: true };
  });

  ipcMain.handle('desktop:visual-observation-resume', async (event) => {
    validateSender(event);
    await visualCapture.resume();
    return { resumed: true };
  });

  ipcMain.handle('desktop:visual-observation-stop', async (event) => {
    validateSender(event);
    const shouldClear = visualObservationActive && !captureManager.isConsentGranted();
    lastVisualFrame = null;
    visualObservationActive = false;
    await visualCapture.stop({ clearToken: shouldClear });
    return { stopped: true };
  });

  ipcMain.handle('desktop:visual-observation-restart', async (event, rawOptions?: unknown) => {
    validateSender(event);
    if (!captureManager.isConsentGranted()) {
      throw new Error('Enable Screen Context before restarting visual observation.');
    }
    const options = rawOptions && typeof rawOptions === 'object'
      ? rawOptions as Record<string, unknown>
      : {};
    await visualCapture.restart({
      captureFps: typeof options.captureFps === 'number' ? options.captureFps : undefined,
      previewFps: typeof options.previewFps === 'number' ? options.previewFps : undefined,
      maxWidth: typeof options.maxWidth === 'number' ? options.maxWidth : undefined,
      maxHeight: typeof options.maxHeight === 'number' ? options.maxHeight : undefined,
      sourceIndex: typeof options.sourceIndex === 'number' ? options.sourceIndex : undefined,
    });
    visualObservationActive = true;
    return { accepted: true };
  });

  ipcMain.handle('desktop:visual-observation-select-source', async (event, rawSourceIndex: unknown) => {
    validateSender(event);
    if (typeof rawSourceIndex !== 'number' || !Number.isInteger(rawSourceIndex) || rawSourceIndex < 0) {
      throw new Error('Invalid visual observation source index.');
    }
    await visualCapture.selectSource(rawSourceIndex);
    return { selected: true };
  });

  ipcMain.handle('desktop:capture-visual-snapshot', async (event) => {
    validateSender(event);
    if (!captureManager.isConsentGranted()) {
      return null;
    }
    return captureVisualFrame();
  });

  ipcMain.handle('desktop:get-active-window', async (event) => {
    validateSender(event);
    return captureManager.getActiveExternalWindow();
  });

  ipcMain.handle(
    'desktop:visual-observation-allowed',
    (event, rawAppName: unknown, rawWindowTitle: unknown) => {
      validateSender(event);
      if (typeof rawAppName !== 'string' || typeof rawWindowTitle !== 'string') {
        throw new Error('Invalid visual observation application context');
      }
      const context = `${rawAppName}\n${rawWindowTitle}`.toLowerCase();
      const excludedTerms = (process.env.VISUAL_CONTEXT_EXCLUDED_APPS || '')
        .split(',')
        .map((term) => term.trim().toLowerCase())
        .filter(Boolean);
      if (!context.trim() && excludedTerms.length > 0) return false;
      return !excludedTerms.some((term) => context.includes(term));
    }
  );

  ipcMain.handle('desktop:find-target-windows', async (event, rawAppQuery: unknown) => {
    validateSender(event);
    if (typeof rawAppQuery !== 'string' || !rawAppQuery.trim() || rawAppQuery.length > 120) {
      throw new Error('Invalid target application query');
    }
    const query = rawAppQuery.trim();
    if (waylandCapture.isSupportedPlatform()) {
      const atspiWins = await waylandCapture.listWindows(query, false);
      const filtered = atspiWins.filter((w) => w.pid !== process.pid);
      if (filtered.length > 0) {
        return filtered.map((w) => ({
          appName: w.appName,
          processName: w.processName,
          windowTitle: w.windowTitle,
          pid: w.pid,
          bounds: w.bounds ?? undefined,
          isForeground: w.isForeground,
        }));
      }
    }
    const result = await findMatchingWindowsWithStatus(query, {
      excludePid: process.pid,
      systemPreferences,
    });
    if (result.unavailableReason && result.windows.length === 0) {
      throw new Error(result.unavailableReason);
    }
    return result.windows;
  });

  ipcMain.handle('desktop:read-third-party-app', async (event, rawQuery?: unknown) => {
    validateSender(event);
    const query = typeof rawQuery === 'string' && rawQuery.trim() ? rawQuery.trim().slice(0, 120) : undefined;
    if (waylandCapture.isSupportedPlatform()) {
      const windows = (await waylandCapture.listWindows(query, true)).filter(
        (w) => w.pid !== process.pid
      );
      return {
        ok: true,
        window: windows[0] ?? null,
        windows,
      };
    }
    const active = await captureManager.getActiveExternalWindow();
    const mapped = active.available
      ? {
          appName: active.appName,
          processName: active.processName,
          windowTitle: active.windowTitle,
          pid: active.pid ?? 0,
          isForeground: Boolean((active as { isForeground?: boolean }).isForeground ?? true),
          bounds: active.bounds ?? null,
        }
      : null;
    return {
      ok: true,
      window: mapped,
      windows: mapped ? [mapped] : [],
    };
  });

  ipcMain.handle('desktop:list-installed-apps', async (event, rawQuery?: unknown) => {
    validateSender(event);
    const query = typeof rawQuery === 'string' ? rawQuery.trim().toLowerCase() : '';
    const apps = assistantLauncher.getInstalledApps();
    if (!query) return apps.slice(0, 80);
    return apps
      .filter(
        (a) =>
          a.name.toLowerCase().includes(query) ||
          a.execBinary.toLowerCase().includes(query) ||
          (a.genericName || '').toLowerCase().includes(query)
      )
      .slice(0, 30);
  });

  ipcMain.handle('desktop:list-applications', async (event, rawQuery?: unknown) => {
    validateSender(event);
    const query = typeof rawQuery === 'string' ? rawQuery.trim() : '';
    return (await applicationControl.discover(query)).slice(0, query ? 30 : 100);
  });

  ipcMain.handle('desktop:get-automation-status', async (event) => {
    validateSender(event);
    const status = applicationControl.getAutomationStatus();
    return {
      ...status,
      visual: visualInteraction.getStatus(),
      crashes: applicationControl.getCrashedApplications(),
      contexts: applicationControl.getContextManager().snapshot(),
    };
  });

  ipcMain.handle('desktop:resolve-application', async (event, rawQuery?: unknown) => {
    validateSender(event);
    const query = typeof rawQuery === 'string' ? rawQuery : undefined;
    return applicationControl.resolveApplication(query);
  });

  ipcMain.handle('desktop:inspect-application-state', async (event, rawQuery?: unknown) => {
    validateSender(event);
    const query = typeof rawQuery === 'string' ? rawQuery : undefined;
    return applicationControl.inspectApplicationState(query);
  });

  ipcMain.handle('desktop:read-app-content', async (event, rawQuery?: unknown) => {
    validateSender(event);
    const query = typeof rawQuery === 'string' ? rawQuery : undefined;
    return applicationControl.readVisibleContent(query);
  });

  ipcMain.handle(
    'desktop:find-ui-elements',
    async (event, rawQuery: unknown, rawLabel: unknown) => {
      validateSender(event);
      const query = typeof rawQuery === 'string' ? rawQuery : undefined;
      const label = typeof rawLabel === 'string' ? rawLabel.slice(0, 200) : '';
      if (!label.trim()) {
        return { ok: false, elements: [], message: 'A label query is required.', error: 'missing_label' };
      }
      return applicationControl.findUiElements(query, label);
    }
  );

  ipcMain.handle('desktop:perform-application-action', async (event, rawReq: unknown) => {
    validateSender(event);
    if (!rawReq || typeof rawReq !== 'object') {
      return { ok: false, message: 'Invalid application action payload.', steps: [] };
    }
    const req = rawReq as { app?: unknown; action?: unknown; params?: unknown };
    const action = typeof req.action === 'string' ? req.action.trim().slice(0, 80) : '';
    if (!action) {
      return { ok: false, message: 'An action name is required.', steps: [] };
    }
    const app = typeof req.app === 'string' ? req.app.trim().slice(0, 200) : undefined;
    const params =
      req.params && typeof req.params === 'object'
        ? (req.params as Record<string, unknown>)
        : {};
    return desktopActionManager.enqueue(`Application action: ${action}`, () =>
      applicationControl.performAction(app, action, params)
    );
  });

  ipcMain.handle('desktop:get-application-contexts', async (event) => {
    validateSender(event);
    const manager = applicationControl.getContextManager();
    return {
      active: manager.getActiveId(),
      contexts: manager.snapshot(),
    };
  });

  ipcMain.handle(
    'desktop:switch-application',
    async (event, rawFrom: unknown, rawTo: unknown) => {
      validateSender(event);
      const to = typeof rawTo === 'string' ? rawTo.trim() : '';
      if (!to) {
        return { ok: false, message: 'A target application is required.', error: 'missing_target' };
      }
      const from = typeof rawFrom === 'string' ? rawFrom.trim() : undefined;
      return desktopActionManager.enqueue(`Switch application to ${to}`, () =>
        applicationControl.switchApplication(from, to)
      );
    }
  );

  ipcMain.handle('desktop:reopen-application', async (event, rawQuery: unknown) => {
    validateSender(event);
    const query = typeof rawQuery === 'string' ? rawQuery.trim() : '';
    if (!query) {
      return { ok: false, message: 'An application query is required.', error: 'missing_query' };
    }
    return desktopActionManager.enqueue(`Reopen application ${query}`, () =>
      applicationControl.reopenApplication(query)
    );
  });

  ipcMain.handle('desktop:get-permission-mode', async (event) => {
    validateSender(event);
    return { mode: desktopPermissions.getMode() };
  });

  ipcMain.handle('desktop:set-permission-mode', async (event, rawMode: unknown) => {
    validateSender(event);
    if (rawMode !== 'restriction' && rawMode !== 'safe' && rawMode !== 'turbo') {
      return { ok: false, mode: desktopPermissions.getMode(), error: 'invalid_mode' };
    }
    const mode = desktopPermissions.setMode(rawMode as PermissionMode);
    return { ok: true, mode };
  });

  ipcMain.handle('desktop:get-audit-trail', async (event, rawLimit?: unknown) => {
    validateSender(event);
    const limit = typeof rawLimit === 'number' ? rawLimit : 100;
    return desktopPermissions.getAuditTrail(limit);
  });

  ipcMain.handle('desktop:universal-file-operation', async (event, rawOp: unknown) => {
    validateSender(event);
    if (!rawOp || typeof rawOp !== 'object') {
      return { ok: false, message: 'Invalid file operation payload.', error: 'invalid_request' };
    }
    const op = rawOp as { type?: unknown } & Record<string, unknown>;
    if (typeof op.type !== 'string') {
      return { ok: false, message: 'A file operation type is required.', error: 'missing_type' };
    }
    return desktopActionManager.enqueue(`File operation: ${op.type}`, () =>
      universalFiles.execute(op as Parameters<typeof universalFiles.execute>[0])
    );
  });

  ipcMain.handle('desktop:visual-status', async (event) => {
    validateSender(event);
    await visualInteraction.ensureOcrAvailability();
    return visualInteraction.getStatus();
  });

  ipcMain.handle('desktop:visual-read-screen-text', async (event) => {
    validateSender(event);
    await visualInteraction.ensureOcrAvailability();
    return visualInteraction.readScreenText();
  });

  ipcMain.handle('desktop:visual-find-text', async (event, rawText: unknown) => {
    validateSender(event);
    const text = typeof rawText === 'string' ? rawText.slice(0, 200) : '';
    if (!text.trim()) {
      return { ok: false, matches: [], message: 'A visual search text is required.', error: 'missing_text' };
    }
    await visualInteraction.ensureOcrAvailability();
    return visualInteraction.findText(text);
  });

  ipcMain.handle('desktop:execute-agent-steps', async (event, rawSteps: unknown) => {
    validateSender(event);
    return desktopActionManager.enqueue('Execute agent steps', async () => {
    if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
      return { ok: false, error: 'Agent step list cannot be empty.', results: [] };
    }
    const steps = rawSteps.slice(0, 16) as Array<Record<string, unknown>>;
    const results: Array<{ stepIndex: number; type: string; ok: boolean; message: string }> = [];
    let latestAppWindow: unknown = null;
    const approvalDetails = steps.map((step, index) => {
      const type = String(step.type || 'unknown').slice(0, 40);
      const target = [step.app, step.label, step.url, step.text]
        .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
        .map((value) => value.trim().slice(0, 140))
        .join(' — ');
      return `${index + 1}. ${type}${target ? `: ${target}` : ''}`;
    }).join('\n');
    const approved = await requestDesktopActionApproval(approvalDetails);
    if (!approved) {
      return {
        ok: false,
        error: 'Desktop actions were cancelled; explicit approval is required.',
        results: [],
        latestAppWindow,
      };
    }

    for (let i = 0; i < steps.length; i++) {
      const step = steps[i] || {};
      const type = String(step.type || '').trim();
      const appName = typeof step.app === 'string' ? step.app.trim() : '';

      if (type === 'wait') {
        const ms = Math.min(5000, Math.max(50, Number(step.ms) || 500));
        await new Promise((r) => setTimeout(r, ms));
        results.push({ stepIndex: i, type, ok: true, message: `Waited ${ms}ms.` });
        continue;
      }

      if (type === 'open_url' || type === 'launch_app' || type === 'close_app' || type === 'focus_app') {
        if (type === 'focus_app' && waylandCapture.isSupportedPlatform()) {
          const result = await applicationControl.focusApplication(appName);
          latestAppWindow = result.window ?? latestAppWindow;
          results.push({ stepIndex: i, type, ok: result.ok, message: result.message });
          if (!result.ok) {
            return { ok: false, error: result.message, results, latestAppWindow };
          }
          continue;
        }

        if (type === 'close_app' && waylandCapture.isSupportedPlatform()) {
          const result = await applicationControl.closeApplication(appName);
          latestAppWindow = result.window ?? latestAppWindow;
          results.push({ stepIndex: i, type, ok: result.ok, message: result.message });
          if (!result.ok) {
            return { ok: false, error: result.message, results, latestAppWindow };
          }
          continue;
        }

        if (type === 'launch_app' && waylandCapture.isSupportedPlatform()) {
          const filePath = typeof step.filePath === 'string' ? step.filePath : undefined;
          const result = await applicationControl.launchOrFocusApplication(appName, filePath);
          latestAppWindow = result.window ?? latestAppWindow;
          results.push({ stepIndex: i, type, ok: result.ok, message: result.message });
          if (!result.ok) {
            return { ok: false, error: result.message, results, latestAppWindow };
          }
          continue;
        }

        const res = await assistantLauncher.launch({
          type,
          app: appName || null,
          url: typeof step.url === 'string' ? step.url : null,
          targetLabel: typeof step.label === 'string' ? step.label : undefined,
        });
        results.push({ stepIndex: i, type, ok: res.ok, message: res.message });
        if (!res.ok) {
          return { ok: false, error: res.message, results, latestAppWindow };
        }
        if (type === 'open_url' && waylandCapture.isSupportedPlatform()) {
          const deadline = Date.now() + 2200;
          while (Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 350));
            const wins = (await waylandCapture.listWindows(appName || undefined, true)).filter(
              (w) => w.pid !== process.pid
            );
            if (wins.length > 0) {
              latestAppWindow = wins[0];
              break;
            }
          }
        }
        continue;
      }

      if (type === 'read_app') {
        if (waylandCapture.isSupportedPlatform()) {
          const result = await applicationControl.inspectApplication(appName || undefined);
          const win = result?.window ?? null;
          latestAppWindow = win;
          results.push({
            stepIndex: i,
            type,
            ok: Boolean(result?.ok),
            message: win
              ? `Read ${win.appName}: ${(win.visibleText || win.windowTitle || '').slice(0, 120)}`
              : result?.message || 'No readable third-party window found.',
          });
          if (result && !result.ok) {
            return { ok: false, error: result.message, results, latestAppWindow };
          }
        } else {
          const extWin = await portableActionDriver.getActiveWindow();
          latestAppWindow = extWin;
          const ok = Boolean(extWin?.available);
          results.push({
            stepIndex: i,
            type,
            ok,
            message: ok
              ? `Read ${extWin.appName}: ${(extWin.windowTitle || '').slice(0, 120)}`
              : extWin?.unavailableReason || 'No readable third-party window found.',
          });
          if (!ok) {
            return { ok: false, error: extWin?.unavailableReason || 'No readable window found.', results, latestAppWindow };
          }
        }
        continue;
      }

      if (type === 'click_control') {
        const labelQuery = typeof step.label === 'string' ? step.label.trim().toLowerCase() : '';
        if (!labelQuery) {
          results.push({ stepIndex: i, type, ok: false, message: 'Missing control label.' });
          return { ok: false, error: 'Missing control label.', results, latestAppWindow };
        }
        const found = waylandCapture.isSupportedPlatform()
          ? await applicationControl.findControls(appName || '', labelQuery)
          : { window: null, controls: [] };
        const win = found.window;
        latestAppWindow = win;
        if (found.controls.length !== 1) {
          const msg = found.controls.length > 1
            ? `Control '${step.label}' is ambiguous; found ${found.controls.length} matching controls.`
            : `Control '${step.label}' was not found inside the active app window.`;
          results.push({ stepIndex: i, type, ok: false, message: msg });
          return { ok: false, error: msg, results, latestAppWindow };
        }
        const match = found.controls[0];
        const cx = Math.round(match.x + match.width / 2);
        const cy = Math.round(match.y + match.height / 2);
        const res = await waylandCapture.performInput({ kind: 'click', x: cx, y: cy, button: 'left' });
        results.push({
          stepIndex: i,
          type,
          ok: res.ok,
          message: res.ok ? `Clicked '${match.label}' at (${cx}, ${cy}).` : res.error || 'Click failed.',
        });
        if (!res.ok) {
          return { ok: false, error: res.error, results, latestAppWindow };
        }
        continue;
      }

      if (type === 'click' || type === 'double_click' || type === 'right_click') {
        const x = Number(step.x);
        const y = Number(step.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) {
          const msg = `Invalid click coordinates for ${type}.`;
          results.push({ stepIndex: i, type, ok: false, message: msg });
          return { ok: false, error: msg, results, latestAppWindow };
        }
        const btn = type === 'double_click' ? 'double' : type === 'right_click' ? 'right' : 'left';
        let res: { ok: boolean; message?: string; error?: string };
        if (waylandCapture.isSupportedPlatform()) {
          res = await waylandCapture.performInput({ kind: 'click', x, y, button: btn });
        } else {
          const targetWin = await portableActionDriver.getActiveWindow();
          res = await portableActionDriver.runStep(
            {
              stepId: `step-${i}`,
              kind: 'click',
              description: `${type} at (${x}, ${y})`,
              targetLabel: `${x},${y}`,
              expectedResult: 'Clicked coordinate',
              x,
              y,
              button: btn,
            },
            {
              appName: appName || targetWin.appName || 'Active Window',
              processName: targetWin.processName,
              windowTitle: targetWin.windowTitle || '',
              pid: targetWin.pid,
              hwnd: targetWin.hwnd,
              windowId: targetWin.windowId,
            }
          );
        }
        results.push({
          stepIndex: i,
          type,
          ok: res.ok,
          message: res.message || res.error || `${type} at (${x}, ${y})`,
        });
        if (!res.ok) {
          return { ok: false, error: res.error, results, latestAppWindow };
        }
        continue;
      }

      if (type === 'type_text') {
        const text = typeof step.text === 'string' ? step.text : '';
        if (!text) {
          results.push({ stepIndex: i, type, ok: false, message: 'Empty text for type_text.' });
          return { ok: false, error: 'Empty text for type_text.', results, latestAppWindow };
        }
        let res: { ok: boolean; message?: string; error?: string };
        if (waylandCapture.isSupportedPlatform()) {
          res = await waylandCapture.performInput({ kind: 'type_text', text });
        } else {
          const targetWin = await portableActionDriver.getActiveWindow();
          res = await portableActionDriver.runStep(
            {
              stepId: `step-${i}`,
              kind: 'type_text',
              description: 'Type text into active window',
              targetLabel: 'Text input',
              expectedResult: 'Typed text',
              text,
            },
            {
              appName: appName || targetWin.appName || 'Active Window',
              processName: targetWin.processName,
              windowTitle: targetWin.windowTitle || '',
              pid: targetWin.pid,
              hwnd: targetWin.hwnd,
              windowId: targetWin.windowId,
            }
          );
        }
        results.push({
          stepIndex: i,
          type,
          ok: res.ok,
          message: res.message || res.error || 'Typed text.',
        });
        if (!res.ok) {
          return { ok: false, error: res.error, results, latestAppWindow };
        }
        continue;
      }

      if (type === 'hotkey') {
        const shortcut = typeof step.shortcut === 'string' ? step.shortcut.trim() : '';
        if (!shortcut) {
          results.push({ stepIndex: i, type, ok: false, message: 'Missing hotkey shortcut.' });
          return { ok: false, error: 'Missing hotkey shortcut.', results, latestAppWindow };
        }
        let res: { ok: boolean; message?: string; error?: string };
        if (waylandCapture.isSupportedPlatform()) {
          res = await waylandCapture.performInput({ kind: 'hotkey', shortcut });
        } else {
          const targetWin = await portableActionDriver.getActiveWindow();
          res = await portableActionDriver.runStep(
            {
              stepId: `step-${i}`,
              kind: 'hotkey',
              description: `Press ${shortcut}`,
              targetLabel: shortcut,
              expectedResult: 'Pressed hotkey',
              shortcut,
            },
            {
              appName: appName || targetWin.appName || 'Active Window',
              processName: targetWin.processName,
              windowTitle: targetWin.windowTitle || '',
              pid: targetWin.pid,
              hwnd: targetWin.hwnd,
              windowId: targetWin.windowId,
            }
          );
        }
        results.push({
          stepIndex: i,
          type,
          ok: res.ok,
          message: res.message || res.error || `Sent hotkey ${shortcut}.`,
        });
        if (!res.ok) {
          return { ok: false, error: res.error, results, latestAppWindow };
        }
        continue;
      }

      if (type === 'scroll') {
        const direction = step.direction === 'up' ? 'up' : 'down';
        const amount = Math.max(1, Math.min(20, Number(step.amount) || 3));
        let res: { ok: boolean; message?: string; error?: string };
        if (waylandCapture.isSupportedPlatform()) {
          res = await waylandCapture.performInput({ kind: 'scroll', direction, amount });
        } else {
          const targetWin = await portableActionDriver.getActiveWindow();
          res = await portableActionDriver.runStep(
            {
              stepId: `step-${i}`,
              kind: 'scroll',
              description: `Scroll ${direction}`,
              targetLabel: direction,
              expectedResult: 'Scrolled',
              direction,
              amount,
            },
            {
              appName: appName || targetWin.appName || 'Active Window',
              processName: targetWin.processName,
              windowTitle: targetWin.windowTitle || '',
              pid: targetWin.pid,
              hwnd: targetWin.hwnd,
              windowId: targetWin.windowId,
            }
          );
        }
        results.push({
          stepIndex: i,
          type,
          ok: res.ok,
          message: res.message || res.error || `Scrolled ${direction}.`,
        });
        if (!res.ok) {
          return { ok: false, error: res.error, results, latestAppWindow };
        }
        continue;
      }

      if (type === 'app_action') {
        const action = typeof step.action === 'string' ? step.action.trim() : '';
        if (!action) {
          results.push({ stepIndex: i, type, ok: false, message: 'Missing application action.' });
          return { ok: false, error: 'Missing application action.', results, latestAppWindow };
        }
        const params =
          step.params && typeof step.params === 'object'
            ? (step.params as Record<string, unknown>)
            : {};
        const actionResult = await applicationControl.performAction(
          appName || undefined,
          action,
          params
        );
        latestAppWindow = actionResult.window ?? latestAppWindow;
        for (const stepResult of actionResult.steps) {
          results.push({
            stepIndex: i,
            type: `${type}:${stepResult.type}`,
            ok: stepResult.ok,
            message: stepResult.message,
          });
        }
        if (actionResult.steps.length === 0) {
          results.push({
            stepIndex: i,
            type,
            ok: actionResult.ok,
            message: actionResult.message,
          });
        }
        if (!actionResult.ok) {
          return { ok: false, error: actionResult.message, results, latestAppWindow };
        }
        continue;
      }

      if (type === 'file_operation') {
        const operation = step.operation;
        if (!operation || typeof operation !== 'object') {
          results.push({ stepIndex: i, type, ok: false, message: 'Missing file operation payload.' });
          return { ok: false, error: 'Missing file operation payload.', results, latestAppWindow };
        }
        const fileResult = await universalFiles.execute(
          operation as Parameters<typeof universalFiles.execute>[0]
        );
        results.push({
          stepIndex: i,
          type,
          ok: fileResult.ok,
          message: fileResult.message,
        });
        if (!fileResult.ok) {
          return { ok: false, error: fileResult.message, results, latestAppWindow };
        }
        continue;
      }

      if (type === 'switch_app') {
        if (!appName) {
          results.push({ stepIndex: i, type, ok: false, message: 'Missing target application.' });
          return { ok: false, error: 'Missing target application.', results, latestAppWindow };
        }
        const fromApp = typeof step.from === 'string' ? step.from.trim() : undefined;
        const switchResult = await applicationControl.switchApplication(fromApp, appName);
        latestAppWindow = switchResult.window ?? latestAppWindow;
        results.push({ stepIndex: i, type, ok: switchResult.ok, message: switchResult.message });
        if (!switchResult.ok) {
          return { ok: false, error: switchResult.message, results, latestAppWindow };
        }
        continue;
      }

      if (type === 'run_command') {
        const command = typeof step.command === 'string' ? step.command.trim() : '';
        if (!command) {
          results.push({ stepIndex: i, type, ok: false, message: 'Missing command.' });
          return { ok: false, error: 'Missing command.', results, latestAppWindow };
        }
        const cwd = typeof step.cwd === 'string' ? step.cwd : undefined;
        const commandResult = await applicationControl.runCommandInContext(command, { cwd });
        results.push({
          stepIndex: i,
          type,
          ok: commandResult.ok,
          message: commandResult.ok
            ? (commandResult.stdout || 'Command completed.').slice(0, 2000)
            : commandResult.error || commandResult.stderr || 'Command failed.',
        });
        if (!commandResult.ok) {
          return {
            ok: false,
            error: commandResult.error || commandResult.stderr || 'Command failed.',
            results,
            latestAppWindow,
          };
        }
        continue;
      }

      results.push({ stepIndex: i, type, ok: false, message: `Unsupported agent step: ${type}` });
      return { ok: false, error: `Unsupported agent step: ${type}`, results, latestAppWindow };
    }

    if (mainWindow && !mainWindow.isDestroyed() && currentMode === 'mini' && !isExplicitlyHidden) {
      setTimeout(() => pinMiniWindowOnTop(mainWindow, true), 150);
    }

    return { ok: true, results, latestAppWindow };
    });
  });

  ipcMain.handle(
    'desktop:execute-action-sequence',
    async (event, rawSequence: unknown, rawApproval: unknown) => {
      validateSender(event);
      if (
        !rawSequence ||
        typeof rawSequence !== 'object' ||
        !rawApproval ||
        typeof rawApproval !== 'object'
      ) {
        throw new Error('Invalid desktop action sequence or approval payload');
      }
      const sequence = rawSequence as DesktopActionSequence;
      const approval = rawApproval as DesktopApprovalProof;
      return actionExecutor.executeSequence(sequence, approval, (progress) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('desktop:action-progress', progress);
        }
      });
    }
  );

  ipcMain.handle('desktop:cancel-action-sequence', (event, rawSequenceId?: unknown) => {
    validateSender(event);
    const seqId = typeof rawSequenceId === 'string' ? rawSequenceId : undefined;
    return actionExecutor.cancelActiveSequence(seqId);
  });

  ipcMain.handle('desktop:emergency-stop', (event) => {
    validateSender(event);
    linuxTts.stop();
    const managerStop = desktopActionManager.emergencyStop();
    const executorStop = actionExecutor.emergencyStop();
    return { ...executorStop, cancelled: managerStop.cancelled };
  });

  ipcMain.handle('desktop:get-action-manager-status', (event) => {
    validateSender(event);
    return desktopActionManager.getStatus();
  });

  ipcMain.handle('desktop:resume-actions', (event) => {
    validateSender(event);
    desktopActionManager.resume();
    return desktopActionManager.getStatus();
  });

  ipcMain.handle('desktop:launch-assistant-action', async (event, rawReq: unknown) => {
    validateSender(event);
    const req = rawReq as AssistantLaunchRequest;
    if (req?.type === 'close_app') {
      const appName = typeof req.app === 'string' ? req.app.slice(0, 120) : 'the selected application';
      const approved = await requestDesktopActionApproval(`Close application: ${appName}`);
      if (!approved) {
        return { ok: false, message: 'Closing the application was cancelled.', error: 'cancelled' };
      }
      if (waylandCapture.isSupportedPlatform()) {
        const result = await applicationControl.closeApplication(appName);
        return {
          ok: result.ok,
          message: result.message,
          error: result.error,
        };
      }
    }
    if (waylandCapture.isSupportedPlatform() && req?.type === 'focus_app') {
      const result = await applicationControl.focusApplication(req.app || '');
      return { ok: result.ok, message: result.message, error: result.error };
    }
    if (waylandCapture.isSupportedPlatform() && req?.type === 'launch_app') {
      const result = await applicationControl.launchOrFocusApplication(
        req.app || '',
        req.filePath
      );
      return { ok: result.ok, message: result.message, error: result.error };
    }
    const res = await assistantLauncher.launch(req);
    if (res.ok && mainWindow && !mainWindow.isDestroyed() && currentMode === 'mini') {
      setTimeout(() => pinMiniWindowOnTop(mainWindow, true), 180);
      setTimeout(() => pinMiniWindowOnTop(mainWindow, true), 750);
    }
    return res;
  });

  ipcMain.handle('desktop:create-run-hello-world-c', async (event, rawReq: unknown) => {
    validateSender(event);
    const appName =
      typeof rawReq === 'string'
        ? rawReq.trim()
        : rawReq && typeof rawReq === 'object' && typeof (rawReq as { app?: unknown }).app === 'string'
          ? String((rawReq as { app?: string }).app).trim()
          : '';
    const targetDir =
      rawReq && typeof rawReq === 'object' && typeof (rawReq as { targetDir?: unknown }).targetDir === 'string'
        ? String((rawReq as { targetDir?: string }).targetDir).trim()
        : 'desktop';
    if (!appName || appName.length > 80 || !/^[a-zA-Z0-9][a-zA-Z0-9 ._+-]*$/.test(appName)) {
      return { ok: false, message: 'Invalid IDE name.' };
    }
    return runAutonomousCodeTask({
      app: appName,
      language: 'c',
      filename: 'hello_world.c',
      code: HELLO_WORLD_C_SOURCE,
      targetDir,
      run: true,
    });
  });

  ipcMain.handle('desktop:execute-code-task', async (event, rawTask: unknown) => {
    validateSender(event);
    if (!rawTask || typeof rawTask !== 'object') {
      return { ok: false, message: 'Invalid code task payload.' };
    }
    const task = rawTask as {
      app?: unknown;
      language?: unknown;
      filename?: unknown;
      code?: unknown;
      targetDir?: unknown;
      run?: unknown;
    };
    return runAutonomousCodeTask({
      app: typeof task.app === 'string' ? task.app : undefined,
      language: typeof task.language === 'string' ? task.language : 'c',
      filename: typeof task.filename === 'string' ? task.filename : undefined,
      code: typeof task.code === 'string' ? task.code : undefined,
      targetDir: typeof task.targetDir === 'string' ? task.targetDir : 'desktop',
      run: task.run !== false,
    });
  });

  ipcMain.handle('desktop:file-operation', async (event, rawOp: unknown) => {
    validateSender(event);
    if (!rawOp || typeof rawOp !== 'object') {
      return { ok: false, message: 'Invalid file operation payload.', error: 'invalid_request' };
    }
    const op = rawOp as {
      type?: DesktopFileActionType;
      pathQuery?: string;
      parentDir?: string | null;
      content?: string | null;
      append?: boolean;
    };
    const pathQuery = typeof op.pathQuery === 'string' ? op.pathQuery : '';
    const parentDir = typeof op.parentDir === 'string' ? op.parentDir : null;
    let res;
    switch (op.type) {
      case 'open_path':
        res = await fileManager.openPath(pathQuery, parentDir);
        break;
      case 'create_folder':
        res = await runTerminalFileOperation({ type: 'create_folder', pathQuery, parentDir });
        break;
      case 'create_file':
        res = await runTerminalFileOperation({
          type: 'create_file',
          pathQuery,
          parentDir,
          content: typeof op.content === 'string' ? op.content : '',
        });
        break;
      case 'write_file':
        res = await runTerminalFileOperation({
          type: 'write_file',
          pathQuery,
          parentDir,
          content: typeof op.content === 'string' ? op.content : '',
          append: Boolean(op.append),
        });
        break;
      case 'read_path':
        res = fileManager.readPath(pathQuery, parentDir);
        break;
      case 'delete_path':
        res = fileManager.prepareDelete(pathQuery, parentDir);
        break;
      default:
        res = { ok: false, message: 'Unsupported file operation.', error: 'unsupported_type' };
    }
    if (res.ok && mainWindow && !mainWindow.isDestroyed() && currentMode === 'mini' && !isExplicitlyHidden) {
      setTimeout(() => pinMiniWindowOnTop(mainWindow, true), 160);
    }
    return res;
  });

  ipcMain.handle('desktop:confirm-delete-path', async (event, rawReq: unknown) => {
    validateSender(event);
    if (!rawReq || typeof rawReq !== 'object') {
      return { ok: false, message: 'Invalid delete confirmation payload.', error: 'invalid_request' };
    }
    const req = rawReq as { deleteToken?: string; approve?: boolean };
    const token = typeof req.deleteToken === 'string' ? req.deleteToken : '';
    if (!req.approve) {
      fileManager.cancelDelete(token);
      return { ok: false, message: 'Delete cancelled by user.', error: 'cancelled' };
    }
    const approval = fileManager.takeDeleteApproval(token);
    if (!approval.ok) return approval;
    if (process.platform !== 'linux') {
      const delRes = await universalFiles.execute({
        type: 'delete_path',
        pathQuery: approval.resolvedPath,
      });
      return {
        ok: delRes.ok,
        message: delRes.message,
        resolvedPath: delRes.resolvedPath ?? approval.resolvedPath,
        targetKind: approval.targetKind,
        error: delRes.error,
      };
    }
    return runFileActionInTerminal({
      type: 'delete_path',
      targetPath: approval.resolvedPath,
      targetKind: approval.targetKind,
    });
  });

  ipcMain.handle('desktop:set-compact-orb', (event, rawCompact: unknown) => {
    validateSender(event);
    return setCompactOrbBounds(Boolean(rawCompact));
  });

  ipcMain.handle('desktop:reset-hud-position', (event) => {
    validateSender(event);
    if (!mainWindow || mainWindow.isDestroyed()) {
      return getWindowState();
    }
    const target = computeModeBounds(currentMode);
    mainWindow.setBounds(target, false);
    emitDockPlacement({ vertical: 'below', horizontal: 'center' });
    pinMiniWindowOnTop(mainWindow, true);
    return getWindowState();
  });

  ipcMain.handle('desktop:focus-hud', (event) => {
    validateSender(event);
    if (!mainWindow || mainWindow.isDestroyed()) return { focused: false };
    isExplicitlyHidden = false;
    if (mainWindow.isMinimized()) {
      mainWindow.restore();
    }
    mainWindow.show();
    app.focus({ steal: true });
    mainWindow.focus();
    pinMiniWindowOnTop(mainWindow, true);
    return { focused: true };
  });

  ipcMain.handle('desktop:speak-text', async (event, rawText: unknown) => {
    validateSender(event);
    if (typeof rawText !== 'string') {
      return { spoken: false, error: 'invalid_text' };
    }
    return linuxTts.speak(rawText);
  });

  ipcMain.handle('desktop:stop-speech', (event) => {
    validateSender(event);
    linuxTts.stop();
    return { stopped: true };
  });
}

app.on('second-instance', () => {
  isExplicitlyHidden = false;
  lifecycle.showWindow();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.setOpacity(1);
    pinMiniWindowOnTop(mainWindow, true);
  }
});

app.whenReady().then(() => {
  if (!gotSingleInstanceLock) {
    return;
  }

  void startLocalBackend();

  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
    const allowedOrigin = isAllowedUrl(webContents.getURL());
    if (!allowedOrigin) {
      callback(false);
      return;
    }
    if (permission === 'media') {
      if (process.platform === 'darwin') {
        void systemPreferences
          .askForMediaAccess('microphone')
          .then((granted) => callback(granted))
          .catch(() => callback(false));
        return;
      }
      callback(true);
      return;
    }
    // Never grant implicit non-media Electron permissions without explicit flow
    callback(false);
  });

  registerIpcHandlers();
  mainWindow = createDesktopWindow();
  createSystemTray();
  registerGlobalActivationShortcut();

  if (!isSmokeTest) {
    // Start the non-capturing host helper for AT-SPI only; ScreenCast starts on explicit user opt-in.
    if (waylandCapture.isSupportedPlatform()) {
      void waylandCapture.ensureStarted().catch(() => {});
    }
    topPinTimer = setInterval(() => {
      syncLinuxWindowToActiveDesktop();
      if (mainWindow && !mainWindow.isDestroyed() && currentMode === 'mini' && !isExplicitlyHidden && initialWindowShown) {
        pinMiniWindowOnTop(mainWindow, true, false);
      }
    }, 1000);
  }

  screen.on('display-metrics-changed', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      const clamped = clampBoundsToWorkArea(mainWindow.getBounds());
      mainWindow.setBounds(clamped, false);
    }
  });

  if (isSmokeTest && mainWindow) {
    mainWindow.webContents.once('did-finish-load', async () => {
      try {
        const initial = getWindowState();
        const expanded = applyWindowMode('studio');
        const minimized = applyWindowMode('mini');
        const startup = getStartupManager().getStartupState();
        const packagedHtmlExists = fs.existsSync(path.join(__dirname, '..', 'dist', 'index.html'));
        const packagedPreloadExists = fs.existsSync(path.join(__dirname, 'preload.js'));
        const hasDesktopApi = await mainWindow?.webContents.executeJavaScript(
          'Boolean(window.desktopAPI && window.desktopAPI.isDesktop)'
        );
        console.log(
          JSON.stringify({
            smokeTest: 'passed',
            hasDesktopApi,
            singleInstanceLockAcquired: gotSingleInstanceLock,
            trayCreated: Boolean(appTray && !appTray.isDestroyed()),
            registeredShortcut,
            initialMode: initial.mode,
            initialAlwaysOnTop: initial.alwaysOnTop,
            expandedAlwaysOnTop: expanded.alwaysOnTop,
            minimizedAlwaysOnTop: minimized.alwaysOnTop,
            expandedBounds: expanded.bounds,
            minimizedBounds: minimized.bounds,
            scaleFactor: minimized.scaleFactor,
            screenContextDefaultEnabled: captureManager.isConsentGranted(),
            actionExecutorReady: !actionExecutor.isBusy(),
            emergencyStopShortcut,
            startupDefaultOpenAtLogin: startup.openAtLogin,
            packagedAssetsResolved: packagedHtmlExists && packagedPreloadExists,
            platform: process.platform,
            permissionsStatus: getPlatformPermissionsStatus(),
          })
        );
        lifecycle.exitApplication();
      } catch (err) {
        console.error('Smoke test failed:', err);
        app.exit(1);
      }
    });
  }

  app.on('activate', () => {
    if (lifecycle.isQuitting()) {
      return;
    }
    if (BrowserWindow.getAllWindows().length === 0) {
      mainWindow = createDesktopWindow();
    } else {
      lifecycle.showWindow();
    }
  });
});

app.on('before-quit', () => {
  lifecycle.markQuitting();
  visualCapture.dispose();
});

app.on('will-quit', () => {
  actionExecutor.emergencyStop();
  linuxTts.stop();
  waylandCapture.stop();
  if (backendProcess && !backendProcess.killed) {
    backendProcess.kill();
    backendProcess = null;
  }
  if (topPinTimer) {
    clearInterval(topPinTimer);
    topPinTimer = null;
  }
  globalShortcut.unregisterAll();
  if (appTray && !appTray.isDestroyed()) {
    appTray.destroy();
  }
  appTray = null;
});

app.on('window-all-closed', () => {
  // Remain alive in System Tray unless explicit Exit or macOS Cmd+Q / Quit requested
  if (lifecycle.isQuitting()) {
    app.quit();
  }
});

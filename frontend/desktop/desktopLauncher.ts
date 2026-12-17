import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ChildProcess, execFile, spawn } from 'child_process';

export type AssistantLaunchActionType =
  | 'open_url'
  | 'launch_app'
  | 'focus_app'
  | 'close_app'
  | 'media_control'
  | 'volume_control';

export interface AssistantLaunchRequest {
  type: AssistantLaunchActionType;
  app?: string | null;
  url?: string | null;
  targetLabel?: string;
  filePath?: string;
}

export interface AssistantLaunchResult {
  ok: boolean;
  message: string;
  launchedCommand?: string;
  error?: string;
}

export type SpawnDetachedFn = (
  command: string,
  args: string[],
  options: { detached: boolean; stdio: 'ignore' }
) => ChildProcess | null;

const DARWIN_APP_NAMES: Record<string, string> = {
  brave: 'Brave Browser',
  chrome: 'Google Chrome',
  firefox: 'Firefox',
  vscode: 'Visual Studio Code',
  terminal: 'Terminal',
  files: 'Finder',
  calculator: 'Calculator',
  settings: 'System Settings',
};

const WIN32_APP_IDS: Record<string, string> = {
  brave: 'brave',
  'brave browser': 'brave',
  chrome: 'chrome',
  'google chrome': 'chrome',
  edge: 'edge',
  'microsoft edge': 'edge',
  firefox: 'firefox',
  vscode: 'vscode',
  'visual studio code': 'vscode',
  terminal: 'terminal',
  'windows terminal': 'terminal',
  files: 'files',
  'file explorer': 'files',
  calculator: 'calculator',
  notepad: 'notepad',
};

const WIN32_EXECUTABLES: Record<string, { executable: string; paths: (env: NodeJS.ProcessEnv) => string[] }> = {
  brave: {
    executable: 'brave.exe',
    paths: (env) =>
      [
        env.ProgramFiles && path.win32.join(env.ProgramFiles, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
        env['ProgramFiles(x86)'] &&
          path.win32.join(env['ProgramFiles(x86)']!, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
        env.LOCALAPPDATA &&
          path.win32.join(env.LOCALAPPDATA, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
      ].filter((candidate): candidate is string => Boolean(candidate)),
  },
  chrome: {
    executable: 'chrome.exe',
    paths: (env) =>
      [
        env.ProgramFiles && path.win32.join(env.ProgramFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        env['ProgramFiles(x86)'] &&
          path.win32.join(env['ProgramFiles(x86)']!, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        env.LOCALAPPDATA && path.win32.join(env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      ].filter((candidate): candidate is string => Boolean(candidate)),
  },
  edge: {
    executable: 'msedge.exe',
    paths: (env) =>
      [
        env.ProgramFiles && path.win32.join(env.ProgramFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        env['ProgramFiles(x86)'] &&
          path.win32.join(env['ProgramFiles(x86)']!, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      ].filter((candidate): candidate is string => Boolean(candidate)),
  },
  firefox: {
    executable: 'firefox.exe',
    paths: (env) =>
      [
        env.ProgramFiles && path.win32.join(env.ProgramFiles, 'Mozilla Firefox', 'firefox.exe'),
        env['ProgramFiles(x86)'] && path.win32.join(env['ProgramFiles(x86)']!, 'Mozilla Firefox', 'firefox.exe'),
        env.LOCALAPPDATA && path.win32.join(env.LOCALAPPDATA, 'Mozilla Firefox', 'firefox.exe'),
      ].filter((candidate): candidate is string => Boolean(candidate)),
  },
  vscode: {
    executable: 'Code.exe',
    paths: (env) =>
      [
        env.ProgramFiles && path.win32.join(env.ProgramFiles, 'Microsoft VS Code', 'Code.exe'),
        env['ProgramFiles(x86)'] && path.win32.join(env['ProgramFiles(x86)']!, 'Microsoft VS Code', 'Code.exe'),
        env.LOCALAPPDATA && path.win32.join(env.LOCALAPPDATA, 'Programs', 'Microsoft VS Code', 'Code.exe'),
      ].filter((candidate): candidate is string => Boolean(candidate)),
  },
  terminal: { executable: 'wt.exe', paths: () => [] },
  files: { executable: 'explorer.exe', paths: () => [] },
  calculator: { executable: 'calc.exe', paths: () => [] },
  notepad: { executable: 'notepad.exe', paths: () => [] },
};

function normalizeWin32AppId(app: string): string | null {
  return WIN32_APP_IDS[app.trim().toLowerCase()] || null;
}

function findWin32InstalledExecutable(
  appId: string,
  existsFn: (filePath: string) => boolean,
  env: NodeJS.ProcessEnv
): string | null {
  const definition = WIN32_EXECUTABLES[appId];
  if (!definition) return null;
  return definition.paths(env).find((candidate) => existsFn(candidate)) || null;
}

function resolveWin32Executable(
  appId: string,
  existsFn: (filePath: string) => boolean,
  env: NodeJS.ProcessEnv
): string | null {
  const definition = WIN32_EXECUTABLES[appId];
  if (!definition) return null;
  return findWin32InstalledExecutable(appId, existsFn, env) || definition.executable;
}

export function validateSafeWebUrl(rawUrl: string): string | null {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed || trimmed.length > 2048 || /[\r\n\0]/.test(trimmed)) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export interface LinuxDesktopAppEntry {
  desktopId: string;
  name: string;
  genericName?: string;
  keywords?: string;
  categories?: string[];
  execCommand: string;
  execBinary: string;
  execArgs: string[];
}

export function tokenizeDesktopExec(execLine: string): { command: string; args: string[] } | null {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let escaped = false;

  for (let i = 0; i < execLine.length; i++) {
    const ch = execLine[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);

  const cleaned = tokens.filter((tok) => !/^%[fFuUdDnNickvm]$/.test(tok));
  if (cleaned.length === 0) return null;

  // Strip leading `env KEY=VALUE ...` wrapper cleanly if present
  let startIdx = 0;
  if (path.basename(cleaned[0]) === 'env') {
    startIdx = 1;
    while (startIdx < cleaned.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(cleaned[startIdx])) {
      startIdx += 1;
    }
  }
  if (startIdx >= cleaned.length) return null;

  return {
    command: cleaned[startIdx],
    args: cleaned.slice(startIdx + 1),
  };
}

export function defaultLinuxDesktopDirs(): string[] {
  const home = os.homedir();
  return [
    path.join(home, '.local', 'share', 'applications'),
    '/usr/local/share/applications',
    '/usr/share/applications',
    '/var/lib/snapd/desktop/applications',
    path.join(home, '.local', 'share', 'flatpak', 'exports', 'share', 'applications'),
    '/var/lib/flatpak/exports/share/applications',
  ];
}

export function discoverLinuxDesktopApps(
  searchDirs: string[] = defaultLinuxDesktopDirs()
): LinuxDesktopAppEntry[] {
  const entries: LinuxDesktopAppEntry[] = [];
  const seenIds = new Set<string>();

  for (const dir of searchDirs) {
    if (!fs.existsSync(dir)) continue;
    let files: string[] = [];
    try {
      files = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.endsWith('.desktop') || seenIds.has(file)) continue;
      const fullPath = path.join(dir, file);
      let content = '';
      try {
        content = fs.readFileSync(fullPath, 'utf8');
      } catch {
        continue;
      }

      let inDesktopEntry = false;
      let name = '';
      let genericName = '';
      let keywords = '';
      let categories = '';
      let execLine = '';
      let noDisplay = false;
      let hidden = false;
      let type = '';

      for (const rawLine of content.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        if (line.startsWith('[')) {
          inDesktopEntry = line === '[Desktop Entry]';
          continue;
        }
        if (!inDesktopEntry) continue;
        const eqIdx = line.indexOf('=');
        if (eqIdx === -1) continue;
        const key = line.slice(0, eqIdx).trim();
        const val = line.slice(eqIdx + 1).trim();
        if (key === 'Name' && !name) name = val;
        else if (key === 'GenericName' && !genericName) genericName = val;
        else if (key === 'Keywords' && !keywords) keywords = val;
        else if (key === 'Categories' && !categories) categories = val;
        else if (key === 'Exec' && !execLine) execLine = val;
        else if (key === 'Type') type = val;
        else if (key === 'NoDisplay') noDisplay = val.toLowerCase() === 'true';
        else if (key === 'Hidden') hidden = val.toLowerCase() === 'true';
      }

      if (type && type !== 'Application') continue;
      if (hidden || noDisplay || !name || !execLine) continue;

      const parsedExec = tokenizeDesktopExec(execLine);
      if (!parsedExec) continue;

      const base = path.basename(parsedExec.command);

      seenIds.add(file);
      entries.push({
        desktopId: file,
        name,
        genericName: genericName || undefined,
        keywords: keywords || undefined,
        categories: categories.split(';').filter(Boolean),
        execCommand: parsedExec.command,
        execBinary: base,
        execArgs: parsedExec.args,
      });
    }
  }

  return entries;
}

export function resolveDesktopAppEntry(
  rawQuery: string,
  entries?: LinuxDesktopAppEntry[]
): LinuxDesktopAppEntry | null {
  const query = (rawQuery || '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (!query) return null;

  const catalog = entries ?? discoverLinuxDesktopApps();
  const linuxAliases: Record<string, string[]> = {
    'text editor': ['gnome-text-editor', 'org.gnome.texteditor', 'gedit', 'kate', 'mousepad', 'xed'],
    texteditor: ['gnome-text-editor', 'org.gnome.texteditor', 'gedit', 'kate', 'mousepad', 'xed'],
    notepad: ['gnome-text-editor', 'org.gnome.texteditor', 'gedit', 'kate', 'mousepad', 'xed'],
    gedit: ['gedit', 'gnome-text-editor', 'org.gnome.texteditor'],
    vscode: ['code', 'visual studio code'],
    'vs code': ['code', 'visual studio code'],
    files: ['org.gnome.nautilus', 'nautilus', 'files', 'thunar', 'dolphin'],
    terminal: ['gnome-terminal', 'ptyxis', 'konsole', 'kitty', 'alacritty'],
  };
  const aliasCandidates = linuxAliases[query] ?? [];
  const strippedNoise = query
    .replace(/\b(?:ide|editor|app|application|software)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const queriesToTry = [
    ...aliasCandidates,
    ...(strippedNoise && strippedNoise !== query ? [query, strippedNoise] : [query]),
  ];

  for (const candidateQuery of queriesToTry) {
    const normalizedQuery = candidateQuery.replace(/[^a-z0-9]+/g, ' ').trim();
    const queryTokens = normalizedQuery.split(' ').filter((t) => t.length >= 2);
    let best: { score: number; entry: LinuxDesktopAppEntry } | null = null;

    for (const entry of catalog) {
      const nameLower = entry.name.toLowerCase();
      const idStem = entry.desktopId.replace(/\.desktop$/, '').toLowerCase();
      const binLower = entry.execBinary.toLowerCase();
      const genericLower = (entry.genericName || '').toLowerCase();
      const kwLower = (entry.keywords || '').toLowerCase();

      let score = 0;
      if (nameLower === candidateQuery || binLower === candidateQuery || idStem === candidateQuery) {
        score = 100;
      } else if (idStem.endsWith(`_${candidateQuery}`) || idStem.endsWith(`.${candidateQuery}`)) {
        score = 92;
      } else if (nameLower.startsWith(candidateQuery) || binLower.startsWith(candidateQuery)) {
        score = 84;
      } else if (nameLower.includes(candidateQuery) || idStem.includes(candidateQuery)) {
        score = 72;
      } else if (
        queryTokens.length > 0 &&
        queryTokens.every(
          (tok) =>
            nameLower.includes(tok) ||
            genericLower.includes(tok) ||
            kwLower.includes(tok) ||
            binLower.includes(tok)
        )
      ) {
        score = 60;
      }

      if (score > 0 && (!best || score > best.score)) {
        best = { score, entry };
      }
    }

    if (best) return best.entry;
  }

  return null;
}

export class DesktopAssistantLauncher {
  private readonly platform: NodeJS.Platform;
  private readonly spawnFn: SpawnDetachedFn;
  private readonly existsFn: (filePath: string) => boolean;
  private readonly openExternalFn?: (url: string) => Promise<void>;
  private readonly desktopDirs?: string[];
  private readonly env: NodeJS.ProcessEnv;
  private cachedApps: LinuxDesktopAppEntry[] | null = null;
  private cachedAppsAt = 0;

  constructor(deps: {
    platform?: NodeJS.Platform;
    spawnFn?: SpawnDetachedFn;
    existsFn?: (filePath: string) => boolean;
    openExternalFn?: (url: string) => Promise<void>;
    desktopDirs?: string[];
    env?: NodeJS.ProcessEnv;
  } = {}) {
    this.platform = deps.platform ?? process.platform;
    this.spawnFn =
      deps.spawnFn ??
      ((command, args, options) => {
        const child = spawn(command, args, options);
        child.unref();
        return child;
      });
    this.existsFn = deps.existsFn ?? fs.existsSync;
    this.openExternalFn = deps.openExternalFn;
    this.desktopDirs = deps.desktopDirs;
    this.env = deps.env ?? process.env;
  }

  public getInstalledApps(forceRefresh = false): LinuxDesktopAppEntry[] {
    if (this.platform !== 'linux') return [];
    const now = Date.now();
    if (!forceRefresh && this.cachedApps && now - this.cachedAppsAt < 30_000) {
      return this.cachedApps;
    }
    this.cachedApps = discoverLinuxDesktopApps(this.desktopDirs);
    this.cachedAppsAt = now;
    return this.cachedApps;
  }

  public async launch(req: AssistantLaunchRequest): Promise<AssistantLaunchResult> {
    if (!req || typeof req !== 'object') {
      return { ok: false, message: 'Invalid launch request.', error: 'invalid_request' };
    }

    if (req.type === 'open_url') {
      const safeUrl = validateSafeWebUrl(req.url || '');
      if (!safeUrl) {
        return {
          ok: false,
          message: 'Refused to open invalid or non-HTTP(S) URL.',
          error: 'invalid_url',
        };
      }

      const appId = (req.app || 'brave').trim().toLowerCase();
      if (this.platform === 'linux') {
        const desktopEntry = resolveDesktopAppEntry(appId, this.getInstalledApps());
        const binary = desktopEntry?.execCommand ?? 'xdg-open';
        const args = desktopEntry ? [...desktopEntry.execArgs, safeUrl] : [safeUrl];
        try {
          this.spawnFn(binary, args, { detached: true, stdio: 'ignore' });
          return {
            ok: true,
            message: `Opened ${req.targetLabel || safeUrl}.`,
            launchedCommand: binary,
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Failed to launch browser.';
          return { ok: false, message: msg, error: 'spawn_failed' };
        }
      }

      if (this.platform === 'darwin') {
        const macApp = DARWIN_APP_NAMES[appId];
        try {
          const args = macApp ? ['-a', macApp, safeUrl] : [safeUrl];
          this.spawnFn('open', args, { detached: true, stdio: 'ignore' });
          return { ok: true, message: `Opened ${req.targetLabel || safeUrl}.`, launchedCommand: 'open' };
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Failed to open URL.';
          return { ok: false, message: msg, error: 'spawn_failed' };
        }
      }

      if (this.platform === 'win32') {
        const browserId = normalizeWin32AppId(appId);
        const browserExecutable =
          browserId && ['brave', 'chrome', 'edge', 'firefox'].includes(browserId)
            ? findWin32InstalledExecutable(browserId, this.existsFn, this.env)
            : null;
        if (browserExecutable) {
          try {
            this.spawnFn(browserExecutable, [safeUrl], { detached: true, stdio: 'ignore' });
            return {
              ok: true,
              message: `Opened ${req.targetLabel || safeUrl}.`,
              launchedCommand: browserExecutable,
            };
          } catch (err) {
            const msg = err instanceof Error ? err.message : 'Failed to launch browser.';
            return { ok: false, message: msg, error: 'spawn_failed' };
          }
        }
        if (this.openExternalFn) {
          await this.openExternalFn(safeUrl);
          return {
            ok: true,
            message: `Opened ${req.targetLabel || safeUrl} in the default browser.`,
            launchedCommand: 'shell.openExternal',
          };
        }
        try {
          this.spawnFn('explorer.exe', [safeUrl], { detached: true, stdio: 'ignore' });
          return {
            ok: true,
            message: `Opened ${req.targetLabel || safeUrl} in the default browser.`,
            launchedCommand: 'explorer.exe',
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Failed to open URL.';
          return { ok: false, message: msg, error: 'spawn_failed' };
        }
      }

      if (this.openExternalFn) {
        await this.openExternalFn(safeUrl);
        return { ok: true, message: `Opened ${req.targetLabel || safeUrl}.`, launchedCommand: 'shell.openExternal' };
      }

      return { ok: false, message: 'No URL opener configured.', error: 'unsupported_platform' };
    }

    if (req.type === 'launch_app' || req.type === 'focus_app') {
      const rawApp = (req.app || '').trim();
      const appId = rawApp.toLowerCase();
      if (!appId) {
        return { ok: false, message: 'No target application specified.', error: 'missing_app' };
      }
      if (
        req.filePath &&
        (!path.isAbsolute(req.filePath) ||
          /[\0\r\n]/.test(req.filePath) ||
          !this.existsFn(req.filePath))
      ) {
        return {
          ok: false,
          message: 'The file to open must be an existing absolute path.',
          error: 'invalid_file_path',
        };
      }
      if (req.filePath && this.platform !== 'linux') {
        return {
          ok: false,
          message: 'Opening a file directly in an IDE is currently supported on Linux only.',
          error: 'unsupported_platform',
        };
      }
      const fileArgs = req.filePath ? [req.filePath] : [];

      if (this.platform === 'linux') {
        const desktopEntry = resolveDesktopAppEntry(rawApp, this.getInstalledApps());
        if (desktopEntry) {
          try {
            const hasGtkLaunch =
              this.existsFn('/usr/bin/gtk-launch') || this.existsFn('/bin/gtk-launch');
            if (hasGtkLaunch && !this.desktopDirs && !req.filePath) {
              this.spawnFn('/usr/bin/gtk-launch', [desktopEntry.desktopId], {
                detached: true,
                stdio: 'ignore',
              });
              return {
                ok: true,
                message: `${req.type === 'focus_app' ? 'Focused' : 'Launched'} ${desktopEntry.name}.`,
                launchedCommand: `gtk-launch ${desktopEntry.desktopId}`,
              };
            }
            this.spawnFn(desktopEntry.execCommand, [...desktopEntry.execArgs, ...fileArgs], {
              detached: true,
              stdio: 'ignore',
            });
            return {
              ok: true,
              message: `${req.type === 'focus_app' ? 'Requested activation of' : 'Launched'} ${desktopEntry.name}.`,
              launchedCommand: desktopEntry.execCommand,
            };
          } catch (err) {
            const msg = err instanceof Error ? err.message : 'Failed to launch application.';
            return { ok: false, message: msg, error: 'spawn_failed' };
          }
        }

        return {
          ok: false,
          message: `Could not find installed Linux app '${rawApp}'.`,
          error: 'unsupported_app',
        };
      }

      if (this.platform === 'darwin') {
        const macApp = DARWIN_APP_NAMES[appId] || rawApp;
        this.spawnFn('open', ['-a', macApp], { detached: true, stdio: 'ignore' });
        return { ok: true, message: `Launched ${macApp}.`, launchedCommand: 'open' };
      }

      if (this.platform === 'win32') {
        const win32AppId = normalizeWin32AppId(rawApp);
        const executable = win32AppId
          ? resolveWin32Executable(win32AppId, this.existsFn, this.env)
          : null;
        if (!executable) {
          return {
            ok: false,
            message: `Could not find a supported Windows app '${rawApp}'.`,
            error: 'unsupported_app',
          };
        }
        try {
          this.spawnFn(executable, fileArgs, { detached: true, stdio: 'ignore' });
          return {
            ok: true,
            message: `${req.type === 'focus_app' ? 'Focused' : 'Launched'} ${req.targetLabel || rawApp}.`,
            launchedCommand: executable,
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Failed to launch application.';
          return { ok: false, message: msg, error: 'spawn_failed' };
        }
      }

      return { ok: false, message: `Unsupported launch platform: ${this.platform}`, error: 'unsupported_platform' };
    }

    if (req.type === 'close_app') {
      const rawApp = (req.app || '').trim();
      const appId = rawApp.toLowerCase();
      if (this.platform === 'linux') {
        return {
          ok: false,
          message: `Closing ${rawApp || 'the application'} requires a verified Wayland window target.`,
          error: 'window_target_required',
        };
      }
      if (this.platform === 'darwin') {
        const macApp = DARWIN_APP_NAMES[appId];
        if (!macApp) return { ok: false, message: `Unsupported macOS app '${appId}'.`, error: 'unsupported_app' };
        return new Promise((resolve) => {
          execFile('osascript', ['-e', `quit app "${macApp}"`], { timeout: 3000 }, () => {
            resolve({ ok: true, message: `Closed ${macApp}.`, launchedCommand: 'osascript' });
          });
        });
      }
      return { ok: false, message: `Close unsupported on ${this.platform}`, error: 'unsupported_platform' };
    }

    if (req.type === 'media_control' && this.platform === 'linux') {
      const cmd = (req.app || 'play_pause').toLowerCase();
      const method = cmd === 'next' ? 'Next' : cmd === 'previous' ? 'Previous' : 'PlayPause';
      return new Promise((resolve) => {
        execFile('dbus-send', ['--session', '--dest=org.freedesktop.DBus', '--type=method_call', '--print-reply', '/org/freedesktop/DBus', 'org.freedesktop.DBus.ListNames'], { timeout: 2500 }, (err, stdout) => {
          if (err || !stdout) {
            resolve({ ok: false, message: 'No active media player found.', error: 'no_player' });
            return;
          }
          const matches = stdout.match(/org\.mpris\.MediaPlayer2\.[^\s"]+/g) || [];
          if (matches.length === 0) {
            resolve({ ok: false, message: 'No playing media found.', error: 'no_player' });
            return;
          }
          for (const dest of matches.slice(0, 3)) {
            this.spawnFn('gdbus', ['call', '--session', '--dest', dest, '--object-path', '/org/mpris/MediaPlayer2', '--method', `org.mpris.MediaPlayer2.Player.${method}`], { detached: true, stdio: 'ignore' });
          }
          resolve({ ok: true, message: `Triggered ${method}.`, launchedCommand: 'gdbus' });
        });
      });
    }

    if (req.type === 'volume_control' && this.platform === 'linux') {
      const mode = (req.app || 'up').toLowerCase();
      const args =
        mode === 'mute'
          ? ['set-sink-mute', '@DEFAULT_SINK@', '1']
          : mode === 'unmute'
            ? ['set-sink-mute', '@DEFAULT_SINK@', '0']
            : mode === 'down'
              ? ['set-sink-volume', '@DEFAULT_SINK@', '-10%']
              : ['set-sink-volume', '@DEFAULT_SINK@', '+10%'];
      try {
        this.spawnFn('pactl', args, { detached: true, stdio: 'ignore' });
        return { ok: true, message: `Audio ${mode} applied.`, launchedCommand: 'pactl' };
      } catch (err) {
        return { ok: false, message: err instanceof Error ? err.message : 'Volume control failed', error: 'pactl_failed' };
      }
    }

    return { ok: false, message: 'Unsupported assistant action type.', error: 'unsupported_type' };
  }
}

export class LinuxHostSpeechController {
  private activeChild: ChildProcess | null = null;
  private readonly spawnFn: (
    command: string,
    args: string[],
    options: { stdio: 'ignore' }
  ) => ChildProcess;

  constructor(deps: {
    spawnFn?: (command: string, args: string[], options: { stdio: 'ignore' }) => ChildProcess;
  } = {}) {
    this.spawnFn = deps.spawnFn ?? ((command, args, options) => spawn(command, args, options));
  }

  public stop(): void {
    if (this.activeChild && !this.activeChild.killed) {
      try {
        this.activeChild.kill('SIGTERM');
      } catch {
        // Ignore already-exited speech process
      }
    }
    this.activeChild = null;
    if (process.platform === 'linux' && fs.existsSync('/usr/bin/spd-say')) {
      try {
        const canceller = this.spawnFn('/usr/bin/spd-say', ['-C'], { stdio: 'ignore' });
        canceller.unref?.();
      } catch {
        // Ignore spd-say cancel failure
      }
    }
  }

  public speak(rawText: string): Promise<{ spoken: boolean; error?: string }> {
    const clean = (rawText || '').replace(/[\r\n\0]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 600);
    if (!clean) {
      return Promise.resolve({ spoken: false, error: 'empty_text' });
    }
    if (process.platform !== 'linux') {
      return Promise.resolve({ spoken: false, error: 'non_linux_host' });
    }

    const spdPath = fs.existsSync('/usr/bin/spd-say') ? '/usr/bin/spd-say' : null;
    if (!spdPath) {
      return Promise.resolve({ spoken: false, error: 'spd_say_missing' });
    }

    this.stop();

    return new Promise((resolve) => {
      try {
        const child = this.spawnFn(spdPath, ['-w', '-t', 'female2', '-r', '4', '-p', '15', clean], { stdio: 'ignore' });
        this.activeChild = child;
        child.once('error', (err) => {
          if (this.activeChild === child) {
            this.activeChild = null;
          }
          resolve({ spoken: false, error: err.message });
        });
        child.once('exit', () => {
          if (this.activeChild === child) {
            this.activeChild = null;
          }
          resolve({ spoken: true });
        });
      } catch (err) {
        this.activeChild = null;
        resolve({ spoken: false, error: err instanceof Error ? err.message : 'tts_failed' });
      }
    });
  }
}

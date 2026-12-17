import * as fs from 'fs';
import * as path from 'path';

import {
  defaultLinuxDesktopDirs,
  discoverLinuxDesktopApps,
  type LinuxDesktopAppEntry,
} from './desktopLauncher';
import type { WaylandAtspiWindow } from './waylandDesktopAgent';

/**
 * Generic application discovery.
 *
 * Everything here is driven by desktop-entry metadata, process information and
 * observed windows. No application name, executable or desktop identifier is
 * hardcoded, so newly installed applications are discovered automatically.
 */

export interface RunningProcessInfo {
  pid: number;
  processName: string;
  executable: string;
  commandLine: string[];
  desktopId?: string;
}

export interface ApplicationDiscoverySnapshot {
  installed: LinuxDesktopAppEntry[];
  processes: RunningProcessInfo[];
  windows: WaylandAtspiWindow[];
  capturedAt: number;
}

export interface ProcessDiscoveryOptions {
  procRoot?: string;
  includeKernelThreads?: boolean;
  maxProcesses?: number;
}

export function normalizeIdentifier(value: string | undefined | null): string {
  return (value || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function readTextFile(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function readCommandLine(procDir: string): string[] {
  const raw = readTextFile(path.join(procDir, 'cmdline'));
  if (!raw) return [];
  return raw
    .split('\0')
    .map((part) => part.trim())
    .filter(Boolean);
}

function readDesktopHint(procDir: string): string | undefined {
  const environ = readTextFile(path.join(procDir, 'environ'));
  if (!environ) return undefined;
  for (const variable of ['GIO_LAUNCHED_DESKTOP_FILE', 'BAMF_DESKTOP_FILE', 'DESKTOP_FILE']) {
    const match = environ.match(new RegExp(`(?:^|\\0)${variable}=([^\\0]+)`));
    if (match?.[1]) return path.basename(match[1]);
  }
  return undefined;
}

/**
 * Enumerate live processes using procfs on Linux. This is the portable,
 * dependency-free equivalent of scanning task managers and works on Wayland
 * because it does not rely on X11 window properties.
 */
export function discoverRunningProcesses(
  options: ProcessDiscoveryOptions = {}
): RunningProcessInfo[] {
  const procRoot = options.procRoot ?? '/proc';
  const maxProcesses = options.maxProcesses ?? 2000;
  const processes: RunningProcessInfo[] = [];

  let pidDirectories: string[] = [];
  try {
    pidDirectories = fs.readdirSync(procRoot);
  } catch {
    return processes;
  }

  for (const entry of pidDirectories) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (!Number.isFinite(pid) || pid <= 0) continue;

    const procDir = path.join(procRoot, entry);
    const comm = (readTextFile(path.join(procDir, 'comm')) || '').trim();
    const commandLine = readCommandLine(procDir);
    const executable = path.basename(commandLine[0] || comm || '');
    const processName = comm || executable;
    if (!processName) continue;
    if (!options.includeKernelThreads && !commandLine.length) continue;

    processes.push({
      pid,
      processName,
      executable,
      commandLine,
      desktopId: readDesktopHint(procDir),
    });
    if (processes.length >= maxProcesses) break;
  }

  return processes;
}

export function desktopEntryMatchesProcess(
  entry: LinuxDesktopAppEntry,
  process: RunningProcessInfo
): boolean {
  if (process.desktopId && process.desktopId === entry.desktopId) return true;

  const known = [
    entry.execBinary,
    entry.desktopId.replace(/\.desktop$/, ''),
    entry.name,
    entry.genericName,
  ]
    .map(normalizeIdentifier)
    .filter((value) => value.length >= 3);
  const observed = [
    process.processName,
    process.executable,
    path.basename(process.commandLine[0] || ''),
  ]
    .map(normalizeIdentifier)
    .filter((value) => value.length >= 3);

  if (observed.some((value) => known.includes(value))) return true;

  const commandText = process.commandLine.join(' ').toLowerCase();
  const desktopStem = entry.desktopId.replace(/\.desktop$/, '').toLowerCase();
  return desktopStem.length >= 5 && commandText.includes(desktopStem.split('.').pop() || '\u0000');
}

export function desktopEntryMatchesWindow(
  entry: LinuxDesktopAppEntry,
  window: WaylandAtspiWindow
): boolean {
  const known = [
    entry.name,
    entry.genericName,
    entry.execBinary,
    entry.desktopId.replace(/\.desktop$/, ''),
  ]
    .map(normalizeIdentifier)
    .filter((value) => value.length >= 4);
  const observed = [window.appName, window.processName]
    .map(normalizeIdentifier)
    .filter((value) => value.length >= 2);

  return observed.some((candidate) =>
    known.some(
      (identifier) =>
        candidate === identifier ||
        (candidate.length >= 4 &&
          (candidate.startsWith(identifier) || identifier.startsWith(candidate)))
    )
  );
}

export function processesForDesktopEntry(
  entry: LinuxDesktopAppEntry,
  processes: RunningProcessInfo[]
): RunningProcessInfo[] {
  return processes.filter((process) => desktopEntryMatchesProcess(entry, process));
}

export function processesForWindow(
  window: WaylandAtspiWindow,
  processes: RunningProcessInfo[]
): RunningProcessInfo[] {
  return processes.filter(
    (process) =>
      process.pid === window.pid ||
      normalizeIdentifier(process.processName) === normalizeIdentifier(window.processName) ||
      normalizeIdentifier(process.executable) === normalizeIdentifier(window.processName)
  );
}

/**
 * A window identifier that stays stable across refreshes even when AT-SPI does
 * not expose a native window id. Pid + normalized title is sufficient to detect
 * a window disappearing (crash/close) without relying on X11.
 */
export function windowIdentifier(window: WaylandAtspiWindow): string {
  return `${window.pid}:${normalizeIdentifier(window.windowTitle) || 'untitled'}`;
}

export function uniqueWindowIdentifiers(windows: WaylandAtspiWindow[]): string[] {
  return [...new Set(windows.map(windowIdentifier))];
}

/**
 * AT-SPI sometimes reports the same window twice, for example a stale
 * minimized shadow left behind after a restore. Collapse those duplicates by
 * stable identifier, keeping the most actionable representation.
 */
export function dedupeAtspiWindows(windows: WaylandAtspiWindow[]): WaylandAtspiWindow[] {
  const rank = (window: WaylandAtspiWindow): number =>
    window.isForeground ? 3 : window.isMinimized ? 1 : 2;
  const byId = new Map<string, WaylandAtspiWindow>();
  for (const window of windows) {
    const id = windowIdentifier(window);
    const existing = byId.get(id);
    if (!existing || rank(window) > rank(existing)) {
      byId.set(id, window);
    }
  }
  return [...byId.values()];
}

export function inferDesktopIdFromWindow(
  window: WaylandAtspiWindow,
  installed: LinuxDesktopAppEntry[]
): string | undefined {
  return installed.find((entry) => desktopEntryMatchesWindow(entry, window))?.desktopId;
}

export class ApplicationDiscoveryService {
  private cachedInstalled: LinuxDesktopAppEntry[] | null = null;
  private cachedAt = 0;

  constructor(
    private readonly desktopDirs: string[] = defaultLinuxDesktopDirs(),
    private readonly cacheTtlMs = 30_000
  ) {}

  public listInstalled(forceRefresh = false): LinuxDesktopAppEntry[] {
    const now = Date.now();
    if (!forceRefresh && this.cachedInstalled && now - this.cachedAt < this.cacheTtlMs) {
      return this.cachedInstalled;
    }
    this.cachedInstalled = discoverLinuxDesktopApps(this.desktopDirs);
    this.cachedAt = now;
    return this.cachedInstalled;
  }

  public listProcesses(): RunningProcessInfo[] {
    return discoverRunningProcesses();
  }

  public snapshot(windows: WaylandAtspiWindow[]): ApplicationDiscoverySnapshot {
    return {
      installed: this.listInstalled(),
      processes: this.listProcesses(),
      windows,
      capturedAt: Date.now(),
    };
  }
}

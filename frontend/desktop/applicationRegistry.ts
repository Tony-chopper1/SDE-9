import type { LinuxDesktopAppEntry } from './desktopLauncher';
import type { WaylandAtspiWindow } from './waylandDesktopAgent';
import {
  dedupeAtspiWindows,
  desktopEntryMatchesProcess,
  desktopEntryMatchesWindow,
  normalizeIdentifier,
  uniqueWindowIdentifiers,
  type RunningProcessInfo,
} from './applicationDiscovery';
import type { ApplicationAdapter } from './adapters/types';

export type { ApplicationAdapter } from './adapters/types';

export type ApplicationStatus = 'active' | 'running' | 'minimized' | 'installed';

export type ApplicationCapability =
  | 'launch'
  | 'focus'
  | 'inspect'
  | 'read_accessible_content'
  | 'approved_ui_input'
  | 'browse_web'
  | 'edit_documents'
  | 'manage_files'
  | 'terminal_interaction'
  | 'media_control'
  | 'system_settings'
  | 'calculate';

export interface ApplicationContextEntry {
  timestamp: number;
  summary: string;
}

export interface DesktopApplication {
  id: string;
  displayName: string;
  desktopId: string;
  executable: string;
  launchCommand?: string;
  launchArgs?: string[];
  genericName?: string;
  keywords?: string;
  adapterId: string;
  categories: string[];
  status: ApplicationStatus;
  windows: WaylandAtspiWindow[];
  windowIds: string[];
  processIds: number[];
  capabilities: ApplicationCapability[];
  activeTask?: string;
  recentInteractions: ApplicationContextEntry[];
  lastSeenAt: number;
}

export interface ApplicationSearchResult {
  matches: DesktopApplication[];
  best?: DesktopApplication;
  ambiguous: boolean;
}

const CATEGORY_CAPABILITIES: Record<string, ApplicationCapability> = {
  WebBrowser: 'browse_web',
  IDE: 'edit_documents',
  Development: 'edit_documents',
  FileManager: 'manage_files',
  TerminalEmulator: 'terminal_interaction',
  Office: 'edit_documents',
  WordProcessor: 'edit_documents',
  Spreadsheet: 'edit_documents',
  AudioVideo: 'media_control',
  Audio: 'media_control',
  Video: 'media_control',
  Settings: 'system_settings',
  Calculator: 'calculate',
};

function normalize(value: string): string {
  return normalizeIdentifier(value);
}

function capabilitiesFor(
  app: LinuxDesktopAppEntry,
  windows: WaylandAtspiWindow[],
  hasApprovedInput: boolean
): ApplicationCapability[] {
  const capabilities = new Set<ApplicationCapability>(['launch', 'focus', 'inspect']);
  if (windows.length > 0) {
    capabilities.add('read_accessible_content');
  }
  if (windows.length > 0 && hasApprovedInput) capabilities.add('approved_ui_input');
  for (const category of app.categories ?? []) {
    const capability = CATEGORY_CAPABILITIES[category];
    if (capability) capabilities.add(capability);
  }
  return [...capabilities];
}

function statusFor(windows: WaylandAtspiWindow[], processCount: number): ApplicationStatus {
  if (windows.some((window) => window.isForeground)) return 'active';
  if (windows.some((window) => window.isMinimized)) return 'minimized';
  if (windows.length > 0 || processCount > 0) return 'running';
  return 'installed';
}

function processIdsFor(
  windows: WaylandAtspiWindow[],
  processes: RunningProcessInfo[]
): number[] {
  const ids = new Set<number>();
  for (const window of windows) {
    if (Number.isFinite(window.pid) && window.pid > 0) ids.add(window.pid);
  }
  for (const process of processes) {
    if (Number.isFinite(process.pid) && process.pid > 0) ids.add(process.pid);
  }
  return [...ids];
}

export class ApplicationAdapterRegistry {
  private readonly adapters = new Map<string, ApplicationAdapter>();

  public register(adapter: ApplicationAdapter): void {
    const id = adapter.id.trim();
    if (!id) throw new Error('Application adapter ID cannot be empty.');
    if (this.adapters.has(id)) {
      throw new Error(`Application adapter '${id}' is already registered.`);
    }
    this.adapters.set(id, adapter);
  }

  public unregister(id: string): boolean {
    return this.adapters.delete(id);
  }

  public get(id: string): ApplicationAdapter | null {
    return this.adapters.get(id) ?? null;
  }

  public resolve(application: DesktopApplication): ApplicationAdapter | null {
    let best: ApplicationAdapter | null = null;
    let bestPriority = Number.NEGATIVE_INFINITY;
    for (const adapter of this.adapters.values()) {
      if (!adapter.supports(application)) continue;
      const priority = adapter.priority ?? 0;
      if (priority > bestPriority) {
        best = adapter;
        bestPriority = priority;
      }
    }
    return best;
  }

  public list(): ApplicationAdapter[] {
    return [...this.adapters.values()];
  }
}

export class DesktopApplicationRegistry {
  private applications = new Map<string, DesktopApplication>();
  private readonly closedIds = new Set<string>();

  constructor(
    private readonly adapters: ApplicationAdapterRegistry = createDefaultApplicationAdapterRegistry()
  ) {}

  public getAdapterRegistry(): ApplicationAdapterRegistry {
    return this.adapters;
  }

  public get(applicationId: string): DesktopApplication | null {
    return this.applications.get(applicationId) ?? null;
  }

  public update(
    installed: LinuxDesktopAppEntry[],
    openWindows: WaylandAtspiWindow[],
    hasApprovedInput = false,
    runningProcesses: RunningProcessInfo[] = []
  ): DesktopApplication[] {
    const next = new Map<string, DesktopApplication>();
    const matchedWindows = new Set<WaylandAtspiWindow>();
    const matchedPids = new Set<number>();
    const now = Date.now();

    for (const app of installed) {
      const id = app.desktopId || normalize(app.execBinary);
      if (!id) continue;
      const windows = dedupeAtspiWindows(
        openWindows.filter((window) => desktopEntryMatchesWindow(app, window))
      );
      const processes = runningProcesses.filter((process) =>
        desktopEntryMatchesProcess(app, process)
      );
      windows.forEach((window) => matchedWindows.add(window));
      processes.forEach((process) => matchedPids.add(process.pid));
      const existing = this.applications.get(id);
      const processIds = processIdsFor(windows, processes);
      const application: DesktopApplication = {
        id,
        displayName: app.name,
        desktopId: app.desktopId,
        executable: app.execBinary,
        launchCommand: app.execCommand,
        launchArgs: app.execArgs,
        genericName: app.genericName,
        keywords: app.keywords,
        adapterId: 'desktop-generic',
        categories: app.categories ?? [],
        status: statusFor(windows, processIds.length),
        windows,
        windowIds: uniqueWindowIdentifiers(windows),
        processIds,
        capabilities: capabilitiesFor(app, windows, hasApprovedInput),
        activeTask: existing?.activeTask,
        recentInteractions: existing?.recentInteractions ?? [],
        lastSeenAt: now,
      };
      application.adapterId = this.adapters.resolve(application)?.id ?? 'desktop-generic';
      next.set(id, application);
    }

    const runningGroups = new Map<string, WaylandAtspiWindow[]>();
    for (const window of openWindows) {
      if (matchedWindows.has(window)) continue;
      const processId = normalize(window.processName || window.appName);
      if (!processId) continue;
      const group = runningGroups.get(processId) ?? [];
      group.push(window);
      runningGroups.set(processId, group);
    }
    for (const [processId, groupedWindows] of runningGroups) {
      const id = `running:${processId}`;
      const existing = this.applications.get(id);
      const windows = dedupeAtspiWindows(groupedWindows);
      const processIds = processIdsFor(windows, []);
      const application: DesktopApplication = {
        id,
        displayName: windows[0].appName,
        desktopId: '',
        executable: windows[0].processName,
        adapterId: 'desktop-generic',
        categories: [],
        status: statusFor(windows, processIds.length),
        windows,
        windowIds: uniqueWindowIdentifiers(windows),
        processIds,
        capabilities: [
          'focus',
          'inspect',
          'read_accessible_content',
          ...(hasApprovedInput ? ['approved_ui_input' as const] : []),
        ],
        activeTask: existing?.activeTask,
        recentInteractions: existing?.recentInteractions ?? [],
        lastSeenAt: now,
      };
      application.adapterId = this.adapters.resolve(application)?.id ?? 'desktop-generic';
      next.set(id, application);
    }

    // Preserve knowledge of running apps whose windows are temporarily absent
    // (for example during a workspace switch) while their process is alive.
    for (const process of runningProcesses) {
      if (matchedPids.has(process.pid)) continue;
      if (!process.desktopId) continue;
      if (next.has(process.desktopId)) continue;
      const existing = this.applications.get(process.desktopId);
      if (!existing) continue;
      const application: DesktopApplication = {
        ...existing,
        status: 'running',
        windows: [],
        windowIds: [],
        processIds: [process.pid],
        lastSeenAt: now,
      };
      next.set(application.id, application);
    }

    this.applications = next;
    return this.list();
  }

  public list(query = ''): DesktopApplication[] {
    const normalizedQuery = normalize(query);
    return [...this.applications.values()]
      .filter((app) => {
        if (!normalizedQuery) return true;
        return normalize(
          `${app.displayName} ${app.id} ${app.executable} ${app.desktopId} ${app.windows
            .map((window) => `${window.windowTitle} ${window.processName}`)
            .join(' ')}`
        ).includes(normalizedQuery);
      })
      .sort((a, b) => a.displayName.localeCompare(b.displayName));
  }

  /**
   * Fuzzy lookup used by the universal engine. The returned `ambiguous` flag is
   * true only when two different applications are equally good matches, so the
   * agent can ask a concise clarification instead of guessing.
   */
  public search(query: string): ApplicationSearchResult {
    const raw = (query || '').trim();
    if (!raw) return { matches: [], ambiguous: false };
    const normalized = normalize(raw);
    const scored = this.list()
      .map((application) => {
        const identifiers = [
          application.displayName,
          application.id,
          application.executable,
          application.desktopId.replace(/\.desktop$/, ''),
        ].map(normalize);
        let score = 0;
        if (identifiers.some((value) => value === normalized)) score = 100;
        else if (identifiers.some((value) => value.startsWith(normalized))) score = 80;
        else if (identifiers.some((value) => value.includes(normalized))) score = 60;
        const windowMatch = application.windows.some((window) =>
          normalize(`${window.windowTitle} ${window.appName} ${window.processName}`).includes(normalized)
        );
        if (windowMatch) score = Math.max(score, 70);
        return { application, score };
      })
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score);

    if (scored.length === 0) return { matches: [], ambiguous: false };
    const bestScore = scored[0].score;
    const bestMatches = scored.filter((entry) => entry.score === bestScore);
    return {
      matches: scored.map((entry) => entry.application),
      best: bestMatches.length === 1 ? bestMatches[0].application : undefined,
      ambiguous: bestMatches.length > 1,
    };
  }

  public markClosed(applicationId: string): void {
    this.closedIds.add(applicationId);
    this.applications.delete(applicationId);
  }

  public wasClosed(applicationId: string): boolean {
    return this.closedIds.has(applicationId);
  }

  public clearClosed(applicationId: string): void {
    this.closedIds.delete(applicationId);
  }

  public setActiveTask(applicationId: string, task: string | null): boolean {
    const app = this.applications.get(applicationId);
    if (!app) return false;
    app.activeTask = task?.trim().slice(0, 500) || undefined;
    return true;
  }

  public recordInteraction(applicationId: string, summary: string, timestamp = Date.now()): boolean {
    const app = this.applications.get(applicationId);
    const cleanSummary = summary.trim().slice(0, 500);
    if (!app || !cleanSummary) return false;
    app.recentInteractions = [
      ...app.recentInteractions,
      { timestamp, summary: cleanSummary },
    ].slice(-10);
    return true;
  }

  public snapshot(): DesktopApplication[] {
    return this.list();
  }
}

export function createCategoryAdapter(
  id: string,
  category: string,
  capabilities: ApplicationCapability[] = []
): ApplicationAdapter {
  return {
    id,
    capabilities,
    supports: (application) => application.categories.includes(category),
  };
}

export function createDefaultApplicationAdapterRegistry(): ApplicationAdapterRegistry {
  // This compatibility registry is used by existing unit tests and by callers
  // that only need category metadata. The Electron main process installs the
  // full modular adapter set from ./adapters instead.
  const registry = new ApplicationAdapterRegistry();
  registry.register(createCategoryAdapter('browser', 'WebBrowser', ['browse_web']));
  registry.register(createCategoryAdapter('development', 'Development', ['edit_documents']));
  registry.register(createCategoryAdapter('ide', 'IDE', ['edit_documents']));
  registry.register(createCategoryAdapter('file-manager', 'FileManager', ['manage_files']));
  registry.register(
    createCategoryAdapter('terminal', 'TerminalEmulator', ['terminal_interaction'])
  );
  registry.register(createCategoryAdapter('office', 'Office', ['edit_documents']));
  registry.register(createCategoryAdapter('media', 'AudioVideo', ['media_control']));
  registry.register(createCategoryAdapter('settings', 'Settings', ['system_settings']));
  registry.register(createCategoryAdapter('calculator', 'Calculator', ['calculate']));
  registry.register({
    id: 'desktop-generic',
    capabilities: ['launch', 'focus', 'inspect', 'read_accessible_content', 'approved_ui_input'],
    supports: () => true,
  });
  return registry;
}

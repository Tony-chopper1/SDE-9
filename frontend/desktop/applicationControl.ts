import type {
  AssistantLaunchRequest,
  AssistantLaunchResult,
  DesktopAssistantLauncher,
  LinuxDesktopAppEntry,
} from './desktopLauncher';
import { DesktopApplicationRegistry, type ApplicationAdapterRegistry, type DesktopApplication } from './applicationRegistry';
import { ApplicationContextManager, type ApplicationContextState } from './applicationContext';
import { PermissionManager, detectSecurityPrompt } from './desktopPermissions';
import type { UniversalFileSystemEngine } from './universalFileSystem';
import type {
  AdapterPlan,
  AdapterPlanStep,
  AdapterServices,
  AdapterState,
  CommandResult,
} from './adapters/types';
import {
  dedupeAtspiWindows,
  desktopEntryMatchesWindow,
  normalizeIdentifier,
  type RunningProcessInfo,
} from './applicationDiscovery';
import type { WaylandAtspiWindow } from './waylandDesktopAgent';

export interface ApplicationControlDriver {
  getInstalledApps(): LinuxDesktopAppEntry[];
  listWindows(query?: string, includeTree?: boolean): Promise<WaylandAtspiWindow[]>;
  hasRemoteInput(): boolean;
  warmRemoteInput?(): Promise<{ ok: boolean; remoteInputEnabled?: boolean; error?: string }>;
  launch(request: AssistantLaunchRequest): Promise<AssistantLaunchResult>;
  click(x: number, y: number): Promise<{ ok: boolean; error?: string }>;
  hotkey(shortcut: string): Promise<{ ok: boolean; error?: string }>;
  /** Hold the window-switcher modifier and press Tab `steps` times. */
  cycleWindows?(steps: number, reverse?: boolean): Promise<{ ok: boolean; error?: string }>;
  delay?(ms: number): Promise<void>;
  typeText?(text: string): Promise<{ ok: boolean; error?: string; message?: string }>;
  scroll?(direction: 'up' | 'down', amount?: number): Promise<{ ok: boolean; error?: string; message?: string }>;
  listProcesses?(): Promise<RunningProcessInfo[]>;
  runCommand?(
    command: string,
    args?: string[],
    options?: { cwd?: string; timeoutMs?: number }
  ): Promise<CommandResult>;
}

export interface ApplicationControlResult {
  ok: boolean;
  message: string;
  window?: WaylandAtspiWindow;
  error?: string;
}

export interface UiElement {
  role: string;
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
  source: 'accessibility' | 'visual';
}

export interface ApplicationInspection {
  application: DesktopApplication;
  window: WaylandAtspiWindow | null;
  context: ApplicationContextState | null;
  adapterId: string;
  capabilities: string[];
  visibleText: string;
  elements: UiElement[];
  limitations: string[];
}

export interface StepExecutionResult {
  type: string;
  ok: boolean;
  message: string;
  output?: string;
  verified?: boolean;
}

export interface ApplicationActionResult {
  ok: boolean;
  message: string;
  error?: string;
  application?: DesktopApplication;
  window?: WaylandAtspiWindow;
  context?: ApplicationContextState;
  expectedResult?: string;
  steps: StepExecutionResult[];
  output?: string;
  verification?: {
    attempted: boolean;
    verified: boolean;
    detail: string;
  };
}

export interface ApplicationCrashRecord {
  application: DesktopApplication;
  detectedAt: number;
  reason: string;
}

export interface UniversalDesktopOptions {
  context?: ApplicationContextManager;
  permissions?: PermissionManager;
  files?: UniversalFileSystemEngine;
  adapters?: ApplicationAdapterRegistry;
  runCommand?: (
    command: string,
    args?: string[],
    options?: { cwd?: string; timeoutMs?: number }
  ) => Promise<CommandResult>;
  visual?: {
    available: boolean;
    ocrAvailable: boolean;
    isOcrAvailable?: () => boolean;
    findText?: (
      text: string
    ) => Promise<{ ok: boolean; x?: number; y?: number; message: string }>;
  };
}

const DANGEROUS_COMMAND_PATTERN = new RegExp(
  [
    '\\bsudo\\b',
    '\\bdoas\\b',
    '\\bsu\\s',
    '\\brm\\s',
    '\\brmdir\\s',
    '\\bmkfs\\b',
    '\\bdd\\s+if=',
    '\\bshred\\b',
    '\\btruncate\\s',
    '\\bchmod\\s',
    '\\bchown\\s',
    '\\bshutdown\\b',
    '\\breboot\\b',
    '\\bpoweroff\\b',
    '\\binit\\s+0\\b',
    '\\bkill(?:all)?\\s',
    '\\bpkill\\s',
    '\\bsystemctl\\s+(?:stop|disable|mask)\\b',
    '\\bapt(?:-get)?\\s+(?:install|remove|purge)\\b',
    '\\bdnf\\s+install\\b',
    '\\bpacman\\s+-S\\b',
    '\\bsnap\\s+install\\b',
    '\\bflatpak\\s+install\\b',
    '\\bpip\\s+install\\b',
    '\\bnpm\\s+(?:install|i)\\s+-g\\b',
    '\\bcurl[^|]*\\|\\s*(?:ba)?sh\\b',
    '\\bwget[^|]*\\|\\s*(?:ba)?sh\\b',
  ].join('|'),
  'i'
);

export function isDangerousCommand(command: string): boolean {
  return DANGEROUS_COMMAND_PATTERN.test(command || '');
}

export class UniversalDesktopControlEngine {
  private readonly delay: (ms: number) => Promise<void>;
  private readonly context: ApplicationContextManager;
  private readonly permissions?: PermissionManager;
  private readonly files?: UniversalFileSystemEngine;
  private readonly adapterRegistry: ApplicationAdapterRegistry;
  private readonly runCommand?: UniversalDesktopOptions['runCommand'];
  private readonly visual?: UniversalDesktopOptions['visual'];
  private readonly previousState = new Map<string, DesktopApplication>();
  private readonly crashed = new Map<string, ApplicationCrashRecord>();
  private readonly intentionallyClosed = new Set<string>();

  constructor(
    private readonly driver: ApplicationControlDriver,
    private readonly registry = new DesktopApplicationRegistry(),
    options: UniversalDesktopOptions = {}
  ) {
    this.delay = driver.delay ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.context = options.context ?? new ApplicationContextManager();
    this.permissions = options.permissions;
    this.files = options.files;
    this.adapterRegistry = options.adapters ?? registry.getAdapterRegistry();
    this.runCommand = options.runCommand ?? driver.runCommand;
    this.visual = options.visual;
  }

  private recordInteraction(appQuery: string, summary: string): void {
    const application = this.registry.list(appQuery)[0] ?? this.registry.search(appQuery).best;
    if (application) {
      this.registry.recordInteraction(application.id, summary);
      this.context.ensure(application);
    }
  }

  /**
   * AT-SPI window titles change constantly for browsers and editors (the active
   * tab or document becomes the title), so pid identity is the primary signal.
   * The title only disambiguates when one process owns several visible windows.
   */
  private isSameWindow(
    left: WaylandAtspiWindow | undefined,
    right: WaylandAtspiWindow,
    allWindows: WaylandAtspiWindow[] = []
  ): boolean {
    if (!left || left.pid !== right.pid) return false;
    if (left.windowTitle && right.windowTitle && left.windowTitle === right.windowTitle) {
      return true;
    }
    const siblings = allWindows.filter(
      (window) => window.pid === right.pid && !window.isMinimized
    );
    return siblings.length <= 1;
  }

  /**
   * Ensure the user has approved XDG RemoteDesktop input. The portal prompt is
   * shown on demand; the driver is never assumed to already have control.
   */
  private async ensureRemoteInput(
    actionDescription: string
  ): Promise<{ ok: boolean; error?: string }> {
    if (this.driver.hasRemoteInput()) return { ok: true };
    if (!this.driver.warmRemoteInput) {
      return {
        ok: false,
        error: `Wayland input permission is required to ${actionDescription}. Accept the system RemoteDesktop prompt and retry.`,
      };
    }
    try {
      const warmed = await this.driver.warmRemoteInput();
      if (warmed.ok && this.driver.hasRemoteInput()) return { ok: true };
      return {
        ok: false,
        error:
          warmed.error ||
          `Wayland RemoteDesktop input permission was not granted, so I could not ${actionDescription}. Accept remote control in the system prompt and retry.`,
      };
    } catch (error) {
      return {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : `Could not request Wayland permission to ${actionDescription}.`,
      };
    }
  }

  private async restoreMinimizedWindow(
    target: WaylandAtspiWindow
  ): Promise<ApplicationControlResult> {
    return this.activateWindowViaSwitcher(target, 'restore');
  }

  /**
   * Activate a window through the GNOME window switcher. Clicking remembered
   * coordinates can focus whichever window is stacked on top of the target, so
   * Alt+Tab cycling (with AT-SPI verification) is the reliable fallback and the
   * primary path for minimized windows.
   */
  private async activateWindowViaSwitcher(
    target: WaylandAtspiWindow,
    mode: 'focus' | 'restore'
  ): Promise<ApplicationControlResult> {
    const action =
      mode === 'restore' ? 'restore a minimized window' : `focus ${target.appName}`;
    const input = await this.ensureRemoteInput(action);
    if (!input.ok) {
      return {
        ok: false,
        message: input.error || `Wayland input permission is required to ${action}.`,
        error: 'input_permission_required',
      };
    }

    const initialWindows = await this.driver.listWindows();
    const originalForeground = initialWindows.find((window) => window.isForeground);
    const succeed = (foreground: WaylandAtspiWindow): ApplicationControlResult => {
      this.recordInteraction(
        target.appName,
        mode === 'restore'
          ? 'Restored and focused minimized window'
          : 'Focused application window'
      );
      const application = this.registry.search(target.appName).best;
      if (application) this.context.setActive(application);
      return {
        ok: true,
        message:
          mode === 'restore' ? `Restored ${target.appName}.` : `Focused ${target.appName}.`,
        window: foreground,
      };
    };

    // Preferred path: hold the switcher modifier and press Tab `steps` times.
    // Releasing a fresh Alt+Tab each iteration just toggles between the two
    // most-recent windows on GNOME, which can never reach a third window.
    // Calling with incrementing steps visits every other window in turn.
    // (The hotkey loop below remains for drivers without cycleWindows.)
    if (this.driver.cycleWindows) {
      const maxAttempts = Math.min(30, Math.max(8, initialWindows.length + 4));
      let switchError: string | undefined;
      for (let steps = 1; steps <= maxAttempts; steps += 1) {
        const switchResult = await this.driver.cycleWindows(steps);
        if (!switchResult.ok) {
          switchError = switchResult.error;
          break;
        }
        await this.delay(160);
        const windows = await this.driver.listWindows();
        const foreground = windows.find((window) => window.isForeground);
        if (
          foreground &&
          this.isSameWindow(foreground, target, windows) &&
          !foreground.isMinimized
        ) {
          return succeed(foreground);
        }
      }

      let currentWindows = await this.driver.listWindows();
      let foreground = currentWindows.find((window) => window.isForeground);
      if (
        originalForeground &&
        !this.isSameWindow(foreground, originalForeground, currentWindows)
      ) {
        for (let steps = 1; steps <= maxAttempts; steps += 1) {
          const restoreResult = await this.driver.cycleWindows(steps);
          if (!restoreResult.ok) break;
          await this.delay(160);
          currentWindows = await this.driver.listWindows();
          foreground = currentWindows.find((window) => window.isForeground);
          if (originalForeground && this.isSameWindow(foreground, originalForeground, currentWindows)) {
            break;
          }
        }
      }
      if (switchError) {
        return {
          ok: false,
          message: switchError || 'Could not switch windows through the Wayland portal.',
          error: 'window_switch_failed',
        };
      }
      return {
        ok: false,
        message:
          originalForeground && this.isSameWindow(foreground, originalForeground, currentWindows)
            ? `Could not focus ${target.appName}; returned focus to the original window.`
            : `Could not focus ${target.appName}, and restoring the original focus could not be verified.`,
        error:
          originalForeground && this.isSameWindow(foreground, originalForeground, currentWindows)
            ? 'window_not_in_switcher'
            : 'focus_verification_failed',
      };
    }

    const maxCycles = Math.min(24, Math.max(6, initialWindows.length + 3));
    let originalSeen = 0;
    for (let index = 0; index < maxCycles; index += 1) {
      const switchResult = await this.driver.hotkey('ALT+TAB');
      if (!switchResult.ok) {
        return {
          ok: false,
          message: switchResult.error || 'Could not switch windows through the Wayland portal.',
          error: 'window_switch_failed',
        };
      }
      await this.delay(200);
      const windows = await this.driver.listWindows();
      const foreground = windows.find((window) => window.isForeground);
      if (
        foreground &&
        this.isSameWindow(foreground, target, windows) &&
        !foreground.isMinimized
      ) {
        return succeed(foreground);
      }
      if (originalForeground && this.isSameWindow(foreground, originalForeground, windows)) {
        originalSeen += 1;
        // Seeing the original window a second time means a full cycle finished
        // without meeting the target.
        if (originalSeen >= 2) {
          return {
            ok: false,
            message: `${target.appName} was not available in the GNOME window switcher; focus was returned to the original window.`,
            error: 'window_not_in_switcher',
          };
        }
      }
    }

    let currentWindows = await this.driver.listWindows();
    let foreground = currentWindows.find((window) => window.isForeground);
    for (
      let index = 0;
      index < maxCycles && Boolean(originalForeground) && !this.isSameWindow(foreground, originalForeground!, currentWindows);
      index += 1
    ) {
      const switchResult = await this.driver.hotkey('ALT+SHIFT+TAB');
      if (!switchResult.ok) break;
      await this.delay(200);
      currentWindows = await this.driver.listWindows();
      foreground = currentWindows.find((window) => window.isForeground);
    }
    return {
      ok: false,
      message:
        originalForeground && this.isSameWindow(foreground, originalForeground, currentWindows)
          ? `Could not focus ${target.appName}; returned focus to the original window.`
          : `Could not focus ${target.appName}, and restoring the original focus could not be verified.`,
      error:
        originalForeground && this.isSameWindow(foreground, originalForeground, currentWindows)
          ? 'window_not_in_switcher'
          : 'focus_verification_failed',
    };
  }

  /**
   * Refresh the registry from desktop entries, processes and AT-SPI windows.
   * Detects applications whose process/window disappeared unexpectedly.
   */
  public async discover(query = ''): Promise<DesktopApplication[]> {
    const [windows, processes] = await Promise.all([
      this.driver.listWindows(),
      this.driver.listProcesses ? this.driver.listProcesses() : Promise.resolve([]),
    ]);
    const applications = this.registry.update(
      this.driver.getInstalledApps(),
      windows,
      this.driver.hasRemoteInput(),
      processes
    );

    const processDiscoveryAvailable = Boolean(this.driver.listProcesses);
    const currentById = new Map(applications.map((application) => [application.id, application]));
    for (const [id, previous] of this.previousState.entries()) {
      if (
        previous.status !== 'running' &&
        previous.status !== 'active' &&
        previous.status !== 'minimized'
      ) {
        continue;
      }
      const current = currentById.get(id);
      const stillPresent = Boolean(
        current &&
          (current.windows.length > 0 ||
            (processDiscoveryAvailable && current.processIds.length > 0))
      );
      if (
        !stillPresent &&
        !this.intentionallyClosed.has(id) &&
        (processDiscoveryAvailable || current?.status === 'installed')
      ) {
        this.crashed.set(id, {
          application: {
            ...previous,
            status: 'installed',
            windows: [],
            windowIds: [],
            processIds: [],
            lastSeenAt: Date.now(),
          },
          detectedAt: Date.now(),
          reason: 'The application process or its last window disappeared unexpectedly.',
        });
      } else if (stillPresent) {
        this.crashed.delete(id);
      }
    }
    this.previousState.clear();
    for (const application of applications) {
      this.previousState.set(application.id, application);
      this.context.ensure(application);
    }
    const active = applications.find((application) =>
      application.windows.some((window) => window.isForeground)
    );
    if (active) {
      this.context.setActive(active);
      this.intentionallyClosed.delete(active.id);
    }

    const normalizedQuery = query.trim().toLowerCase();
    return applications.filter(
      (application) =>
        !normalizedQuery ||
        `${application.displayName} ${application.id} ${application.executable} ${application.desktopId}`
          .toLowerCase()
          .includes(normalizedQuery)
    );
  }

  public getCrashedApplications(): ApplicationCrashRecord[] {
    return [...this.crashed.values()];
  }

  public async reopenApplication(appQuery: string): Promise<ApplicationControlResult> {
    const crash = [...this.crashed.values()].find(
      (record) =>
        record.application.displayName.toLowerCase().includes(appQuery.toLowerCase()) ||
        record.application.id.toLowerCase().includes(appQuery.toLowerCase())
    );
    if (!crash) {
      return {
        ok: false,
        message: `No crashed application matched '${appQuery}'.`,
        error: 'application_not_crashed',
      };
    }
    this.crashed.delete(crash.application.id);
    this.intentionallyClosed.delete(crash.application.id);
    this.registry.clearClosed(crash.application.id);
    const result = await this.launchOrFocusApplication(crash.application.displayName);
    if (result.ok) {
      this.registry.recordInteraction(crash.application.id, 'Reopened after a detected crash');
    }
    return result;
  }

  /**
   * Resolve running AT-SPI windows for `appQuery`, falling back to all windows
   * matched against installed `.desktop` metadata and normalized aliases so
   * multi-word queries like "text editor" match `gnome-text-editor`.
   */
  private async findMatchingWindows(appQuery: string): Promise<WaylandAtspiWindow[]> {
    const direct = await this.driver.listWindows(appQuery);
    if (direct.length > 0 || !appQuery.trim()) {
      return direct;
    }

    const allWindows = await this.driver.listWindows();
    if (allWindows.length === 0) {
      return [];
    }

    const normalizedQuery = normalizeIdentifier(appQuery);
    const tokens = appQuery
      .trim()
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((tok) => tok.length >= 2);
    const matchesByQuery = (window: WaylandAtspiWindow): boolean => {
      const hay = `${window.appName} ${window.processName} ${window.windowTitle}`;
      const normHay = normalizeIdentifier(hay);
      if (normalizedQuery && normHay.includes(normalizedQuery)) return true;
      return tokens.length > 1 && tokens.every((tok) => hay.toLowerCase().includes(tok));
    };

    const tokenMatched = allWindows.filter(matchesByQuery);
    if (tokenMatched.length > 0) {
      return tokenMatched;
    }

    if (this.registry.list().length === 0) {
      await this.discover();
    }
    const search = this.registry.search(appQuery);
    if (search.matches.length === 0) {
      return [];
    }
    const installed = this.driver.getInstalledApps();
    const matchedEntries = installed.filter((entry) =>
      search.matches.some(
        (app) => app.desktopId === entry.desktopId || app.displayName === entry.name
      )
    );
    const pidSet = new Set(search.matches.flatMap((app) => app.processIds));
    return allWindows.filter(
      (window) =>
        pidSet.has(window.pid) ||
        matchedEntries.some((entry) => desktopEntryMatchesWindow(entry, window))
    );
  }

  public async focusApplication(appQuery: string): Promise<ApplicationControlResult> {
    const matching = await this.findMatchingWindows(appQuery);
    const target =
      matching.find((window) => window.isForeground) ??
      matching.find((window) => !window.isMinimized) ??
      matching[0];
    if (!target) {
      return {
        ok: false,
        message: `No running window matched '${appQuery}'.`,
        error: 'application_not_running',
      };
    }
    if (target.isForeground) {
      this.recordInteraction(appQuery, 'Focused active window');
      return { ok: true, message: `${target.appName} is already active.`, window: target };
    }
    if (target.isMinimized) {
      return this.restoreMinimizedWindow(target);
    }
    const input = await this.ensureRemoteInput(`focus ${target.appName}`);
    if (!input.ok) {
      return {
        ok: false,
        message: input.error || 'Wayland input permission is required to focus an existing window.',
        error: 'input_permission_required',
      };
    }

    const permission = await this.requestPermission({
      category: 'focus',
      description: `Focus ${target.appName} window`,
      target: target.windowTitle,
    });
    if (!permission.allowed) {
      return {
        ok: false,
        message: permission.reason,
        error: 'permission_denied',
      };
    }

    const boundsUsable =
      Boolean(target.bounds) &&
      target.bounds!.width > 20 &&
      target.bounds!.height > 20 &&
      // AT-SPI reports (0, 0) with the client size for Wayland-native
      // maximized windows. A title-bar click at y≈24 then lands on the GNOME
      // top bar (stealing focus from the target), so use the switcher instead.
      !(target.bounds!.y <= 0 && target.bounds!.width >= 1200 && target.bounds!.height >= 800);
    if (!boundsUsable) {
      return this.activateWindowViaSwitcher(target, 'focus');
    }

    const bounds = target.bounds!;
    const clickResult = await this.driver.click(
      Math.round(bounds.x + bounds.width / 2),
      Math.round(bounds.y + Math.min(24, Math.max(10, bounds.height * 0.03)))
    );
    if (clickResult.ok) {
      const deadline = Date.now() + 1500;
      while (Date.now() < deadline) {
        await this.delay(150);
        const current = await this.findMatchingWindows(appQuery);
        const verified = current.find(
          (window) => window.pid === target.pid && window.isForeground
        );
        if (verified) {
          this.recordInteraction(appQuery, 'Focused application window');
          const application = this.registry.search(appQuery).best;
          if (application) this.context.setActive(application);
          return { ok: true, message: `Focused ${verified.appName}.`, window: verified };
        }
      }
    }

    // A coordinate click can land on the always-on-top HUD, the GNOME panel, or
    // another stacked window. The switcher re-resolves the target by pid, so a
    // title change (browser tab) cannot break verification.
    const switched = await this.activateWindowViaSwitcher(target, 'focus');
    if (switched.ok) return switched;
    return {
      ok: false,
      message: `Focus was not verified for ${target.appName}. ${switched.message}`.trim(),
      error: switched.error || 'focus_verification_failed',
    };
  }

  public async launchOrFocusApplication(
    appQuery: string,
    filePath?: string
  ): Promise<ApplicationControlResult> {
    const matches = await this.findMatchingWindows(appQuery);
    const existing =
      matches.find((window) => window.isForeground) ??
      matches.find((window) => !window.isMinimized) ??
      matches[0];
    if (existing) {
      if (existing.isForeground) {
        this.recordInteraction(appQuery, 'Reused active application window');
        return {
          ok: true,
          message: `${existing.appName} is already active.`,
          window: existing,
        };
      }
      if (existing.isMinimized) {
        return this.restoreMinimizedWindow(existing);
      }
      return this.focusApplication(appQuery);
    }

    const permission = await this.requestPermission({
      category: 'launch',
      description: `Launch ${appQuery}`,
      target: appQuery,
    });
    if (!permission.allowed) {
      return { ok: false, message: permission.reason, error: 'permission_denied' };
    }

    const launchResult = await this.driver.launch({
      type: 'launch_app',
      app: appQuery,
      filePath,
    });
    if (!launchResult.ok) {
      return { ok: false, message: launchResult.message, error: launchResult.error };
    }

    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      await this.delay(250);
      const windows = await this.driver.listWindows(appQuery, true);
      if (windows.length > 0) {
        this.recordInteraction(appQuery, filePath ? `Opened ${filePath}` : 'Launched application');
        const application = this.registry.search(appQuery).best;
        if (application) {
          this.context.setActive(application);
          if (filePath) {
            this.context.setActiveFile(application.id, filePath);
          }
        }
        return {
          ok: true,
          message: `Launched ${windows[0].appName}; its window is visible to accessibility inspection.`,
          window: windows[0],
        };
      }
    }
    return {
      ok: false,
      message: `Launch was requested for '${appQuery}', but no accessible application window appeared. It may still be starting or may not expose AT-SPI.`,
      error: 'launch_verification_failed',
    };
  }

  public async launchApplication(
    appQuery: string,
    filePath?: string
  ): Promise<ApplicationControlResult> {
    return this.launchOrFocusApplication(appQuery, filePath);
  }

  public async switchApplication(
    fromQuery: string | undefined,
    toQuery: string
  ): Promise<ApplicationControlResult> {
    const from = fromQuery?.trim();
    if (from) {
      const source = this.registry.search(from).best;
      if (source) {
        this.context.setActive(source);
        this.context.setTask(source.id, 'Backgrounded while switching applications');
      }
    }
    const result = await this.launchOrFocusApplication(toQuery);
    if (result.ok) {
      const target = this.registry.search(toQuery).best;
      if (target) this.context.setActive(target);
    }
    return result;
  }

  public async inspectApplication(appQuery?: string): Promise<ApplicationControlResult> {
    const windows = await this.driver.listWindows(appQuery, true);
    const window =
      windows.find((candidate) => candidate.isForeground) ?? windows[0];
    if (!window) {
      return {
        ok: false,
        message: appQuery
          ? `No readable window matched '${appQuery}'.`
          : 'No readable application window is active.',
        error: 'application_not_readable',
      };
    }
    this.recordInteraction(appQuery || window.appName, 'Inspected accessible application content');
    return { ok: true, message: `Read ${window.appName}.`, window };
  }

  public async closeApplication(appQuery: string): Promise<ApplicationControlResult> {
    const matches = await this.findMatchingWindows(appQuery);
    const target =
      matches.find((window) => window.isForeground) ??
      matches.find((window) => !window.isMinimized) ??
      matches[0];
    if (!target) {
      return {
        ok: false,
        message: `No running window matched '${appQuery}'.`,
        error: 'application_not_running',
      };
    }
    if (target.isMinimized) {
      return {
        ok: false,
        message: `${target.appName} is minimized; restore it first before closing.`,
        error: 'window_minimized',
      };
    }
    const permission = await this.requestPermission({
      category: 'close',
      description: `Close ${target.appName}`,
      target: target.windowTitle,
    });
    if (!permission.allowed) {
      return { ok: false, message: permission.reason, error: 'permission_denied' };
    }
    const focusResult = await this.focusApplication(appQuery);
    if (!focusResult.ok) return focusResult;
    if (focusResult.window?.pid !== target.pid) {
      return {
        ok: false,
        message: 'The application window changed before it could be closed.',
        error: 'target_window_changed',
      };
    }

    const closeResult = await this.driver.hotkey('ALT+F4');
    if (!closeResult.ok) {
      return {
        ok: false,
        message: closeResult.error || `Could not close ${target.appName}.`,
        error: 'close_input_failed',
      };
    }
    const deadline = Date.now() + 1800;
    while (Date.now() < deadline) {
      await this.delay(150);
      const windows = await this.findMatchingWindows(appQuery);
      if (!windows.some((window) => window.pid === target.pid)) {
        this.recordInteraction(appQuery, 'Closed application window');
        const application = this.registry.search(appQuery).best;
        if (application) {
          this.intentionallyClosed.add(application.id);
          this.registry.markClosed(application.id);
        }
        return { ok: true, message: `Closed the ${target.appName} window.` };
      }
    }
    return {
      ok: false,
      message: `Close was not verified for ${target.appName}; it may have an unsaved-changes dialog.`,
      error: 'close_verification_failed',
    };
  }

  public async findControls(
    appQuery: string,
    labelQuery: string
  ): Promise<{ window: WaylandAtspiWindow | null; controls: NonNullable<WaylandAtspiWindow['controls']> }> {
    const inspection = await this.inspectApplication(appQuery);
    if (!inspection.window) return { window: null, controls: [] };
    const normalizedQuery = labelQuery.trim().toLowerCase();
    const controls =
      inspection.window.controls?.filter((control) =>
        control.label.toLowerCase().includes(normalizedQuery)
      ) ?? [];
    return { window: inspection.window, controls };
  }

  public getContextRegistry(): DesktopApplicationRegistry {
    return this.registry;
  }

  public getContextManager(): ApplicationContextManager {
    return this.context;
  }

  public getAdapterRegistry(): ApplicationAdapterRegistry {
    return this.adapterRegistry;
  }

  public async resolveApplication(appQuery?: string): Promise<{
    ok: boolean;
    application?: DesktopApplication;
    window?: WaylandAtspiWindow;
    ambiguous?: DesktopApplication[];
    matches: DesktopApplication[];
    message: string;
    error?: string;
  }> {
    const query = (appQuery || '').trim();
    if (this.registry.list().length === 0) {
      await this.discover();
    }
    const windows = await this.driver.listWindows(query || undefined, true);
    const foreground = windows.find((window) => window.isForeground);

    if (query) {
      let search = this.registry.search(query);
      if (search.matches.length === 0) {
        // The application may have been installed after the last discovery pass.
        await this.discover();
        search = this.registry.search(query);
      }
      if (search.matches.length === 0) {
        const liveWindow = windows[0];
        if (!liveWindow) {
          return {
            ok: false,
            matches: [],
            message: `No installed or running application matched '${query}'.`,
            error: 'application_not_found',
          };
        }
        const fallback: DesktopApplication = {
          id: `running:${String(liveWindow.processName || liveWindow.appName).toLowerCase()}`,
          displayName: liveWindow.appName,
          desktopId: '',
          executable: liveWindow.processName,
          adapterId: 'desktop-generic',
          categories: [],
          status: liveWindow.isForeground ? 'active' : 'running',
          windows: [liveWindow],
          windowIds: [`${liveWindow.pid}`],
          processIds: [liveWindow.pid],
          capabilities: [
            'focus',
            'inspect',
            'read_accessible_content',
            ...(this.driver.hasRemoteInput() ? (['approved_ui_input'] as const) : []),
          ],
          recentInteractions: [],
          lastSeenAt: Date.now(),
        };
        return {
          ok: true,
          application: fallback,
          window: liveWindow,
          matches: [fallback],
          message: `Using running application ${fallback.displayName}.`,
        };
      }
      if (search.ambiguous) {
        return {
          ok: false,
          ambiguous: search.matches.slice(0, 5),
          matches: search.matches,
          message: `Multiple applications match '${query}': ${search.matches
            .slice(0, 5)
            .map((application) => application.displayName)
            .join(', ')}. Please clarify which one.`,
          error: 'application_ambiguous',
        };
      }
      const application = search.best ?? search.matches[0];
      const window =
        application.windows.find((candidate) => candidate.isForeground) ??
        application.windows[0] ??
        windows[0];
      this.context.setActive(application);
      return {
        ok: true,
        application,
        window,
        matches: search.matches,
        message: `Using ${application.displayName}.`,
      };
    }

    if (foreground) {
      const application = this.registry.list().find((candidate) =>
        candidate.windows.some(
          (window) =>
            window.pid === foreground.pid && window.windowTitle === foreground.windowTitle
        )
      );
      if (application) {
        this.context.setActive(application);
        return {
          ok: true,
          application,
          window: foreground,
          matches: [application],
          message: `Using the active ${application.displayName}.`,
        };
      }
    }

    const resolved = this.context.resolveTarget(undefined, this.registry.list(), foreground);
    if (resolved.ok && resolved.application) {
      return {
        ok: true,
        application: resolved.application,
        window:
          resolved.application.windows.find((window) => window.isForeground) ??
          resolved.application.windows[0],
        matches: [resolved.application],
        message: resolved.message,
      };
    }
    return {
      ok: false,
      matches: [],
      message: resolved.message,
      error: resolved.error,
    };
  }

  public async inspectApplicationState(appQuery?: string): Promise<{
    ok: boolean;
    inspection?: ApplicationInspection;
    message: string;
    error?: string;
  }> {
    const resolved = await this.resolveApplication(appQuery);
    if (!resolved.ok || !resolved.application) {
      return { ok: false, message: resolved.message, error: resolved.error };
    }
    const windowQuery =
      resolved.window?.appName?.trim() || resolved.application.displayName;
    const windows = await this.driver.listWindows(windowQuery, true);
    const window =
      windows.find((candidate) => candidate.isForeground) ??
      windows.find(
        (candidate) =>
          candidate.pid === resolved.window?.pid &&
          candidate.windowTitle === resolved.window?.windowTitle
      ) ??
      windows[0] ??
      resolved.window ??
      null;
    const elements = this.extractElements(window);
    const limitations: string[] = [];
    if (!window) {
      limitations.push('The application is running but exposes no accessible window.');
    }
    if (window && elements.length === 0) {
      limitations.push(
        'The window exposes no interactive accessibility controls. Enable the application accessibility mode (for Chromium-based browsers, launch with --force-renderer-accessibility) or check whether a sandbox (for example AppArmor) is blocking AT-SPI.'
      );
    }
    const inspection: ApplicationInspection = {
      application: resolved.application,
      window,
      context: this.context.ensure(resolved.application),
      adapterId: resolved.application.adapterId,
      capabilities: resolved.application.capabilities,
      visibleText: window?.visibleText || '',
      elements,
      limitations,
    };
    this.registry.recordInteraction(
      resolved.application.id,
      'Inspected application state and visible content'
    );
    return { ok: true, inspection, message: `Inspected ${resolved.application.displayName}.` };
  }

  public async readVisibleContent(appQuery?: string): Promise<{
    ok: boolean;
    text: string;
    window?: WaylandAtspiWindow | null;
    message: string;
    error?: string;
  }> {
    const inspection = await this.inspectApplicationState(appQuery);
    if (!inspection.ok || !inspection.inspection) {
      return {
        ok: false,
        text: '',
        message: inspection.message,
        error: inspection.error,
      };
    }
    const text =
      inspection.inspection.visibleText || inspection.inspection.window?.windowTitle || '';
    return {
      ok: true,
      text,
      window: inspection.inspection.window,
      message: text
        ? `Read ${text.length} characters from ${inspection.inspection.application.displayName}.`
        : `No accessible text was exposed by ${inspection.inspection.application.displayName}.`,
    };
  }

  public async findUiElements(
    appQuery: string | undefined,
    labelQuery: string
  ): Promise<{ ok: boolean; elements: UiElement[]; message: string; error?: string }> {
    const inspection = await this.inspectApplicationState(appQuery);
    if (!inspection.ok || !inspection.inspection) {
      return { ok: false, elements: [], message: inspection.message, error: inspection.error };
    }
    const query = (labelQuery || '').trim().toLowerCase();
    let elements = inspection.inspection.elements.filter((element) =>
      element.label.toLowerCase().includes(query)
    );
    if (elements.length === 0 && this.visual?.findText && this.visualOcrAvailable() && query) {
      const visual = await this.visual.findText(labelQuery);
      if (visual.ok && typeof visual.x === 'number' && typeof visual.y === 'number') {
        elements = [
          {
            role: 'visual text',
            label: labelQuery,
            x: visual.x,
            y: visual.y,
            width: 1,
            height: 1,
            source: 'visual',
          },
        ];
      }
    }
    return {
      ok: elements.length > 0,
      elements,
      message:
        elements.length > 0
          ? `Found ${elements.length} UI element(s) matching '${labelQuery}'.`
          : `No UI element matched '${labelQuery}'. Accessibility exposed ${inspection.inspection.elements.length} element(s)${
              this.visualOcrAvailable()
                ? ''
                : '; visual OCR is not available on this system.'
            }`,
      error: elements.length > 0 ? undefined : 'element_not_found',
    };
  }

  public async performAction(
    appQuery: string | undefined,
    action: string,
    params: Record<string, unknown> = {}
  ): Promise<ApplicationActionResult> {
    const resolved = await this.resolveApplication(appQuery);
    if (!resolved.ok || !resolved.application) {
      return {
        ok: false,
        message: resolved.message,
        error: resolved.error,
        steps: [],
      };
    }
    const application = resolved.application;
    const adapter =
      this.adapterRegistry.get(application.adapterId) ?? this.adapterRegistry.resolve(application);
    if (!adapter) {
      return {
        ok: false,
        message: `No adapter is available for ${application.displayName}.`,
        error: 'adapter_not_found',
        application,
        steps: [],
      };
    }

    const window =
      (await this.driver.listWindows(application.displayName, true)).find(
        (candidate) => candidate.isForeground
      ) ?? resolved.window;
    const securityPrompt = window
      ? detectSecurityPrompt(
          window.windowTitle,
          window.visibleText || '',
          (window.controls || []).map((control) => control.label)
        )
      : null;
    if (securityPrompt) {
      return {
        ok: false,
        message: `Refusing to automate an authentication or security prompt (${securityPrompt}). Please complete it yourself.`,
        error: 'security_prompt_detected',
        application,
        window,
        steps: [],
      };
    }

    const state: AdapterState = {
      application,
      window,
      context: this.context.ensure(application),
    };

    let plan: AdapterPlan;
    try {
      if (!adapter.planAction) {
        throw new Error(`Adapter '${adapter.id}' does not implement action planning.`);
      }
      plan = await adapter.planAction(
        { action, params },
        state,
        this.createAdapterServices()
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Adapter action failed.';
      return {
        ok: false,
        message,
        error: 'adapter_action_failed',
        application,
        window,
        steps: [],
      };
    }

    const executed = await this.executePlan(plan, application, window);
    const contextPatch = executed.contextPatch;
    if (contextPatch) {
      this.context.patch(application.id, contextPatch);
    }
    this.registry.recordInteraction(
      application.id,
      `${action}${plan.expectedResult ? `: ${plan.expectedResult}` : ''}`.slice(0, 400)
    );

    const explicitVerification = executed.steps.some(
      (step) => step.type === 'verify_window_title' && step.verified
    );
    const result: ApplicationActionResult = {
      ok: executed.ok,
      message: executed.ok
        ? plan.expectedResult || `${action} completed.`
        : executed.message,
      error: executed.ok ? undefined : executed.error,
      application,
      window: executed.window ?? window,
      context: this.context.get(application.id) ?? undefined,
      expectedResult: plan.expectedResult,
      steps: executed.steps,
      output: executed.output,
      verification: executed.ok
        ? {
            attempted: true,
            verified: explicitVerification || Boolean(executed.verified),
            detail: explicitVerification
              ? 'Window title was re-read after the action.'
              : executed.verified
                ? 'The resulting state was re-read and matched the expected outcome.'
                : 'The action executed, but no independent visual state change could be verified.',
          }
        : undefined,
    };
    if (result.ok && result.window) {
      this.context.setActive(application);
    }
    return result;
  }

  public async openUrl(url: string, appQuery?: string): Promise<ApplicationControlResult> {
    const permission = await this.requestPermission({
      category: 'launch',
      description: `Open URL ${url}${appQuery ? ` in ${appQuery}` : ''}`,
      target: url,
    });
    if (!permission.allowed) {
      return { ok: false, message: permission.reason, error: 'permission_denied' };
    }
    const result = await this.driver.launch({
      type: 'open_url',
      app: appQuery || null,
      url,
    });
    return { ok: result.ok, message: result.message, error: result.error };
  }

  public async runCommandInContext(
    command: string,
    options: { cwd?: string; timeoutMs?: number } = {}
  ): Promise<CommandResult> {
    if (!this.runCommand) {
      return {
        ok: false,
        stdout: '',
        stderr: '',
        error: 'Command execution is not available in this environment.',
      };
    }
    const dangerous = isDangerousCommand(command);
    const permission = await this.requestPermission({
      category: dangerous ? 'dangerous_command' : 'input',
      description: `Run shell command: ${command}`,
      target: options.cwd,
    });
    if (!permission.allowed) {
      return { ok: false, stdout: '', stderr: '', error: permission.reason };
    }
    return this.runCommand('bash', ['-lc', command], options);
  }

  public getAutomationStatus(): {
    platform: string;
    nativeLayer: boolean;
    accessibilityLayer: boolean;
    visualLayer: boolean;
    visualOcr: boolean;
    inputLayer: boolean;
    permissionMode: string;
    adapterIds: string[];
  } {
    return {
      platform: process.platform,
      nativeLayer: this.driver.getInstalledApps().length > 0 || Boolean(this.runCommand),
      accessibilityLayer: true,
      visualLayer: Boolean(this.visual?.available),
      visualOcr: this.visualOcrAvailable(),
      inputLayer: this.driver.hasRemoteInput(),
      permissionMode: this.permissions?.getMode() ?? 'unmanaged',
      adapterIds: this.adapterRegistry.list().map((adapter) => adapter.id),
    };
  }

  private visualOcrAvailable(): boolean {
    return Boolean(this.visual?.isOcrAvailable?.() ?? this.visual?.ocrAvailable);
  }

  private createAdapterServices(): AdapterServices {
    if (!this.files) {
      throw new Error('The universal file-system engine is not configured.');
    }
    return {
      files: this.files,
      runCommand: async (command, args = [], options = {}) => {
        if (!this.runCommand) {
          return {
            ok: false,
            stdout: '',
            stderr: '',
            error: 'Command execution is not available in this environment.',
          };
        }
        const dangerous = isDangerousCommand([command, ...args].join(' '));
        const permission = await this.requestPermission({
          category: dangerous ? 'dangerous_command' : 'input',
          description: `Run command: ${command} ${args.join(' ')}`.trim(),
          target: options.cwd,
        });
        if (!permission.allowed) {
          return { ok: false, stdout: '', stderr: '', error: permission.reason };
        }
        return this.runCommand(command, args, options);
      },
    };
  }

  private async requestPermission(request: {
    category: Parameters<PermissionManager['request']>[0]['category'];
    description: string;
    target?: string;
    applicationId?: string;
  }): Promise<{ allowed: boolean; reason: string }> {
    if (!this.permissions) return { allowed: true, reason: 'Permission manager not configured.' };
    const decision = await this.permissions.request(request);
    return { allowed: decision.allowed, reason: decision.reason };
  }

  private extractElements(window: WaylandAtspiWindow | null | undefined): UiElement[] {
    if (!window?.controls) return [];
    return window.controls.map((control) => ({
      role: control.role,
      label: control.label,
      x: control.x,
      y: control.y,
      width: control.width,
      height: control.height,
      source: 'accessibility' as const,
    }));
  }

  private async executePlan(
    plan: AdapterPlan,
    application: DesktopApplication,
    initialWindow?: WaylandAtspiWindow
  ): Promise<{
    ok: boolean;
    message: string;
    error?: string;
    steps: StepExecutionResult[];
    output?: string;
    window?: WaylandAtspiWindow;
    verified?: boolean;
    contextPatch?: Partial<ApplicationContextState>;
  }> {
    const steps: StepExecutionResult[] = [];
    let output: string | undefined;
    let window = initialWindow;
    let contextPatch: Partial<ApplicationContextState> | undefined;
    let verified = false;

    for (const step of plan.steps) {
      const result = await this.executeStep(step, application);
      steps.push(result.step);
      if (result.output) output = output ? `${output}\n${result.output}` : result.output;
      if (result.window) window = result.window;
      if (result.contextPatch) contextPatch = { ...contextPatch, ...result.contextPatch };
      if (result.verified) verified = true;
      if (!result.step.ok) {
        return {
          ok: false,
          message: result.step.message,
          error: result.step.type === 'run_command' ? 'command_failed' : 'step_failed',
          steps,
          output,
          window,
          contextPatch,
          verified,
        };
      }
    }

    return {
      ok: true,
      message: plan.expectedResult || 'Action completed.',
      steps,
      output,
      window,
      contextPatch,
      verified,
    };
  }

  private async executeStep(
    step: AdapterPlanStep,
    application: DesktopApplication
  ): Promise<{
    step: StepExecutionResult;
    output?: string;
    window?: WaylandAtspiWindow;
    verified?: boolean;
    contextPatch?: Partial<ApplicationContextState>;
  }> {
    const fail = (message: string, type = step.type): { step: StepExecutionResult } => ({
      step: { type, ok: false, message },
    });

    switch (step.type) {
      case 'wait':
        await this.delay(step.ms);
        return { step: { type: step.type, ok: true, message: `Waited ${step.ms}ms.` } };

      case 'focus': {
        const query = step.appQuery || application.displayName;
        const result = await this.focusApplication(query);
        return {
          step: { type: step.type, ok: result.ok, message: result.message },
          window: result.window,
        };
      }

      case 'launch': {
        const query = step.appQuery || application.displayName;
        const result = await this.launchOrFocusApplication(query, step.filePath);
        return {
          step: { type: step.type, ok: result.ok, message: result.message },
          window: result.window,
        };
      }

      case 'open_url': {
        const result = await this.openUrl(step.url, step.appQuery || application.displayName);
        return { step: { type: step.type, ok: result.ok, message: result.message } };
      }

      case 'click_control': {
        const found = await this.findControls(
          step.appQuery || application.displayName,
          step.label
        );
        if (found.controls.length !== 1) {
          return fail(
            found.controls.length > 1
              ? `Control '${step.label}' is ambiguous (${found.controls.length} matches).`
              : `Control '${step.label}' was not found in the accessible window.`,
            step.type
          );
        }
        const input = await this.ensureRemoteInput(`click '${step.label}'`);
        if (!input.ok) {
          return fail(input.error || 'Wayland input permission is required to click UI controls.', step.type);
        }
        const control = found.controls[0];
        const x = Math.round(control.x + control.width / 2);
        const y = Math.round(control.y + control.height / 2);
        const click = await this.driver.click(x, y);
        return {
          step: {
            type: step.type,
            ok: click.ok,
            message: click.ok
              ? `Clicked '${control.label}' at (${x}, ${y}).`
              : click.error || 'Click failed.',
            verified: click.ok,
          },
          window: found.window ?? undefined,
        };
      }

      case 'click': {
        const input = await this.ensureRemoteInput('click on the screen');
        if (!input.ok) {
          return fail(input.error || 'Wayland input permission is required for mouse clicks.', step.type);
        }
        const click = await this.driver.click(step.x, step.y);
        return {
          step: {
            type: step.type,
            ok: click.ok,
            message: click.ok ? `Clicked (${step.x}, ${step.y}).` : click.error || 'Click failed.',
            verified: click.ok,
          },
        };
      }

      case 'type_text': {
        if (!this.driver.typeText) {
          return fail('Text input is not available in this environment.', step.type);
        }
        const input = await this.ensureRemoteInput('type text');
        if (!input.ok) {
          return fail(input.error || 'Wayland input permission is required to type text.', step.type);
        }
        const typed = await this.driver.typeText(step.text);
        return {
          step: {
            type: step.type,
            ok: typed.ok,
            message:
              typed.message ||
              (typed.ok ? `Typed ${step.text.length} character(s).` : typed.error || 'Typing failed.'),
            verified: typed.ok,
          },
        };
      }

      case 'hotkey': {
        const input = await this.ensureRemoteInput(`send ${step.shortcut}`);
        if (!input.ok) {
          return fail(input.error || 'Wayland input permission is required to send shortcuts.', step.type);
        }
        const hotkey = await this.driver.hotkey(step.shortcut);
        return {
          step: {
            type: step.type,
            ok: hotkey.ok,
            message: hotkey.ok
              ? `Sent ${step.shortcut}.`
              : hotkey.error || 'Shortcut failed.',
            verified: hotkey.ok,
          },
        };
      }

      case 'scroll': {
        if (!this.driver.scroll) {
          return fail('Scrolling is not available in this environment.', step.type);
        }
        const input = await this.ensureRemoteInput('scroll the application');
        if (!input.ok) {
          return fail(input.error || 'Wayland input permission is required to scroll.', step.type);
        }
        const scroll = await this.driver.scroll(step.direction, step.amount);
        return {
          step: {
            type: step.type,
            ok: scroll.ok,
            message:
              scroll.message ||
              (scroll.ok ? `Scrolled ${step.direction}.` : scroll.error || 'Scroll failed.'),
            verified: scroll.ok,
          },
        };
      }

      case 'file': {
        if (!this.files) {
          return fail('The universal file-system engine is not configured.', step.type);
        }
        const result = await this.files.execute(step.operation);
        return {
          step: {
            type: step.type,
            ok: result.ok,
            message: result.message,
            verified: result.verified,
            output: result.content,
          },
        };
      }

      case 'run_command': {
        const commandLine = [step.command, ...(step.args || [])].join(' ');
        const dangerous = isDangerousCommand(commandLine);
        const permission = await this.requestPermission({
          category: dangerous ? 'dangerous_command' : 'input',
          description: `Run command: ${commandLine}`,
          target: step.cwd,
        });
        if (!permission.allowed) {
          return fail(permission.reason, step.type);
        }
        if (!this.runCommand) {
          return fail('Command execution is not available.', step.type);
        }
        const result = await this.runCommand(step.command, step.args || [], {
          cwd: step.cwd,
          timeoutMs: step.timeoutMs,
        });
        return {
          step: {
            type: step.type,
            ok: result.ok,
            message: result.ok
              ? `Command exited successfully.`
              : result.error || result.stderr || 'Command failed.',
            output: `$ ${commandLine}\n${result.stdout}${
              result.stderr ? `\n[stderr]\n${result.stderr}` : ''
            }`.trim(),
            verified: result.ok,
          },
          output: `$ ${commandLine}\n${result.stdout}${
            result.stderr ? `\n[stderr]\n${result.stderr}` : ''
          }`.trim(),
        };
      }

      case 'verify_window_title': {
        const deadline = Date.now() + (step.timeoutMs ?? 2500);
        while (Date.now() < deadline) {
          const windows = await this.driver.listWindows(application.displayName, false);
          const match = windows.find((window) =>
            window.windowTitle.toLowerCase().includes(step.contains.toLowerCase())
          );
          if (match) {
            return {
              step: {
                type: step.type,
                ok: true,
                message: `Verified window title contains '${step.contains}'.`,
                verified: true,
              },
              window: match,
              verified: true,
            };
          }
          await this.delay(200);
        }
        return fail(
          `Window title did not contain '${step.contains}' before the verification timeout.`
        );
      }

      case 'set_context': {
        return {
          step: { type: step.type, ok: true, message: 'Application context updated.' },
          contextPatch: step.patch,
        };
      }

      default: {
        const exhaustive: never = step;
        return fail(`Unsupported plan step: ${JSON.stringify(exhaustive)}`);
      }
    }
  }
}

export function createApplicationControlDriver(
  launcher: DesktopAssistantLauncher,
  windows: (query?: string, includeTree?: boolean) => Promise<WaylandAtspiWindow[]>,
  hasRemoteInput: () => boolean,
  click: (x: number, y: number) => Promise<{ ok: boolean; error?: string }>,
  getInstalledApps: () => LinuxDesktopAppEntry[],
  hotkey: (shortcut: string) => Promise<{ ok: boolean; error?: string }>,
  extras: {
    cycleWindows?: (steps: number, reverse?: boolean) => Promise<{ ok: boolean; error?: string }>;
    typeText?: (text: string) => Promise<{ ok: boolean; error?: string; message?: string }>;
    scroll?: (
      direction: 'up' | 'down',
      amount?: number
    ) => Promise<{ ok: boolean; error?: string; message?: string }>;
    listProcesses?: () => Promise<RunningProcessInfo[]>;
    warmRemoteInput?: () => Promise<{
      ok: boolean;
      remoteInputEnabled?: boolean;
      error?: string;
    }>;
    runCommand?: (
      command: string,
      args?: string[],
      options?: { cwd?: string; timeoutMs?: number }
    ) => Promise<CommandResult>;
  } = {}
): ApplicationControlDriver {
  return {
    getInstalledApps,
    listWindows: async (query, includeTree) =>
      dedupeAtspiWindows(await windows(query, includeTree)),
    hasRemoteInput,
    warmRemoteInput: extras.warmRemoteInput,
    launch: (request) => launcher.launch(request),
    click,
    hotkey,
    cycleWindows: extras.cycleWindows,
    typeText: extras.typeText,
    scroll: extras.scroll,
    listProcesses: extras.listProcesses,
    runCommand: extras.runCommand,
  };
}

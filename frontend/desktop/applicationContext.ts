import type { DesktopApplication } from './applicationRegistry';
import type { WaylandAtspiWindow } from './waylandDesktopAgent';

/**
 * Per-application conversational and task context.
 *
 * Contexts are deliberately stored per application id. A browser tab, an IDE
 * workspace, a file-manager directory and a terminal working directory never
 * share a slot, which prevents cross-application context bleed.
 */

export interface BrowserContext {
  title?: string;
  url?: string;
  tabIndex?: number;
}

export interface ApplicationContextState {
  applicationId: string;
  displayName: string;
  activeWindowTitle?: string;
  workspacePath?: string;
  activeFilePath?: string;
  directoryPath?: string;
  terminalCwd?: string;
  browser?: BrowserContext;
  selection?: string;
  activeTask?: string;
  updatedAt: number;
}

export interface ConversationTurn {
  applicationId: string;
  timestamp: number;
  userText: string;
  summary: string;
}

export interface ContextResolution {
  ok: boolean;
  application?: DesktopApplication;
  context?: ApplicationContextState;
  ambiguous?: DesktopApplication[];
  error?: string;
  message: string;
}

function normalize(value: string | undefined | null): string {
  return (value || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function emptyContext(application: DesktopApplication): ApplicationContextState {
  return {
    applicationId: application.id,
    displayName: application.displayName,
    activeWindowTitle: application.windows.find((window) => window.isForeground)?.windowTitle,
    updatedAt: Date.now(),
  };
}

export class ApplicationContextManager {
  private readonly contexts = new Map<string, ApplicationContextState>();
  private readonly turns: ConversationTurn[] = [];
  private activeApplicationId: string | null = null;

  constructor(private readonly maxTurns = 60) {}

  public setActive(application: DesktopApplication | string | null): ApplicationContextState | null {
    if (!application) {
      this.activeApplicationId = null;
      return null;
    }
    if (typeof application === 'string') {
      this.activeApplicationId = application;
      return this.contexts.get(application) ?? null;
    }
    this.activeApplicationId = application.id;
    const existing = this.contexts.get(application.id);
    const next: ApplicationContextState = {
      ...(existing ?? emptyContext(application)),
      applicationId: application.id,
      displayName: application.displayName,
      activeWindowTitle:
        application.windows.find((window) => window.isForeground)?.windowTitle ??
        existing?.activeWindowTitle,
      activeTask: application.activeTask ?? existing?.activeTask,
      updatedAt: Date.now(),
    };
    this.contexts.set(application.id, next);
    return next;
  }

  public getActiveId(): string | null {
    return this.activeApplicationId;
  }

  public get(applicationId: string): ApplicationContextState | null {
    return this.contexts.get(applicationId) ?? null;
  }

  public ensure(application: DesktopApplication): ApplicationContextState {
    const existing = this.contexts.get(application.id);
    if (existing) {
      return existing;
    }
    const created = emptyContext(application);
    this.contexts.set(application.id, created);
    return created;
  }

  public patch(
    applicationId: string,
    patch: Partial<Omit<ApplicationContextState, 'applicationId' | 'displayName'>>
  ): ApplicationContextState | null {
    const existing = this.contexts.get(applicationId);
    if (!existing) return null;
    const next: ApplicationContextState = {
      ...existing,
      ...patch,
      updatedAt: Date.now(),
    };
    this.contexts.set(applicationId, next);
    return next;
  }

  public setWorkspace(applicationId: string, workspacePath: string): ApplicationContextState | null {
    return this.patch(applicationId, { workspacePath });
  }

  public setActiveFile(applicationId: string, activeFilePath: string): ApplicationContextState | null {
    return this.patch(applicationId, { activeFilePath });
  }

  public setDirectory(applicationId: string, directoryPath: string): ApplicationContextState | null {
    return this.patch(applicationId, { directoryPath });
  }

  public setTerminalCwd(applicationId: string, terminalCwd: string): ApplicationContextState | null {
    return this.patch(applicationId, { terminalCwd });
  }

  public setBrowser(
    applicationId: string,
    browser: BrowserContext
  ): ApplicationContextState | null {
    return this.patch(applicationId, { browser });
  }

  public setTask(applicationId: string, activeTask: string | null): ApplicationContextState | null {
    return this.patch(applicationId, { activeTask: activeTask ?? undefined });
  }

  public recordTurn(applicationId: string, userText: string, summary: string): void {
    const cleanUser = userText.trim().slice(0, 800);
    const cleanSummary = summary.trim().slice(0, 800);
    if (!cleanUser || !cleanSummary) return;
    this.turns.push({
      applicationId,
      timestamp: Date.now(),
      userText: cleanUser,
      summary: cleanSummary,
    });
    if (this.turns.length > this.maxTurns) {
      this.turns.splice(0, this.turns.length - this.maxTurns);
    }
  }

  public recentTurns(applicationId?: string, limit = 10): ConversationTurn[] {
    return this.turns
      .filter((turn) => !applicationId || turn.applicationId === applicationId)
      .slice(-Math.max(1, limit));
  }

  /**
   * Resolve which application (and which of its contexts) a request refers to.
   * Explicit application names win. Otherwise the currently foreground
   * application is used. Genuine ambiguity is returned instead of guessed.
   */
  public resolveTarget(
    query: string | undefined,
    applications: DesktopApplication[],
    window?: WaylandAtspiWindow
  ): ContextResolution {
    const cleanQuery = (query || '').trim();
    if (cleanQuery) {
      const normalized = normalize(cleanQuery);
      const matches = applications.filter((application) =>
        normalize(
          `${application.displayName} ${application.id} ${application.executable} ${application.desktopId}`
        ).includes(normalized)
      );
      if (matches.length === 0) {
        return {
          ok: false,
          error: 'application_not_found',
          message: `No installed or running application matched '${cleanQuery}'.`,
        };
      }
      if (matches.length > 1) {
        const activeMatches = matches.filter((application) =>
          application.windows.some((window) => window.isForeground)
        );
        if (activeMatches.length === 1) {
          return {
            ok: true,
            application: activeMatches[0],
            context: this.ensure(activeMatches[0]),
            message: `Using the active ${activeMatches[0].displayName} window.`,
          };
        }
        return {
          ok: false,
          ambiguous: matches,
          error: 'application_ambiguous',
          message: `Multiple applications match '${cleanQuery}': ${matches
            .map((application) => application.displayName)
            .join(', ')}. Please clarify which one.`,
        };
      }
      return {
        ok: true,
        application: matches[0],
        context: this.ensure(matches[0]),
        message: `Using ${matches[0].displayName}.`,
      };
    }

    const foreground =
      applications.find((application) =>
        application.windows.some((window) => window.isForeground)
      ) ??
      (window
        ? applications.find((application) =>
            application.windows.some(
              (candidate) =>
                candidate.pid === window.pid &&
                candidate.windowTitle === window.windowTitle
            )
          )
        : undefined);
    if (foreground) {
      return {
        ok: true,
        application: foreground,
        context: this.ensure(foreground),
        message: `Using the active ${foreground.displayName}.`,
      };
    }
    if (this.activeApplicationId) {
      const remembered = applications.find(
        (application) => application.id === this.activeApplicationId
      );
      if (remembered) {
        return {
          ok: true,
          application: remembered,
          context: this.ensure(remembered),
          message: `Using the most recently active ${remembered.displayName}.`,
        };
      }
    }
    return {
      ok: false,
      error: 'application_context_unknown',
      message: 'No active application context is available. Please name the application.',
    };
  }

  public snapshot(): ApplicationContextState[] {
    return [...this.contexts.values()];
  }
}

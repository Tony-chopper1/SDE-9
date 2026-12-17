import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { MenuItemConstructorOptions } from 'electron';

export interface DesktopStartupState {
  openAtLogin: boolean;
  supported: boolean;
}

export interface DesktopPreferences {
  launchOnStartup: boolean;
}

export interface LoginItemAdapter {
  getLoginItemSettings: () => { openAtLogin: boolean };
  setLoginItemSettings: (settings: { openAtLogin: boolean; path?: string; args?: string[] }) => void;
  execPath: string;
  isSmokeTest?: boolean;
  platform?: NodeJS.Platform;
  xdgConfigHome?: string;
}

const DEFAULT_PREFS: DesktopPreferences = {
  launchOnStartup: false,
};

export function resolveDesktopAssetPath(
  assetName: string,
  searchRoots: string[],
  existsSyncFn: (p: string) => boolean = fs.existsSync
): string | null {
  for (const root of searchRoots) {
    if (!root) continue;
    const candidate = path.join(root, assetName);
    if (existsSyncFn(candidate)) {
      return candidate;
    }
  }
  return null;
}

export class DesktopStartupManager {
  private readonly prefsFilePath: string;
  private cachedPrefs: DesktopPreferences;

  constructor(
    userDataPath: string,
    private readonly adapter: LoginItemAdapter
  ) {
    this.prefsFilePath = path.join(userDataPath, 'emerald-vortex-prefs.json');
    this.cachedPrefs = this.readPrefs();
  }

  private readPrefs(): DesktopPreferences {
    try {
      if (!fs.existsSync(this.prefsFilePath)) {
        return { ...DEFAULT_PREFS };
      }
      const raw = fs.readFileSync(this.prefsFilePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<DesktopPreferences>;
      return {
        launchOnStartup: parsed.launchOnStartup === true,
      };
    } catch {
      return { ...DEFAULT_PREFS };
    }
  }

  private writePrefs(next: DesktopPreferences): void {
    try {
      const dir = path.dirname(this.prefsFilePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(this.prefsFilePath, JSON.stringify(next, null, 2), 'utf8');
    } catch {
      // Ignore read-only disk errors gracefully
    }
  }

  private getLinuxAutostartFilePath(): string {
    const configHome = this.adapter.xdgConfigHome || process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
    return path.join(configHome, 'autostart', 'emerald-vortex.desktop');
  }

  private getPlatform(): NodeJS.Platform {
    return this.adapter.platform ?? process.platform;
  }

  public getStartupState(): DesktopStartupState {
    const platform = this.getPlatform();
    const supported = platform === 'win32' || platform === 'darwin' || platform === 'linux';
    if (!supported || this.adapter.isSmokeTest) {
      return { openAtLogin: this.cachedPrefs.launchOnStartup, supported };
    }
    if (platform === 'linux') {
      try {
        const desktopFile = this.getLinuxAutostartFilePath();
        if (fs.existsSync(desktopFile)) {
          return { openAtLogin: true, supported };
        }
      } catch {
        // Fallback to cached preference
      }
      return { openAtLogin: this.cachedPrefs.launchOnStartup, supported };
    }
    try {
      const osState = this.adapter.getLoginItemSettings();
      return {
        openAtLogin: Boolean(osState?.openAtLogin ?? this.cachedPrefs.launchOnStartup),
        supported,
      };
    } catch {
      return { openAtLogin: this.cachedPrefs.launchOnStartup, supported };
    }
  }

  public setStartupEnabled(enabled: boolean): DesktopStartupState {
    const nextEnabled = Boolean(enabled);
    this.cachedPrefs = { launchOnStartup: nextEnabled };
    this.writePrefs(this.cachedPrefs);

    const platform = this.getPlatform();
    const supported = platform === 'win32' || platform === 'darwin' || platform === 'linux';
    if (supported && !this.adapter.isSmokeTest) {
      if (platform === 'linux') {
        try {
          const desktopFile = this.getLinuxAutostartFilePath();
          if (nextEnabled) {
            fs.mkdirSync(path.dirname(desktopFile), { recursive: true });
            const safeExec = `"${this.adapter.execPath.replace(/"/g, '\\"')}"`;
            const entry = [
              '[Desktop Entry]',
              'Type=Application',
              'Version=1.0',
              'Name=Emerald Vortex',
              'Comment=AcademiaAI Emerald Vortex Desktop Assistant',
              `Exec=${safeExec}`,
              'Terminal=false',
              'Hidden=false',
              'X-GNOME-Autostart-enabled=true',
              '',
            ].join('\n');
            fs.writeFileSync(desktopFile, entry, 'utf8');
          } else if (fs.existsSync(desktopFile)) {
            fs.unlinkSync(desktopFile);
          }
        } catch {
          // Fallback cleanly if filesystem blocks autostart update
        }
      } else {
        try {
          this.adapter.setLoginItemSettings({
            openAtLogin: nextEnabled,
            path: this.adapter.execPath,
          });
        } catch {
          // Fallback cleanly if OS blocks login-item modification
        }
      }
    }

    return {
      openAtLogin: this.cachedPrefs.launchOnStartup,
      supported,
    };
  }
}

export interface TrayMenuHandlers {
  startupEnabled: boolean;
  startupLabel?: string;
  onShow: () => void;
  onHide: () => void;
  onExpandStudio: () => void;
  onReturnMiniHud: () => void;
  onResetDockPosition?: () => void;
  onToggleStartup: (enabled: boolean) => void;
  onExit: () => void;
}

export function buildTrayMenuTemplate(handlers: TrayMenuHandlers): MenuItemConstructorOptions[] {
  const items: MenuItemConstructorOptions[] = [
    {
      label: 'Show Emerald Vortex',
      click: () => handlers.onShow(),
    },
    {
      label: 'Hide Emerald Vortex',
      click: () => handlers.onHide(),
    },
    { type: 'separator' },
    {
      label: 'Expand Studio',
      click: () => handlers.onExpandStudio(),
    },
    {
      label: 'Return to Mini-HUD',
      click: () => handlers.onReturnMiniHud(),
    },
  ];

  if (handlers.onResetDockPosition) {
    items.push({
      label: 'Reset Dock Position',
      click: () => handlers.onResetDockPosition?.(),
    });
  }

  items.push(
    { type: 'separator' },
    {
      label: handlers.startupLabel || 'Launch at Windows Startup',
      type: 'checkbox',
      checked: handlers.startupEnabled,
      click: (menuItem) => handlers.onToggleStartup(Boolean(menuItem.checked)),
    },
    { type: 'separator' },
    {
      label: 'Exit Application',
      click: () => handlers.onExit(),
    }
  );

  return items;
}

export interface LifecycleWindowHandle {
  isDestroyed: () => boolean;
  isVisible: () => boolean;
  isMinimized: () => boolean;
  restore: () => void;
  show: () => void;
  hide: () => void;
  focus: () => void;
  close: () => void;
  setAlwaysOnTop: (flag: boolean, level?: 'normal' | 'floating') => void;
}

export class DesktopLifecycleController {
  private quitting = false;

  constructor(
    private readonly deps: {
      getWindow: () => LifecycleWindowHandle | null;
      onBeforeQuit?: () => void;
      destroyTray?: () => void;
      quitApp: () => void;
    }
  ) {}

  public isQuitting(): boolean {
    return this.quitting;
  }

  public markQuitting(): void {
    this.quitting = true;
  }

  public showWindow(): void {
    const win = this.deps.getWindow();
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) {
      win.restore();
    }
    win.show();
    win.setAlwaysOnTop(true, 'floating');
    win.focus();
  }

  public hideWindow(): void {
    const win = this.deps.getWindow();
    if (!win || win.isDestroyed()) return;
    win.hide();
  }

  public handleWindowCloseEvent(event: { preventDefault: () => void }): void {
    if (this.quitting) {
      return;
    }
    // Keep desktop assistant running in the Windows System Tray instead of terminating
    event.preventDefault();
    this.hideWindow();
  }

  public exitApplication(): void {
    this.quitting = true;
    try {
      this.deps.onBeforeQuit?.();
    } catch {
      // Continue shutdown cleanly
    }
    try {
      this.deps.destroyTray?.();
    } catch {
      // Ignore tray cleanup failure
    }
    const win = this.deps.getWindow();
    if (win && !win.isDestroyed()) {
      win.close();
    }
    this.deps.quitApp();
  }
}

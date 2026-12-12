import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildTrayMenuTemplate,
  DesktopLifecycleController,
  DesktopStartupManager,
  LifecycleWindowHandle,
  resolveDesktopAssetPath,
} from '../../desktop/appLifecycle';

describe('DesktopLifecycleController', () => {
  const createMockWindow = (): LifecycleWindowHandle => ({
    isDestroyed: vi.fn(() => false),
    isVisible: vi.fn(() => true),
    isMinimized: vi.fn(() => false),
    restore: vi.fn(),
    show: vi.fn(),
    hide: vi.fn(),
    focus: vi.fn(),
    close: vi.fn(),
    setAlwaysOnTop: vi.fn(),
  });

  it('hides Studio window to tray on Close without terminating the application', () => {
    const win = createMockWindow();
    const quitApp = vi.fn();
    const controller = new DesktopLifecycleController({
      getWindow: () => win,
      quitApp,
    });

    const event = { preventDefault: vi.fn() };
    controller.handleWindowCloseEvent(event);

    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(win.hide).toHaveBeenCalledTimes(1);
    expect(quitApp).not.toHaveBeenCalled();
    expect(controller.isQuitting()).toBe(false);
  });

  it('shows and restores always-on-top window when recalled from tray or shortcut', () => {
    const win = createMockWindow();
    (win.isMinimized as ReturnType<typeof vi.fn>).mockReturnValue(true);
    const controller = new DesktopLifecycleController({
      getWindow: () => win,
      quitApp: vi.fn(),
    });

    controller.showWindow();

    expect(win.restore).toHaveBeenCalledTimes(1);
    expect(win.show).toHaveBeenCalledTimes(1);
    expect(win.setAlwaysOnTop).toHaveBeenCalledWith(true, 'floating');
    expect(win.focus).toHaveBeenCalledTimes(1);
  });

  it('performs clean shutdown on explicit exit without leaving tray or processes behind', () => {
    const win = createMockWindow();
    const onBeforeQuit = vi.fn();
    const destroyTray = vi.fn();
    const quitApp = vi.fn();
    const controller = new DesktopLifecycleController({
      getWindow: () => win,
      onBeforeQuit,
      destroyTray,
      quitApp,
    });

    controller.exitApplication();

    expect(controller.isQuitting()).toBe(true);
    expect(onBeforeQuit).toHaveBeenCalledTimes(1);
    expect(destroyTray).toHaveBeenCalledTimes(1);
    expect(win.close).toHaveBeenCalledTimes(1);
    expect(quitApp).toHaveBeenCalledTimes(1);

    // Subsequent close event during quit must not preventDefault
    const event = { preventDefault: vi.fn() };
    controller.handleWindowCloseEvent(event);
    expect(event.preventDefault).not.toHaveBeenCalled();
  });
});

describe('DesktopStartupManager', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0, tempDirs.length)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('defaults Windows startup to disabled and never silently enables it', () => {
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ev-startup-default-'));
    tempDirs.push(userData);
    const setLoginItemSettings = vi.fn();
    const manager = new DesktopStartupManager(userData, {
      getLoginItemSettings: () => ({ openAtLogin: false }),
      setLoginItemSettings,
      execPath: 'C:\\Program Files\\Emerald Vortex\\Emerald Vortex.exe',
      isSmokeTest: false,
    });

    const state = manager.getStartupState();
    expect(state.openAtLogin).toBe(false);
    expect(setLoginItemSettings).not.toHaveBeenCalled();
  });

  it('persists explicit startup enable/disable choices cleanly', () => {
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ev-startup-persist-'));
    tempDirs.push(userData);
    let osOpenAtLogin = false;
    const setLoginItemSettings = vi.fn((settings: { openAtLogin: boolean }) => {
      osOpenAtLogin = settings.openAtLogin;
    });

    const manager = new DesktopStartupManager(userData, {
      getLoginItemSettings: () => ({ openAtLogin: osOpenAtLogin }),
      setLoginItemSettings,
      execPath: 'C:\\Program Files\\Emerald Vortex\\Emerald Vortex.exe',
      isSmokeTest: false,
    });

    const enabledState = manager.setStartupEnabled(true);
    expect(enabledState.openAtLogin).toBe(true);
    expect(setLoginItemSettings).toHaveBeenCalledWith({
      openAtLogin: true,
      path: 'C:\\Program Files\\Emerald Vortex\\Emerald Vortex.exe',
    });

    // Reloading from disk preserves persisted setting even when OS lookup falls back
    const reloaded = new DesktopStartupManager(userData, {
      getLoginItemSettings: () => {
        throw new Error('registry unavailable');
      },
      setLoginItemSettings,
      execPath: 'C:\\Program Files\\Emerald Vortex\\Emerald Vortex.exe',
      isSmokeTest: false,
    });
    expect(reloaded.getStartupState().openAtLogin).toBe(true);

    const disabledState = reloaded.setStartupEnabled(false);
    expect(disabledState.openAtLogin).toBe(false);
  });

  it('recovers safely to disabled when preference file is corrupt', () => {
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ev-startup-corrupt-'));
    tempDirs.push(userData);
    fs.writeFileSync(path.join(userData, 'emerald-vortex-prefs.json'), '{not-valid-json', 'utf8');

    const manager = new DesktopStartupManager(userData, {
      getLoginItemSettings: () => {
        throw new Error('no os login item');
      },
      setLoginItemSettings: vi.fn(),
      execPath: 'C:\\EmeraldVortex.exe',
      isSmokeTest: true,
    });

    expect(manager.getStartupState().openAtLogin).toBe(false);
  });
});

describe('buildTrayMenuTemplate & resolveDesktopAssetPath', () => {
  it('builds complete System Tray menu actions and forwards clicks', () => {
    const onShow = vi.fn();
    const onHide = vi.fn();
    const onExpandStudio = vi.fn();
    const onReturnMiniHud = vi.fn();
    const onToggleStartup = vi.fn();
    const onExit = vi.fn();

    const template = buildTrayMenuTemplate({
      startupEnabled: false,
      onShow,
      onHide,
      onExpandStudio,
      onReturnMiniHud,
      onToggleStartup,
      onExit,
    });

    const labels = template.filter((item) => item.label).map((item) => item.label);
    expect(labels).toEqual([
      'Show Emerald Vortex',
      'Hide Emerald Vortex',
      'Expand Studio',
      'Return to Mini-HUD',
      'Launch at Windows Startup',
      'Exit Application',
    ]);

    const findItem = (label: string) => template.find((item) => item.label === label)!;
    findItem('Show Emerald Vortex').click?.({} as never, undefined, {} as never);
    findItem('Hide Emerald Vortex').click?.({} as never, undefined, {} as never);
    findItem('Expand Studio').click?.({} as never, undefined, {} as never);
    findItem('Return to Mini-HUD').click?.({} as never, undefined, {} as never);
    findItem('Launch at Windows Startup').click?.({ checked: true } as never, undefined, {} as never);
    findItem('Exit Application').click?.({} as never, undefined, {} as never);

    expect(onShow).toHaveBeenCalledTimes(1);
    expect(onHide).toHaveBeenCalledTimes(1);
    expect(onExpandStudio).toHaveBeenCalledTimes(1);
    expect(onReturnMiniHud).toHaveBeenCalledTimes(1);
    expect(onToggleStartup).toHaveBeenCalledWith(true);
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it('resolves packaged icon asset from first available search root', () => {
    const resolved = resolveDesktopAssetPath(
      'tray-icon.png',
      ['C:\\missing\\build', 'C:\\resources\\build'],
      (candidate) => candidate.endsWith(path.join('resources', 'build', 'tray-icon.png'))
    );
    expect(resolved).toBe(path.join('C:\\resources\\build', 'tray-icon.png'));

    const missing = resolveDesktopAssetPath('missing.ico', ['C:\\a', 'C:\\b'], () => false);
    expect(missing).toBeNull();
  });
});

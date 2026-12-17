import { describe, expect, it, vi } from 'vitest';
import { UniversalDesktopControlEngine } from '../../desktop/applicationControl';
import type { ApplicationControlDriver } from '../../desktop/applicationControl';
import type { LinuxDesktopAppEntry } from '../../desktop/desktopLauncher';
import type { WaylandAtspiWindow } from '../../desktop/waylandDesktopAgent';

const installed: LinuxDesktopAppEntry[] = [{
  desktopId: 'org.example.Editor.desktop',
  name: 'Example Editor',
  execCommand: 'example-editor',
  execBinary: 'example-editor',
  execArgs: [],
}];

const makeWindow = (overrides: Partial<WaylandAtspiWindow> = {}): WaylandAtspiWindow => ({
  appName: 'Example Editor',
  processName: 'example-editor',
  windowTitle: 'project.py - Example Editor',
  pid: 123,
  isForeground: false,
  bounds: { x: 10, y: 20, width: 800, height: 600 },
  ...overrides,
});

function createDriver(overrides: Partial<ApplicationControlDriver> = {}) {
  let windows: WaylandAtspiWindow[] = [];
  const launch = vi.fn(async () => {
    windows = [makeWindow({ isForeground: true })];
    return { ok: true, message: 'Launch requested.' };
  });
  const click = vi.fn(async () => {
    windows = windows.map((window) => ({ ...window, isForeground: true }));
    return { ok: true };
  });
  const hotkey = vi.fn(async (_shortcut?: string) => {
    windows = [];
    return { ok: true };
  });
  const driver: ApplicationControlDriver = {
    getInstalledApps: () => installed,
    listWindows: vi.fn(async (query) => {
      if (!query) return windows;
      const normalizedQuery = query.toLowerCase();
      return windows.filter((window) =>
        `${window.appName} ${window.processName}`.toLowerCase().includes(normalizedQuery)
      );
    }),
    hasRemoteInput: () => true,
    launch,
    click,
    hotkey,
    delay: async () => {},
    ...overrides,
  };
  return {
    driver,
    launch,
    click,
    hotkey,
    setWindows: (value: WaylandAtspiWindow[]) => { windows = value; },
  };
}

describe('UniversalDesktopControlEngine', () => {
  it('reuses an already active application instead of launching a duplicate', async () => {
    const mock = createDriver();
    mock.setWindows([makeWindow({ isForeground: true })]);
    const control = new UniversalDesktopControlEngine(mock.driver);

    const result = await control.launchOrFocusApplication('Example Editor');

    expect(result.ok).toBe(true);
    expect(result.window?.isForeground).toBe(true);
    expect(mock.launch).not.toHaveBeenCalled();
  });

  it('focuses an existing window and verifies that it became active', async () => {
    const mock = createDriver();
    mock.setWindows([makeWindow()]);
    const control = new UniversalDesktopControlEngine(mock.driver);

    const result = await control.focusApplication('Example Editor');

    expect(result.ok).toBe(true);
    expect(result.window?.isForeground).toBe(true);
    expect(mock.click).toHaveBeenCalledOnce();
  });

  it('restores a minimized app through the window switcher without launching a duplicate', async () => {
    const mock = createDriver();
    const minimized = makeWindow({ isMinimized: true });
    const other = makeWindow({
      appName: 'Other App',
      processName: 'other-app',
      pid: 456,
      windowTitle: 'Other App',
      isForeground: true,
    });
    mock.setWindows([minimized, other]);
    mock.hotkey.mockImplementation(async (shortcut) => {
      if (shortcut === 'ALT+TAB') {
        mock.setWindows([
          { ...minimized, isMinimized: false, isForeground: true },
          { ...other, isForeground: false },
        ]);
      }
      return { ok: true };
    });
    const control = new UniversalDesktopControlEngine(mock.driver);

    const result = await control.launchOrFocusApplication('Example Editor');

    expect(result.ok).toBe(true);
    expect(result.window?.isForeground).toBe(true);
    expect(result.window?.isMinimized).toBe(false);
    expect(mock.launch).not.toHaveBeenCalled();
    expect(mock.hotkey).toHaveBeenCalledWith('ALT+TAB');
  });

  it('requires explicit Wayland input permission to focus a non-active window', async () => {
    const mock = createDriver({ hasRemoteInput: () => false });
    mock.setWindows([makeWindow()]);
    const control = new UniversalDesktopControlEngine(mock.driver);

    const result = await control.focusApplication('Example Editor');

    expect(result.ok).toBe(false);
    expect(result.error).toBe('input_permission_required');
    expect(mock.click).not.toHaveBeenCalled();
  });

  it('closes only after focusing the target and verifying its window disappears', async () => {
    const mock = createDriver();
    mock.setWindows([makeWindow({ isForeground: true })]);
    const control = new UniversalDesktopControlEngine(mock.driver);

    const result = await control.closeApplication('Example Editor');

    expect(result.ok).toBe(true);
    expect(mock.hotkey).toHaveBeenCalledWith('ALT+F4');
  });

  it('verifies a newly launched app exposes an accessible window', async () => {
    const mock = createDriver();
    const control = new UniversalDesktopControlEngine(mock.driver);

    await control.discover();
    const result = await control.launchOrFocusApplication('Example Editor');

    expect(result.ok).toBe(true);
    expect(result.window?.appName).toBe('Example Editor');
    expect(mock.launch).toHaveBeenCalledOnce();
    expect(control.getContextRegistry().list()[0].recentInteractions).toHaveLength(1);
  });
});

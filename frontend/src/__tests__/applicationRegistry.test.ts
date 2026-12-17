import { describe, expect, it } from 'vitest';
import {
  ApplicationAdapterRegistry,
  createCategoryAdapter,
  DesktopApplicationRegistry,
} from '../../desktop/applicationRegistry';
import type { LinuxDesktopAppEntry } from '../../desktop/desktopLauncher';
import type { WaylandAtspiWindow } from '../../desktop/waylandDesktopAgent';

const app: LinuxDesktopAppEntry = {
  desktopId: 'org.example.Editor.desktop',
  name: 'Example Editor',
  genericName: 'Code Editor',
  categories: ['Development', 'IDE'],
  execCommand: 'example-editor',
  execBinary: 'example-editor',
  execArgs: [],
};

const window: WaylandAtspiWindow = {
  appName: 'example-editor',
  processName: 'example-editor',
  windowTitle: 'project.py - Example Editor',
  pid: 123,
  isForeground: false,
  isMinimized: true,
  bounds: null,
};

describe('DesktopApplicationRegistry', () => {
  it('merges desktop metadata with AT-SPI windows and preserves per-app context', () => {
    const registry = new DesktopApplicationRegistry();
    const first = registry.update([app], [window])[0];

    expect(first.status).toBe('minimized');
    expect(first.windows).toEqual([window]);
    expect(first.capabilities).toContain('edit_documents');
    expect(first.capabilities).not.toContain('approved_ui_input');

    registry.setActiveTask(first.id, 'Editing the project');
    registry.recordInteraction(first.id, 'Opened project.py', 1000);
    const refreshed = registry.update([app], [window])[0];

    expect(refreshed.activeTask).toBe('Editing the project');
    expect(refreshed.recentInteractions).toEqual([
      { timestamp: 1000, summary: 'Opened project.py' },
    ]);
  });

  it('reports input capability only after RemoteDesktop permission is active', () => {
    const registry = new DesktopApplicationRegistry();

    const withoutPermission = registry.update([app], [window], false)[0];
    const withPermission = registry.update([app], [window], true)[0];

    expect(withoutPermission.capabilities).not.toContain('approved_ui_input');
    expect(withPermission.capabilities).toContain('approved_ui_input');
  });

  it('includes running applications that have no matching desktop entry', () => {
    const registry = new DesktopApplicationRegistry();
    const runningWindow: WaylandAtspiWindow = {
      ...window,
      appName: 'Portable App',
      processName: 'portable-app',
      isForeground: true,
    };

    const applications = registry.update([], [runningWindow]);

    expect(applications).toHaveLength(1);
    expect(applications[0]).toMatchObject({
      id: 'running:portableapp',
      displayName: 'Portable App',
      status: 'active',
    });
  });

  it('supports independently registered adapters and rejects duplicate IDs', () => {
    const adapters = new ApplicationAdapterRegistry();
    const adapter = createCategoryAdapter('custom-editor', 'Development', ['edit_documents']);
    adapters.register(adapter);

    const registry = new DesktopApplicationRegistry(adapters);
    const [application] = registry.update([app], []);

    expect(application.adapterId).toBe('custom-editor');
    expect(() => adapters.register(adapter)).toThrow(/already registered/);
  });
});

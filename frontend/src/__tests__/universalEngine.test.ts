import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it, vi } from 'vitest';

import {
  dedupeAtspiWindows,
  desktopEntryMatchesProcess,
  discoverRunningProcesses,
  normalizeIdentifier,
  windowIdentifier,
  type RunningProcessInfo,
} from '../../desktop/applicationDiscovery';
import { ApplicationContextManager } from '../../desktop/applicationContext';
import { PermissionManager } from '../../desktop/desktopPermissions';
import { UniversalFileSystemEngine } from '../../desktop/universalFileSystem';
import { VisualInteractionLayer } from '../../desktop/visualInteraction';
import type { DesktopApplication } from '../../desktop/applicationRegistry';
import type { LinuxDesktopAppEntry } from '../../desktop/desktopLauncher';
import type { WaylandAtspiWindow } from '../../desktop/waylandDesktopAgent';
import type { AdapterServices, AdapterState } from '../../desktop/adapters/types';
import { createBrowserAdapter } from '../../desktop/adapters/browser';
import { createIdeAdapter } from '../../desktop/adapters/ide';
import { createFileManagerAdapter } from '../../desktop/adapters/fileManager';
import { createOfficeAdapter } from '../../desktop/adapters/misc';
import { evaluateArithmetic } from '../../desktop/adapters/misc';
import { UniversalDesktopControlEngine } from '../../desktop/applicationControl';
import type { ApplicationControlDriver } from '../../desktop/applicationControl';
import {
  DesktopApplicationRegistry,
  type ApplicationAdapterRegistry,
} from '../../desktop/applicationRegistry';
import { createDefaultAdapterRegistry } from '../../desktop/adapters';

const entry = (overrides: Partial<LinuxDesktopAppEntry> = {}): LinuxDesktopAppEntry => ({
  desktopId: 'org.example.Editor.desktop',
  name: 'Example Editor',
  execCommand: 'example-editor',
  execBinary: 'example-editor',
  execArgs: [],
  categories: ['Development'],
  ...overrides,
});

const app = (overrides: Partial<DesktopApplication> = {}): DesktopApplication => ({
  id: 'org.example.Editor.desktop',
  displayName: 'Example Editor',
  desktopId: 'org.example.Editor.desktop',
  executable: 'example-editor',
  adapterId: 'ide',
  categories: ['Development'],
  status: 'running',
  windows: [],
  windowIds: [],
  processIds: [101],
  capabilities: ['focus', 'inspect', 'edit_documents', 'manage_files', 'terminal_interaction'],
  recentInteractions: [],
  lastSeenAt: Date.now(),
  ...overrides,
});

const win = (overrides: Partial<WaylandAtspiWindow> = {}): WaylandAtspiWindow => ({
  appName: 'Example Editor',
  processName: 'example-editor',
  windowTitle: 'project.py - Example Editor',
  pid: 101,
  isForeground: true,
  bounds: { x: 0, y: 0, width: 900, height: 700 },
  ...overrides,
});

const services = (files: Partial<UniversalFileSystemEngine> = {}): AdapterServices => ({
  files: {
    resolveExisting: () => null,
    resolveDestination: () => null,
    ...files,
  } as unknown as UniversalFileSystemEngine,
  runCommand: async () => ({ ok: true, stdout: '', stderr: '' }),
});

const adapterState = (overrides: Partial<AdapterState> = {}): AdapterState => ({
  application: app(),
  window: win(),
  context: {
    applicationId: 'org.example.Editor.desktop',
    displayName: 'Example Editor',
    updatedAt: Date.now(),
  },
  ...overrides,
});

describe('application discovery', () => {
  it('enumerates processes from procfs and reads desktop-file hints', () => {
    const procRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sde-proc-'));
    try {
      const pidDir = path.join(procRoot, '4242');
      fs.mkdirSync(pidDir, { recursive: true });
      fs.writeFileSync(path.join(pidDir, 'comm'), 'example-editor\n');
      fs.writeFileSync(
        path.join(pidDir, 'cmdline'),
        '/usr/bin/example-editor\0--new-window\0'
      );
      fs.writeFileSync(
        path.join(pidDir, 'environ'),
        'HOME=/home/test\0GIO_LAUNCHED_DESKTOP_FILE=/usr/share/applications/org.example.Editor.desktop\0'
      );

      const processes = discoverRunningProcesses({ procRoot });
      expect(processes).toHaveLength(1);
      expect(processes[0]).toMatchObject({
        pid: 4242,
        processName: 'example-editor',
        executable: 'example-editor',
        desktopId: 'org.example.Editor.desktop',
      });
      expect(processes[0].commandLine).toEqual(['/usr/bin/example-editor', '--new-window']);
    } finally {
      fs.rmSync(procRoot, { recursive: true, force: true });
    }
  });

  it('matches desktop entries to processes and tracks stable window identifiers', () => {
    const process: RunningProcessInfo = {
      pid: 4242,
      processName: 'example-editor',
      executable: 'example-editor',
      commandLine: ['/usr/bin/example-editor'],
    };
    expect(desktopEntryMatchesProcess(entry(), process)).toBe(true);
    expect(normalizeIdentifier('Example Editor!')).toBe('exampleeditor');
    expect(windowIdentifier(win())).toBe('101:projectpyexampleeditor');
  });

  it('collapses duplicate AT-SPI windows, preferring the actionable state', () => {
    const visible = win({ isForeground: false, isMinimized: false });
    const staleShadow = win({ isForeground: false, isMinimized: true });
    const foreground = win({ isForeground: true, isMinimized: false });
    expect(dedupeAtspiWindows([staleShadow, visible])).toEqual([visible]);
    expect(dedupeAtspiWindows([visible, foreground])).toEqual([foreground]);
    expect(dedupeAtspiWindows([staleShadow, foreground, visible])).toEqual([foreground]);
  });
});

describe('permission manager (Restriction / Safe / Turbo)', () => {
  it('gates consequential actions in Safe mode and records the audit trail', async () => {
    const confirm = vi.fn(async () => true);
    const manager = new PermissionManager({ mode: 'safe', confirm });

    const read = await manager.request({
      category: 'read',
      description: 'Read visible text',
    });
    expect(read.allowed).toBe(true);
    expect(read.requiresConfirmation).toBe(false);

    const write = await manager.request({
      category: 'write',
      description: 'Create a file',
      target: '/home/test/notes.txt',
    });
    expect(write.allowed).toBe(true);
    expect(write.requiresConfirmation).toBe(true);
    expect(confirm).toHaveBeenCalledOnce();

    const audit = manager.getAuditTrail();
    expect(audit.map((entry) => entry.category)).toEqual(['read', 'write']);
    expect(audit[1].decision).toBe('approved');
  });

  it('denies risky actions in Restriction mode and always confirms purchases', async () => {
    const restriction = new PermissionManager({ mode: 'restriction', confirm: async () => true });
    const denied = await restriction.request({ category: 'input', description: 'Click' });
    expect(denied.allowed).toBe(false);
    expect(denied.reason).toContain('Restriction');

    const turbo = new PermissionManager({ mode: 'turbo', confirm: async () => true });
    const write = await turbo.request({ category: 'write', description: 'Create a file' });
    expect(write.allowed).toBe(true);
    expect(write.requiresConfirmation).toBe(false);

    const purchase = await turbo.request({ category: 'purchase', description: 'Buy item' });
    expect(purchase.allowed).toBe(true);
    expect(purchase.requiresConfirmation).toBe(true);
  });
});

describe('application context isolation', () => {
  it('keeps separate per-application context and asks for clarification on ambiguity', () => {
    const manager = new ApplicationContextManager();
    const editorOne = app({ id: 'editor-one', displayName: 'Editor One' });
    const editorTwo = app({ id: 'editor-two', displayName: 'Editor Two' });
    const files = app({
      id: 'files',
      displayName: 'Files',
      desktopId: 'org.gnome.Nautilus.desktop',
      executable: 'nautilus',
      categories: ['FileManager'],
      adapterId: 'file-manager',
    });

    const ambiguous = manager.resolveTarget('editor', [editorOne, editorTwo, files]);
    expect(ambiguous.ok).toBe(false);
    expect(ambiguous.ambiguous).toHaveLength(2);

    const resolved = manager.resolveTarget('files', [editorOne, editorTwo, files]);
    expect(resolved.ok).toBe(true);
    expect(resolved.application?.id).toBe('files');

    manager.ensure(editorOne);
    manager.ensure(editorTwo);
    manager.setWorkspace('editor-one', '/home/test/project-a');
    manager.setTerminalCwd('editor-two', '/home/test/project-b');
    expect(manager.get('editor-one')?.workspacePath).toBe('/home/test/project-a');
    expect(manager.get('editor-two')?.terminalCwd).toBe('/home/test/project-b');
    expect(manager.get('editor-one')?.terminalCwd).toBeUndefined();
  });
});

describe('universal file system', () => {
  it('creates, reads, edits, renames, copies, moves, searches and deletes with verification', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sde-universal-files-'));
    try {
      const permissions = new PermissionManager({ mode: 'safe', confirm: async () => true });
      const engine = new UniversalFileSystemEngine(
        { homeDir: home, allowedRoots: [home] },
        permissions
      );

      const created = await engine.execute({
        type: 'create_file',
        pathQuery: 'notes.txt',
        content: 'hello\n',
      });
      expect(created.ok).toBe(true);
      expect(created.verified).toBe(true);

      const read = await engine.execute({ type: 'read_path', pathQuery: 'notes.txt' });
      expect(read.ok).toBe(true);
      expect(read.content).toBe('hello\n');

      const edited = await engine.execute({
        type: 'edit_file',
        pathQuery: 'notes.txt',
        content: 'world',
        append: true,
      });
      expect(edited.ok).toBe(true);
      expect(fs.readFileSync(path.join(home, 'notes.txt'), 'utf8')).toBe('hello\nworld');

      const renamed = await engine.execute({
        type: 'rename_path',
        pathQuery: 'notes.txt',
        newName: 'notes-renamed.txt',
      });
      expect(renamed.ok).toBe(true);
      expect(fs.existsSync(path.join(home, 'notes-renamed.txt'))).toBe(true);

      const folder = await engine.execute({ type: 'create_folder', pathQuery: 'archive' });
      expect(folder.ok).toBe(true);

      const copied = await engine.execute({
        type: 'copy_path',
        pathQuery: 'notes-renamed.txt',
        destination: path.join(home, 'archive'),
      });
      expect(copied.ok).toBe(true);
      expect(fs.existsSync(path.join(home, 'archive', 'notes-renamed.txt'))).toBe(true);

      const search = await engine.execute({
        type: 'search_files',
        pathQuery: home,
        query: 'notes',
      });
      expect(search.ok).toBe(true);
      expect(search.matches?.some((match) => match.name === 'notes-renamed.txt')).toBe(true);

      const stat = await engine.execute({ type: 'stat_path', pathQuery: 'notes-renamed.txt' });
      expect(stat.metadata?.kind).toBe('file');

      const deleted = await engine.execute({
        type: 'delete_path',
        pathQuery: 'notes-renamed.txt',
      });
      expect(deleted.ok).toBe(true);
      expect(fs.existsSync(path.join(home, 'notes-renamed.txt'))).toBe(false);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('rejects paths outside the sandbox and protected top-level deletes', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sde-universal-files-safe-'));
    try {
      const permissions = new PermissionManager({ mode: 'safe', confirm: async () => true });
      const engine = new UniversalFileSystemEngine(
        { homeDir: home, allowedRoots: [home] },
        permissions
      );

      const outside = await engine.execute({
        type: 'create_file',
        pathQuery: '/etc/sde-should-not-exist',
        content: 'x',
      });
      expect(outside.ok).toBe(false);
      expect(outside.error).toBe('restricted_path');

      fs.mkdirSync(path.join(home, 'Desktop'), { recursive: true });
      const protectedDelete = await engine.execute({
        type: 'delete_path',
        pathQuery: path.join(home, 'Desktop'),
      });
      expect(protectedDelete.ok).toBe(false);
      expect(protectedDelete.error).toBe('protected_path');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('modular adapters', () => {
  it('evaluates arithmetic safely', () => {
    expect(evaluateArithmetic('2 + 3 * (4 - 1) ^ 2')).toBe(29);
    expect(evaluateArithmetic('(10 / 4) + 7 % 4')).toBe(5.5);
    expect(() => evaluateArithmetic('1 / 0')).toThrow('Division by zero');
  });

  it('plans IDE project opening without hardcoding an application name', async () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'sde-project-'));
    try {
      const adapter = createIdeAdapter();
      expect(adapter.supports(app())).toBe(true);
      const plan = await adapter.planAction!(
        { action: 'open_project', params: { projectPath: project } },
        adapterState(),
        services({ resolveExisting: (query) => (query === project ? project : null) })
      );
      expect(plan.steps[0]).toMatchObject({ type: 'launch', filePath: project });
      expect(plan.steps.some((step) => step.type === 'set_context')).toBe(true);
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
    }
  });

  it('validates browser URLs and plans navigation through the accessibility/input layer', async () => {
    const adapter = createBrowserAdapter();
    const browserApp = app({ categories: ['WebBrowser'], adapterId: 'browser' });
    expect(adapter.supports(browserApp)).toBe(true);

    const plan = await adapter.planAction!(
      { action: 'open_url', params: { url: 'https://example.com' } },
      adapterState({ application: browserApp }),
      services()
    );
    expect(plan.steps[0]).toMatchObject({ type: 'open_url', url: 'https://example.com/' });

    expect(() =>
      adapter.planAction!(
        { action: 'open_url', params: { url: 'javascript:alert(1)' } },
        adapterState({ application: browserApp }),
        services()
      )
    ).toThrow('valid HTTP(S) URL');
  });

  it('plans file-manager navigation with a verification step', async () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'sde-files-nav-'));
    try {
      const adapter = createFileManagerAdapter();
      const filesApp = app({ categories: ['FileManager'], adapterId: 'file-manager' });
      expect(adapter.supports(filesApp)).toBe(true);
      const plan = await adapter.planAction!(
        { action: 'navigate', params: { path: folder } },
        adapterState({ application: filesApp }),
        services({ resolveExisting: (query) => (query === folder ? folder : null) })
      );
      expect(plan.steps.some((step) => step.type === 'verify_window_title')).toBe(true);
      expect(plan.steps.some((step) => step.type === 'set_context')).toBe(true);
    } finally {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });

  it('opens a PDF through a document-viewer adapter and plans verification', async () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'sde-pdf-'));
    try {
      const pdf = path.join(folder, 'report.pdf');
      fs.writeFileSync(pdf, '%PDF-1.4\n%%EOF\n');
      const viewer = app({
        id: 'org.gnome.Evince.desktop',
        displayName: 'Document Viewer',
        executable: 'evince',
        categories: ['GNOME', 'Office', 'Viewer'],
        adapterId: 'office',
      });
      const adapter = createOfficeAdapter();
      expect(adapter.supports(viewer)).toBe(true);
      const plan = await adapter.planAction!(
        { action: 'open_document', params: { path: pdf } },
        adapterState({
          application: viewer,
          window: win({ appName: 'Document Viewer', processName: 'evince', windowTitle: 'report.pdf' }),
        }),
        services({ resolveExisting: (query) => (query === pdf ? pdf : null) })
      );
      expect(plan.steps[0]).toMatchObject({ type: 'launch', filePath: pdf });
      expect(plan.steps.some((step) => step.type === 'verify_window_title')).toBe(true);
      expect(plan.expectedResult).toContain('report.pdf');
    } finally {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });
});

describe('visual layer graceful degradation', () => {
  it('reports capture and OCR limitations instead of pretending success', async () => {
    const noCapture = new VisualInteractionLayer({
      captureSupported: () => false,
      runCommand: async () => ({ ok: false, stdout: '', stderr: 'missing' }),
    });
    const captureRead = await noCapture.readScreenText();
    expect(captureRead.ok).toBe(false);
    expect(captureRead.error).toBe('capture_unavailable');
    expect(noCapture.getStatus().limitation).toContain('not supported');

    const noOcr = new VisualInteractionLayer({
      captureSupported: () => true,
      captureFrame: async () => ({
        imageBase64: Buffer.from('fake').toString('base64'),
        width: 100,
        height: 100,
        capturedAt: Date.now(),
      }),
      runCommand: async () => ({ ok: false, stdout: '', stderr: 'tesseract: not found' }),
    });
    const ocrRead = await noOcr.readScreenText();
    expect(ocrRead.ok).toBe(false);
    expect(ocrRead.error).toBe('ocr_unavailable');
    const find = await noOcr.findText('Save');
    expect(find.ok).toBe(false);
    expect(find.message).toContain('tesseract');
  });
});

describe('universal engine safety', () => {
  function createDriver(): { driver: ApplicationControlDriver } {
    return {
      driver: {
        getInstalledApps: () => [entry()],
        listWindows: vi.fn(async (query?: string) => {
          const windows = [win()];
          if (!query) return windows;
          const normalized = query.toLowerCase();
          return windows.filter((window) =>
            `${window.appName} ${window.processName}`.toLowerCase().includes(normalized)
          );
        }),
        hasRemoteInput: () => true,
        launch: vi.fn(async () => ({ ok: true, message: 'Launch requested.' })),
        click: vi.fn(async () => ({ ok: true })),
        hotkey: vi.fn(async () => ({ ok: true })),
        delay: async () => {},
      },
    };
  }

  it('refuses to automate authentication or security prompts', async () => {
    const { driver } = createDriver();
    driver.listWindows = vi.fn(async () => [win({ windowTitle: 'Sign in required' })]);
    const control = new UniversalDesktopControlEngine(driver);

    const result = await control.performAction('Example Editor', 'click_control', {
      label: 'Continue',
    });
    expect(result.ok).toBe(false);
    expect(result.error).toBe('security_prompt_detected');
    expect(result.steps).toHaveLength(0);
  });

  it('reports unsupported adapter actions without executing partial steps', async () => {
    const { driver } = createDriver();
    const control = new UniversalDesktopControlEngine(driver);
    const result = await control.performAction('Example Editor', 'teleport');
    expect(result.ok).toBe(false);
    expect(result.error).toBe('adapter_action_failed');
    expect(result.steps).toHaveLength(0);
  });

  it('reads the accessibility tree using the AT-SPI app name, not the desktop display name', async () => {
    const { driver } = createDriver();
    const readableWindow = win({
      appName: 'Example Browser',
      processName: 'example-browser',
      visibleText: 'Accessible page text',
      controls: [
        { role: 'link', label: 'Docs', x: 10, y: 10, width: 40, height: 20 },
      ],
    });
    driver.getInstalledApps = () => [
      entry({ name: 'Browser App', execBinary: 'example-browser' }),
    ];
    driver.listWindows = vi.fn(async (query?: string, includeTree?: boolean) => {
      const wantsTree =
        Boolean(includeTree) && (query || '').toLowerCase().includes('example browser');
      return [
        wantsTree
          ? readableWindow
          : { ...readableWindow, visibleText: undefined, controls: undefined },
      ];
    });

    const control = new UniversalDesktopControlEngine(driver);
    const inspection = await control.inspectApplicationState('Browser App');

    expect(inspection.ok).toBe(true);
    expect(inspection.inspection?.visibleText).toBe('Accessible page text');
    expect(inspection.inspection?.elements.map((element) => element.label)).toEqual(['Docs']);
  });

  it('requests RemoteDesktop permission on demand before focusing an existing window', async () => {
    const { driver } = createDriver();
    let inputEnabled = false;
    let windows = [win({ isForeground: false })];
    driver.hasRemoteInput = () => inputEnabled;
    driver.warmRemoteInput = vi.fn(async () => {
      inputEnabled = true;
      return { ok: true, remoteInputEnabled: true };
    });
    driver.listWindows = vi.fn(async () => windows);
    driver.click = vi.fn(async () => {
      windows = [win({ isForeground: true })];
      return { ok: true };
    });

    const control = new UniversalDesktopControlEngine(driver);
    const result = await control.focusApplication('Example Editor');

    expect(driver.warmRemoteInput).toHaveBeenCalledOnce();
    expect(result.ok).toBe(true);
    expect(result.window?.pid).toBe(101);
  });

  it('walks past the two most-recent windows with a held switcher cycle', async () => {
    const { driver } = createDriver();
    const target = win({
      pid: 101,
      isForeground: false,
      bounds: { x: 0, y: 0, width: 1920, height: 1048 },
    });
    const otherA = win({
      appName: 'Other A',
      processName: 'other-a',
      windowTitle: 'Other A',
      pid: 202,
      isForeground: true,
    });
    const otherB = win({
      appName: 'Other B',
      processName: 'other-b',
      windowTitle: 'Other B',
      pid: 303,
      isForeground: false,
    });
    let windows = [otherA, otherB, target];
    driver.listWindows = vi.fn(async (query?: string) => {
      if (!query) return windows;
      const normalized = query.toLowerCase();
      return windows.filter((window) =>
        `${window.appName} ${window.processName}`.toLowerCase().includes(normalized)
      );
    });
    const seenSteps: number[] = [];
    driver.cycleWindows = vi.fn(async (steps: number) => {
      seenSteps.push(steps);
      // Incrementing steps visits the next unseen window each time.
      const order = [otherA, otherB, target];
      const selected = order[steps % order.length];
      windows = windows.map((window) => ({
        ...window,
        isForeground: window.pid === selected.pid,
      }));
      return { ok: true };
    });
    driver.click = vi.fn(async () => ({ ok: true }));
    driver.hotkey = vi.fn(async () => ({ ok: true }));

    const control = new UniversalDesktopControlEngine(driver);
    const result = await control.focusApplication('Example Editor');

    expect(result.ok).toBe(true);
    expect(result.window?.pid).toBe(101);
    expect(seenSteps).toEqual([1, 2]);
    expect(driver.hotkey).not.toHaveBeenCalled();
  });

  it('falls back to the window switcher when a coordinate click cannot raise the target', async () => {
    const { driver } = createDriver();
    let windows = [win({ isForeground: false })];
    driver.hasRemoteInput = () => true;
    driver.listWindows = vi.fn(async () => windows);
    driver.click = vi.fn(async () => ({ ok: true }));
    driver.hotkey = vi.fn(async (shortcut?: string) => {
      if ((shortcut || '').toUpperCase() === 'ALT+TAB') {
        windows = [win({ isForeground: true })];
      }
      return { ok: true };
    });

    const control = new UniversalDesktopControlEngine(driver);
    const result = await control.focusApplication('Example Editor');

    expect(result.ok).toBe(true);
    expect(driver.click).toHaveBeenCalledOnce();
    expect(driver.hotkey).toHaveBeenCalledWith('ALT+TAB');
  });

  it('matches the switched window by pid even when its title changed', async () => {
    const { driver } = createDriver();
    let windows = [win({ isForeground: false, windowTitle: 'YouTube - Brave' })];
    driver.hasRemoteInput = () => true;
    driver.listWindows = vi.fn(async () => windows);
    driver.click = vi.fn(async () => ({ ok: true }));
    driver.hotkey = vi.fn(async (shortcut?: string) => {
      if ((shortcut || '').toUpperCase() === 'ALT+TAB') {
        // Browsers rewrite their window title as the active tab changes, so the
        // title seen after switching does not match the one we targeted.
        windows = [win({ isForeground: true, windowTitle: 'WhatsApp - Brave' })];
      }
      return { ok: true };
    });

    const control = new UniversalDesktopControlEngine(driver);
    const result = await control.focusApplication('Example Editor');

    expect(result.ok).toBe(true);
    expect(result.window?.isForeground).toBe(true);
    expect(driver.hotkey).toHaveBeenCalledWith('ALT+TAB');
  });

  it('explains how to grant input when no warm-up path exists', async () => {
    const { driver } = createDriver();
    driver.hasRemoteInput = () => false;
    driver.listWindows = vi.fn(async () => [win({ isForeground: false })]);

    const control = new UniversalDesktopControlEngine(driver);
    const result = await control.focusApplication('Example Editor');

    expect(result.ok).toBe(false);
    expect(result.error).toBe('input_permission_required');
    expect(result.message).toContain('RemoteDesktop');
  });

  it('denies dangerous commands under Restriction mode', async () => {
    const { driver } = createDriver();
    const runCommand = vi.fn(async () => ({ ok: true, stdout: 'ok', stderr: '' }));
    const control = new UniversalDesktopControlEngine(driver, undefined, {
      runCommand,
      permissions: new PermissionManager({ mode: 'restriction', confirm: async () => true }),
    });

    const result = await control.runCommandInContext('sudo rm -rf /tmp/example');
    expect(result.ok).toBe(false);
    expect(runCommand).not.toHaveBeenCalled();
  });

  it('opens a project end-to-end through the adapter, file engine and per-app context', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sde-engine-project-'));
    try {
      const project = path.join(home, 'my-project');
      fs.mkdirSync(project, { recursive: true });

      let windows: WaylandAtspiWindow[] = [];
      const launch = vi.fn(async () => {
        windows = [win({ windowTitle: 'my-project - Example Editor' })];
        return { ok: true, message: 'Launch requested.' };
      });
      const driver: ApplicationControlDriver = {
        getInstalledApps: () => [entry()],
        listWindows: vi.fn(async () => windows),
        hasRemoteInput: () => true,
        launch,
        click: vi.fn(async () => ({ ok: true })),
        hotkey: vi.fn(async () => ({ ok: true })),
        delay: async () => {},
        listProcesses: async () => [],
      };
      const adapters: ApplicationAdapterRegistry = createDefaultAdapterRegistry();
      const registry = new DesktopApplicationRegistry(adapters);
      const files = new UniversalFileSystemEngine(
        { homeDir: home, allowedRoots: [home] },
        new PermissionManager({ mode: 'turbo' })
      );
      const control = new UniversalDesktopControlEngine(driver, registry, {
        adapters,
        files,
        permissions: new PermissionManager({ mode: 'turbo' }),
        runCommand: async () => ({ ok: true, stdout: '', stderr: '' }),
      });

      const result = await control.performAction('Example Editor', 'open_project', {
        projectPath: project,
      });

      expect(result.ok).toBe(true);
      expect(launch).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'launch_app', app: 'Example Editor', filePath: project })
      );
      expect(control.getContextManager().get('org.example.Editor.desktop')?.workspacePath).toBe(
        project
      );
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

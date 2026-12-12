import * as fs from 'fs';
import * as path from 'path';
import {
  app,
  BrowserWindow,
  desktopCapturer,
  globalShortcut,
  ipcMain,
  IpcMainInvokeEvent,
  Menu,
  nativeImage,
  screen,
  session,
  systemPreferences,
  Tray,
} from 'electron';
import {
  detectActiveExternalWindow,
  findMatchingWindowsWithStatus,
  ScreenCaptureManager,
} from './desktopContext';
import {
  DesktopActionExecutor,
  DesktopActionSequence,
  DesktopApprovalProof,
} from './desktopActionExecutor';
import {
  buildTrayMenuTemplate,
  DesktopLifecycleController,
  DesktopStartupManager,
  resolveDesktopAssetPath,
} from './appLifecycle';

type DesktopWindowMode = 'mini' | 'studio';

interface DesktopWindowState {
  mode: DesktopWindowMode;
  alwaysOnTop: boolean;
  bounds: { x: number; y: number; width: number; height: number };
  scaleFactor: number;
}

const MINI_HUD_SIZE = { width: 510, height: 295 };
const STUDIO_SIZE = { width: 1180, height: 780 };
const MINI_MARGIN = 18;
const ALLOWED_DEV_ORIGINS = new Set(['http://127.0.0.1:5173', 'http://localhost:5173']);

let mainWindow: BrowserWindow | null = null;
let appTray: Tray | null = null;
let currentMode: DesktopWindowMode = 'mini';
let registeredShortcut: string | null = null;
let startupManager: DesktopStartupManager | null = null;

const isSmokeTest = process.argv.includes('--smoke-test');
if (process.platform === 'linux') {
  // Enable compositor alpha visuals on X11/Wayland without weakening Chromium sandbox
  app.commandLine.appendSwitch('enable-transparent-visuals');
}
const gotSingleInstanceLock = isSmokeTest ? true : app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
}

const captureManager = new ScreenCaptureManager({
  desktopCapturer,
  screen,
  getMainWindow: () => mainWindow,
  detectWindow: (excludePid) =>
    detectActiveExternalWindow({
      excludePid: excludePid ?? process.pid,
      systemPreferences,
    }),
  getScreenPermissionStatus: () => {
    if (process.platform !== 'darwin') return 'granted';
    try {
      return systemPreferences.getMediaAccessStatus('screen');
    } catch {
      return 'unknown';
    }
  },
  excludePid: process.pid,
});

const actionExecutor = new DesktopActionExecutor({
  excludePid: process.pid,
  systemPreferences,
});
let emergencyStopShortcut: string | null = null;

const lifecycle = new DesktopLifecycleController({
  getWindow: () => mainWindow,
  onBeforeQuit: () => {
    actionExecutor.emergencyStop();
  },
  destroyTray: () => {
    if (appTray && !appTray.isDestroyed()) {
      appTray.destroy();
    }
    appTray = null;
  },
  quitApp: () => {
    app.quit();
  },
});

function getAssetSearchRoots(): string[] {
  return [
    process.resourcesPath ? path.join(process.resourcesPath, 'build') : '',
    path.join(__dirname, '..', 'build'),
  ];
}

function getStartupManager(): DesktopStartupManager {
  if (!startupManager) {
    startupManager = new DesktopStartupManager(app.getPath('userData'), {
      getLoginItemSettings: () => app.getLoginItemSettings(),
      setLoginItemSettings: (settings) => app.setLoginItemSettings(settings),
      execPath: process.execPath,
      isSmokeTest,
    });
  }
  return startupManager;
}

export interface DesktopPermissionsStatus {
  platform: NodeJS.Platform;
  displayServer: 'win32' | 'darwin' | 'x11' | 'wayland' | 'unknown';
  microphone: 'granted' | 'denied' | 'not-determined' | 'restricted' | 'unknown';
  screen: 'granted' | 'denied' | 'not-determined' | 'restricted' | 'unknown';
  accessibility: 'granted' | 'denied' | 'unknown';
  automationSupported: boolean;
  notes?: string;
}

function detectDisplayServer(): DesktopPermissionsStatus['displayServer'] {
  if (process.platform === 'win32') return 'win32';
  if (process.platform === 'darwin') return 'darwin';
  const sessionType = (process.env.XDG_SESSION_TYPE || '').toLowerCase();
  if (sessionType === 'wayland' || process.env.WAYLAND_DISPLAY) return 'wayland';
  if (sessionType === 'x11' || process.env.DISPLAY) return 'x11';
  return 'unknown';
}

function mapMediaStatus(raw: string): DesktopPermissionsStatus['microphone'] {
  if (raw === 'granted' || raw === 'denied' || raw === 'not-determined' || raw === 'restricted') {
    return raw;
  }
  return 'unknown';
}

function getPlatformPermissionsStatus(): DesktopPermissionsStatus {
  const displayServer = detectDisplayServer();
  if (process.platform === 'darwin') {
    let mic: DesktopPermissionsStatus['microphone'] = 'unknown';
    let scr: DesktopPermissionsStatus['screen'] = 'unknown';
    let ax: DesktopPermissionsStatus['accessibility'] = 'unknown';
    try {
      mic = mapMediaStatus(systemPreferences.getMediaAccessStatus('microphone'));
      scr = mapMediaStatus(systemPreferences.getMediaAccessStatus('screen'));
      ax = systemPreferences.isTrustedAccessibilityClient(false) ? 'granted' : 'denied';
    } catch {
      // Non-macOS or unavailable systemPreferences API
    }
    return {
      platform: process.platform,
      displayServer,
      microphone: mic,
      screen: scr,
      accessibility: ax,
      automationSupported: ax === 'granted',
      notes: 'macOS desktop actions require Accessibility permission (Phase B/C).',
    };
  }

  if (process.platform === 'linux') {
    const isX11 = displayServer === 'x11';
    return {
      platform: process.platform,
      displayServer,
      microphone: 'unknown',
      screen: displayServer === 'wayland' ? 'not-determined' : 'unknown',
      accessibility: isX11 ? 'granted' : 'denied',
      automationSupported: isX11,
      notes:
        displayServer === 'wayland'
          ? 'Wayland session detected: cross-app window control & global hotkeys require X11 or portal support.'
          : undefined,
    };
  }

  return {
    platform: process.platform,
    displayServer,
    microphone: 'unknown',
    screen: 'unknown',
    accessibility: 'granted',
    automationSupported: true,
  };
}

function refreshTrayMenu(): void {
  if (!appTray || appTray.isDestroyed()) return;
  const startupState = getStartupManager().getStartupState();
  const template = buildTrayMenuTemplate({
    startupEnabled: startupState.openAtLogin,
    startupLabel: process.platform === 'win32' ? 'Launch at Windows Startup' : 'Launch at System Startup',
    onShow: () => lifecycle.showWindow(),
    onHide: () => lifecycle.hideWindow(),
    onExpandStudio: () => {
      lifecycle.showWindow();
      applyWindowMode('studio');
    },
    onReturnMiniHud: () => {
      lifecycle.showWindow();
      applyWindowMode('mini');
    },
    onToggleStartup: (enabled) => {
      const updated = getStartupManager().setStartupEnabled(enabled);
      refreshTrayMenu();
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('desktop:startup-changed', updated);
      }
    },
    onExit: () => lifecycle.exitApplication(),
  });
  appTray.setContextMenu(Menu.buildFromTemplate(template));
}

function createSystemTray(): void {
  if (appTray && !appTray.isDestroyed()) return;
  const darwinTemplatePath =
    process.platform === 'darwin'
      ? resolveDesktopAssetPath('trayTemplate.png', getAssetSearchRoots())
      : null;
  const trayIconPath =
    darwinTemplatePath ??
    resolveDesktopAssetPath('tray-icon.png', getAssetSearchRoots()) ??
    resolveDesktopAssetPath('icon.png', getAssetSearchRoots());
  const img = trayIconPath ? nativeImage.createFromPath(trayIconPath) : nativeImage.createEmpty();
  if (darwinTemplatePath && !img.isEmpty()) {
    img.setTemplateImage(true);
  }
  appTray = new Tray(img);
  appTray.setToolTip('Emerald Vortex — AI Desktop Co-Pilot');
  appTray.on('click', () => {
    if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) {
      lifecycle.hideWindow();
    } else {
      lifecycle.showWindow();
    }
  });
  refreshTrayMenu();
}

function isAllowedUrl(targetUrl: string): boolean {
  if (!targetUrl) return false;
  if (targetUrl.startsWith('file://')) return true;
  try {
    const parsed = new URL(targetUrl);
    return ALLOWED_DEV_ORIGINS.has(parsed.origin);
  } catch {
    return false;
  }
}

function validateSender(event: IpcMainInvokeEvent): void {
  const frameUrl = event.senderFrame?.url || '';
  if (!isAllowedUrl(frameUrl)) {
    throw new Error('Blocked IPC call from untrusted origin');
  }
}

function computeModeBounds(mode: DesktopWindowMode): {
  x: number;
  y: number;
  width: number;
  height: number;
} {
  const display = screen.getPrimaryDisplay();
  const { x: waX, y: waY, width: waW, height: waH } = display.workArea;

  if (mode === 'mini') {
    const width = Math.min(MINI_HUD_SIZE.width, waW - MINI_MARGIN * 2);
    const height = Math.min(MINI_HUD_SIZE.height, waH - MINI_MARGIN * 2);
    return {
      width,
      height,
      x: Math.round(waX + waW - width - MINI_MARGIN),
      y: Math.round(waY + waH - height - MINI_MARGIN),
    };
  }

  const width = Math.min(STUDIO_SIZE.width, Math.max(420, waW - 48));
  const height = Math.min(STUDIO_SIZE.height, Math.max(520, waH - 48));
  return {
    width,
    height,
    x: Math.round(waX + (waW - width) / 2),
    y: Math.round(waY + (waH - height) / 2),
  };
}

function clampBoundsToWorkArea(bounds: Electron.Rectangle): Electron.Rectangle {
  const display = screen.getDisplayMatching(bounds);
  const { x: waX, y: waY, width: waW, height: waH } = display.workArea;
  const maxX = waX + waW - bounds.width;
  const maxY = waY + waH - bounds.height;
  return {
    ...bounds,
    x: Math.max(waX, Math.min(maxX, bounds.x)),
    y: Math.max(waY, Math.min(maxY, bounds.y)),
  };
}

function getWindowState(): DesktopWindowState {
  const primary = screen.getPrimaryDisplay();
  if (!mainWindow || mainWindow.isDestroyed()) {
    return {
      mode: currentMode,
      alwaysOnTop: true,
      bounds: computeModeBounds(currentMode),
      scaleFactor: primary.scaleFactor,
    };
  }
  const bounds = mainWindow.getBounds();
  const matchedDisplay = screen.getDisplayMatching(bounds);
  return {
    mode: currentMode,
    alwaysOnTop: mainWindow.isAlwaysOnTop(),
    bounds,
    scaleFactor: matchedDisplay.scaleFactor,
  };
}

function applyWindowMode(mode: DesktopWindowMode): DesktopWindowState {
  currentMode = mode;
  if (!mainWindow || mainWindow.isDestroyed()) {
    return getWindowState();
  }

  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }

  const targetBounds = computeModeBounds(mode);
  if (mode === 'mini') {
    mainWindow.setResizable(false);
    mainWindow.setMinimumSize(180, 120);
    mainWindow.setHasShadow(false);
    mainWindow.setBounds(targetBounds, false);
    mainWindow.setAlwaysOnTop(true, 'floating');
  } else {
    mainWindow.setResizable(true);
    mainWindow.setMinimumSize(390, 620);
    mainWindow.setHasShadow(true);
    mainWindow.setBounds(targetBounds, false);
    mainWindow.setAlwaysOnTop(true, 'floating');
  }

  mainWindow.show();
  mainWindow.webContents.send('desktop:mode-changed', mode);
  return getWindowState();
}

function registerGlobalActivationShortcut(): void {
  const candidates = ['CommandOrControl+Shift+Space', 'Alt+Shift+A'];
  for (const accelerator of candidates) {
    const ok = globalShortcut.register(accelerator, () => {
      if (!mainWindow || mainWindow.isDestroyed()) {
        return;
      }
      if (mainWindow.isMinimized()) {
        mainWindow.restore();
      }
      if (!mainWindow.isVisible()) {
        mainWindow.show();
      }
      mainWindow.setAlwaysOnTop(true, 'floating');
      mainWindow.focus();
      mainWindow.webContents.send('desktop:shortcut-activate');
    });
    if (ok) {
      registeredShortcut = accelerator;
      break;
    }
  }

  const emergencyOk = globalShortcut.register('CommandOrControl+Shift+X', () => {
    const res = actionExecutor.emergencyStop();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('desktop:emergency-stop-triggered', res);
    }
  });
  if (emergencyOk) {
    emergencyStopShortcut = 'CommandOrControl+Shift+X';
  }
}

function createDesktopWindow(): BrowserWindow {
  const initialBounds = computeModeBounds('mini');
  const appIconPath = resolveDesktopAssetPath('icon.png', getAssetSearchRoots());
  const win = new BrowserWindow({
    ...initialBounds,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    alwaysOnTop: true,
    resizable: false,
    hasShadow: false,
    skipTaskbar: false,
    show: false,
    icon: appIconPath || undefined,
    title: 'Emerald Vortex — AI Desktop Co-Pilot',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });

  win.setAlwaysOnTop(true, 'floating');

  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, url) => {
    if (!isAllowedUrl(url)) {
      event.preventDefault();
    }
  });

  win.once('ready-to-show', () => {
    if (!isSmokeTest) {
      win.show();
    }
  });

  win.on('close', (event) => {
    lifecycle.handleWindowCloseEvent(event);
  });

  win.on('closed', () => {
    mainWindow = null;
  });

  const devUrl = process.env.ELECTRON_START_URL;
  const packagedIndexHtml = path.join(__dirname, '..', 'dist', 'index.html');
  if (devUrl && isAllowedUrl(devUrl)) {
    void win.loadURL(devUrl);
  } else {
    void win.loadFile(packagedIndexHtml);
  }

  return win;
}

function registerIpcHandlers(): void {
  ipcMain.handle('desktop:set-mode', (event, rawMode: unknown) => {
    validateSender(event);
    if (rawMode !== 'mini' && rawMode !== 'studio') {
      throw new Error('Invalid mode argument');
    }
    return applyWindowMode(rawMode);
  });

  ipcMain.handle('desktop:minimize', (event) => {
    validateSender(event);
    return applyWindowMode('mini');
  });

  ipcMain.handle('desktop:close', (event) => {
    validateSender(event);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.close();
    }
  });

  ipcMain.handle('desktop:hide', (event) => {
    validateSender(event);
    lifecycle.hideWindow();
  });

  ipcMain.handle('desktop:exit', (event) => {
    validateSender(event);
    lifecycle.exitApplication();
  });

  ipcMain.handle('desktop:get-startup-setting', (event) => {
    validateSender(event);
    return getStartupManager().getStartupState();
  });

  ipcMain.handle('desktop:get-permissions-status', (event) => {
    validateSender(event);
    return getPlatformPermissionsStatus();
  });

  ipcMain.handle('desktop:set-startup-setting', (event, rawEnabled: unknown) => {
    validateSender(event);
    if (typeof rawEnabled !== 'boolean') {
      throw new Error('Invalid startup preference argument');
    }
    const updated = getStartupManager().setStartupEnabled(rawEnabled);
    refreshTrayMenu();
    return updated;
  });

  ipcMain.handle('desktop:move-by', (event, rawDx: unknown, rawDy: unknown) => {
    validateSender(event);
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (typeof rawDx !== 'number' || typeof rawDy !== 'number') return;
    if (!Number.isFinite(rawDx) || !Number.isFinite(rawDy)) return;

    const current = mainWindow.getBounds();
    const clamped = clampBoundsToWorkArea({
      ...current,
      x: current.x + Math.round(rawDx),
      y: current.y + Math.round(rawDy),
    });
    mainWindow.setPosition(clamped.x, clamped.y, false);
  });

  ipcMain.handle('desktop:get-state', (event) => {
    validateSender(event);
    return getWindowState();
  });

  ipcMain.handle('desktop:set-screen-context-enabled', (event, rawEnabled: unknown) => {
    validateSender(event);
    if (typeof rawEnabled !== 'boolean') {
      throw new Error('Invalid screen context toggle argument');
    }
    return captureManager.setConsent(rawEnabled);
  });

  ipcMain.handle('desktop:get-active-window', async (event) => {
    validateSender(event);
    return captureManager.getActiveExternalWindow();
  });

  ipcMain.handle('desktop:find-target-windows', async (event, rawAppQuery: unknown) => {
    validateSender(event);
    if (typeof rawAppQuery !== 'string' || !rawAppQuery.trim() || rawAppQuery.length > 120) {
      throw new Error('Invalid target application query');
    }
    const result = await findMatchingWindowsWithStatus(rawAppQuery.trim(), {
      excludePid: process.pid,
      systemPreferences,
    });
    if (result.unavailableReason && result.windows.length === 0) {
      throw new Error(result.unavailableReason);
    }
    return result.windows;
  });

  ipcMain.handle('desktop:capture-context', async (event, rawOptions?: unknown) => {
    validateSender(event);
    const opts =
      rawOptions && typeof rawOptions === 'object'
        ? (rawOptions as { includeScreenshot?: unknown; maxWidth?: unknown; maxHeight?: unknown })
        : {};
    return captureManager.captureContext({
      includeScreenshot: typeof opts.includeScreenshot === 'boolean' ? opts.includeScreenshot : true,
      maxWidth: typeof opts.maxWidth === 'number' && Number.isFinite(opts.maxWidth) ? opts.maxWidth : undefined,
      maxHeight: typeof opts.maxHeight === 'number' && Number.isFinite(opts.maxHeight) ? opts.maxHeight : undefined,
    });
  });

  ipcMain.handle(
    'desktop:execute-action-sequence',
    async (event, rawSequence: unknown, rawApproval: unknown) => {
      validateSender(event);
      if (
        !rawSequence ||
        typeof rawSequence !== 'object' ||
        !rawApproval ||
        typeof rawApproval !== 'object'
      ) {
        throw new Error('Invalid desktop action sequence or approval payload');
      }
      const sequence = rawSequence as DesktopActionSequence;
      const approval = rawApproval as DesktopApprovalProof;
      return actionExecutor.executeSequence(sequence, approval, (progress) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('desktop:action-progress', progress);
        }
      });
    }
  );

  ipcMain.handle('desktop:cancel-action-sequence', (event, rawSequenceId?: unknown) => {
    validateSender(event);
    const seqId = typeof rawSequenceId === 'string' ? rawSequenceId : undefined;
    return actionExecutor.cancelActiveSequence(seqId);
  });

  ipcMain.handle('desktop:emergency-stop', (event) => {
    validateSender(event);
    return actionExecutor.emergencyStop();
  });
}

app.on('second-instance', () => {
  lifecycle.showWindow();
});

app.whenReady().then(() => {
  if (!gotSingleInstanceLock) {
    return;
  }

  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
    const allowedOrigin = isAllowedUrl(webContents.getURL());
    if (!allowedOrigin) {
      callback(false);
      return;
    }
    if (permission === 'media') {
      if (process.platform === 'darwin') {
        void systemPreferences
          .askForMediaAccess('microphone')
          .then((granted) => callback(granted))
          .catch(() => callback(false));
        return;
      }
      callback(true);
      return;
    }
    // Never grant implicit non-media Electron permissions without explicit flow
    callback(false);
  });

  registerIpcHandlers();
  mainWindow = createDesktopWindow();
  createSystemTray();
  registerGlobalActivationShortcut();

  screen.on('display-metrics-changed', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      const clamped = clampBoundsToWorkArea(mainWindow.getBounds());
      mainWindow.setBounds(clamped, false);
    }
  });

  if (isSmokeTest && mainWindow) {
    mainWindow.webContents.once('did-finish-load', async () => {
      try {
        const initial = getWindowState();
        const expanded = applyWindowMode('studio');
        const minimized = applyWindowMode('mini');
        const startup = getStartupManager().getStartupState();
        const packagedHtmlExists = fs.existsSync(path.join(__dirname, '..', 'dist', 'index.html'));
        const packagedPreloadExists = fs.existsSync(path.join(__dirname, 'preload.js'));
        const hasDesktopApi = await mainWindow?.webContents.executeJavaScript(
          'Boolean(window.desktopAPI && window.desktopAPI.isDesktop)'
        );
        console.log(
          JSON.stringify({
            smokeTest: 'passed',
            hasDesktopApi,
            singleInstanceLockAcquired: gotSingleInstanceLock,
            trayCreated: Boolean(appTray && !appTray.isDestroyed()),
            registeredShortcut,
            initialMode: initial.mode,
            initialAlwaysOnTop: initial.alwaysOnTop,
            expandedAlwaysOnTop: expanded.alwaysOnTop,
            minimizedAlwaysOnTop: minimized.alwaysOnTop,
            expandedBounds: expanded.bounds,
            minimizedBounds: minimized.bounds,
            scaleFactor: minimized.scaleFactor,
            screenContextDefaultEnabled: captureManager.isConsentGranted(),
            actionExecutorReady: !actionExecutor.isBusy(),
            emergencyStopShortcut,
            startupDefaultOpenAtLogin: startup.openAtLogin,
            packagedAssetsResolved: packagedHtmlExists && packagedPreloadExists,
            platform: process.platform,
            permissionsStatus: getPlatformPermissionsStatus(),
          })
        );
        lifecycle.exitApplication();
      } catch (err) {
        console.error('Smoke test failed:', err);
        app.exit(1);
      }
    });
  }

  app.on('activate', () => {
    if (lifecycle.isQuitting()) {
      return;
    }
    if (BrowserWindow.getAllWindows().length === 0) {
      mainWindow = createDesktopWindow();
    } else {
      lifecycle.showWindow();
    }
  });
});

app.on('before-quit', () => {
  lifecycle.markQuitting();
});

app.on('will-quit', () => {
  actionExecutor.emergencyStop();
  globalShortcut.unregisterAll();
  if (appTray && !appTray.isDestroyed()) {
    appTray.destroy();
  }
  appTray = null;
});

app.on('window-all-closed', () => {
  // Remain alive in System Tray unless explicit Exit or macOS Cmd+Q / Quit requested
  if (lifecycle.isQuitting()) {
    app.quit();
  }
});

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
import {
  clampBoundsToWorkArea,
  computeStudioBounds,
  computeTopCenterMiniBounds,
  MINI_DOCK_COLLAPSED_SIZE,
  MINI_DOCK_EXPANDED_SIZE,
  resolveBoundsOnDisplayChange,
  selectActiveDisplay,
} from './windowBounds';

type DesktopWindowMode = 'mini' | 'studio';

interface DesktopWindowState {
  mode: DesktopWindowMode;
  alwaysOnTop: boolean;
  bounds: { x: number; y: number; width: number; height: number };
  scaleFactor: number;
  miniExpanded: boolean;
  windowPositioningSupported: boolean;
}

const ALLOWED_DEV_ORIGINS = new Set(['http://127.0.0.1:5173', 'http://localhost:5173']);

let mainWindow: BrowserWindow | null = null;
let appTray: Tray | null = null;
let currentMode: DesktopWindowMode = 'mini';
let isMiniExpanded = true;
let hasUserDraggedDock = false;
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
  windowPositioningSupported: boolean;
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
      windowPositioningSupported: true,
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
      windowPositioningSupported: displayServer !== 'wayland',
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
    windowPositioningSupported: true,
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
    onResetDockPosition: () => {
      resetDockToActiveDisplay();
      lifecycle.showWindow();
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

function getActiveDisplay(): Electron.Display {
  const primary = screen.getPrimaryDisplay();
  const allDisplays = screen.getAllDisplays();
  let cursorPoint: { x: number; y: number } | null = null;
  try {
    cursorPoint = screen.getCursorScreenPoint();
  } catch {
    cursorPoint = null;
  }
  const matched = selectActiveDisplay(allDisplays, primary, cursorPoint);
  return allDisplays.find((d) => d.id === matched.id) ?? primary;
}

function getTargetDisplayForCurrentWindow(): Electron.Display {
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      return screen.getDisplayMatching(mainWindow.getBounds());
    } catch {
      // Fall back to active cursor display
    }
  }
  return getActiveDisplay();
}

function computeModeBounds(
  mode: DesktopWindowMode,
  display?: Electron.Display
): {
  x: number;
  y: number;
  width: number;
  height: number;
} {
  const targetDisplay = display ?? getTargetDisplayForCurrentWindow();
  if (mode === 'mini') {
    return computeTopCenterMiniBounds(targetDisplay, { expanded: isMiniExpanded });
  }
  return computeStudioBounds(targetDisplay);
}

function enforceFloatingAlwaysOnTop(win: BrowserWindow, mode: DesktopWindowMode): void {
  if (win.isDestroyed()) return;
  try {
    win.setAlwaysOnTop(true, 'floating');
  } catch {
    // Ignore unsupported platform z-order failures
  }
  if (process.platform === 'darwin') {
    try {
      win.setVisibleOnAllWorkspaces(mode === 'mini', { visibleOnFullScreen: true });
    } catch {
      // Ignore macOS workspace visibility errors
    }
  }
}

function getWindowState(): DesktopWindowState {
  const primary = screen.getPrimaryDisplay();
  const windowPositioningSupported = detectDisplayServer() !== 'wayland';
  if (!mainWindow || mainWindow.isDestroyed()) {
    return {
      mode: currentMode,
      alwaysOnTop: true,
      bounds: computeModeBounds(currentMode, getActiveDisplay()),
      scaleFactor: primary.scaleFactor,
      miniExpanded: isMiniExpanded,
      windowPositioningSupported,
    };
  }
  const bounds = mainWindow.getBounds();
  const matchedDisplay = screen.getDisplayMatching(bounds);
  return {
    mode: currentMode,
    alwaysOnTop: mainWindow.isAlwaysOnTop(),
    bounds,
    scaleFactor: matchedDisplay.scaleFactor,
    miniExpanded: isMiniExpanded,
    windowPositioningSupported,
  };
}

function applyWindowMode(mode: DesktopWindowMode): DesktopWindowState {
  currentMode = mode;
  if (mode === 'mini') {
    hasUserDraggedDock = false;
  }
  if (!mainWindow || mainWindow.isDestroyed()) {
    return getWindowState();
  }

  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }

  const display = mode === 'mini' ? getTargetDisplayForCurrentWindow() : getActiveDisplay();
  const targetBounds = computeModeBounds(mode, display);
  if (mode === 'mini') {
    mainWindow.setResizable(false);
    mainWindow.setMinimumSize(320, MINI_DOCK_COLLAPSED_SIZE.height);
    mainWindow.setHasShadow(false);
    mainWindow.setBounds(targetBounds, false);
  } else {
    mainWindow.setResizable(true);
    mainWindow.setMinimumSize(390, 620);
    mainWindow.setHasShadow(true);
    mainWindow.setBounds(targetBounds, false);
  }

  enforceFloatingAlwaysOnTop(mainWindow, mode);
  mainWindow.show();
  mainWindow.webContents.send('desktop:mode-changed', mode);
  return getWindowState();
}

function setMiniExpandedState(expanded: boolean): DesktopWindowState {
  isMiniExpanded = Boolean(expanded);
  if (!mainWindow || mainWindow.isDestroyed() || currentMode !== 'mini') {
    return getWindowState();
  }

  const display = getTargetDisplayForCurrentWindow();
  const current = mainWindow.getBounds();
  const targetSize = isMiniExpanded ? MINI_DOCK_EXPANDED_SIZE : MINI_DOCK_COLLAPSED_SIZE;

  const nextBounds = hasUserDraggedDock
    ? clampBoundsToWorkArea(
        {
          x: current.x,
          y: current.y,
          width: Math.min(targetSize.width, display.workArea.width - 24),
          height: Math.min(targetSize.height, display.workArea.height - 24),
        },
        display.workArea
      )
    : computeTopCenterMiniBounds(display, { expanded: isMiniExpanded });

  mainWindow.setBounds(nextBounds, false);
  enforceFloatingAlwaysOnTop(mainWindow, 'mini');
  return getWindowState();
}

function resetDockToActiveDisplay(): DesktopWindowState {
  hasUserDraggedDock = false;
  if (currentMode !== 'mini') {
    return applyWindowMode('mini');
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    const activeDisplay = getActiveDisplay();
    const targetBounds = computeTopCenterMiniBounds(activeDisplay, { expanded: isMiniExpanded });
    mainWindow.setBounds(targetBounds, false);
    enforceFloatingAlwaysOnTop(mainWindow, 'mini');
  }
  return getWindowState();
}

function syncBoundsOnDisplayChange(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const currentBounds = mainWindow.getBounds();
  const matchedDisplay = screen.getDisplayMatching(currentBounds);
  const { bounds: nextBounds, resetDraggedFlag } = resolveBoundsOnDisplayChange({
    mode: currentMode,
    currentBounds,
    matchedDisplay,
    displays: screen.getAllDisplays(),
    primaryDisplay: screen.getPrimaryDisplay(),
    hasUserDraggedDock,
    isMiniExpanded,
  });
  if (resetDraggedFlag) {
    hasUserDraggedDock = false;
  }
  mainWindow.setBounds(nextBounds, false);
  enforceFloatingAlwaysOnTop(mainWindow, currentMode);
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
  const startupDisplay = getActiveDisplay();
  const initialBounds = computeModeBounds('mini', startupDisplay);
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

  enforceFloatingAlwaysOnTop(win, 'mini');

  win.on('show', () => {
    enforceFloatingAlwaysOnTop(win, currentMode);
  });

  win.on('focus', () => {
    if (currentMode === 'mini') {
      enforceFloatingAlwaysOnTop(win, 'mini');
    }
  });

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

  ipcMain.handle('desktop:set-mini-expanded', (event, rawExpanded: unknown) => {
    validateSender(event);
    if (typeof rawExpanded !== 'boolean') {
      throw new Error('Invalid mini expanded argument');
    }
    return setMiniExpandedState(rawExpanded);
  });

  ipcMain.handle('desktop:reset-dock-position', (event) => {
    validateSender(event);
    return resetDockToActiveDisplay();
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
    if (detectDisplayServer() === 'wayland') return;
    if (typeof rawDx !== 'number' || typeof rawDy !== 'number') return;
    if (!Number.isFinite(rawDx) || !Number.isFinite(rawDy)) return;

    const current = mainWindow.getBounds();
    const targetDisplay = screen.getDisplayMatching(current);
    const clamped = clampBoundsToWorkArea(
      {
        ...current,
        x: current.x + Math.round(rawDx),
        y: current.y + Math.round(rawDy),
      },
      targetDisplay.workArea
    );
    hasUserDraggedDock = true;
    try {
      mainWindow.setPosition(clamped.x, clamped.y, false);
    } catch {
      // Ignore compositor positioning failures
    }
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
    syncBoundsOnDisplayChange();
  });
  screen.on('display-added', () => {
    syncBoundsOnDisplayChange();
  });
  screen.on('display-removed', () => {
    syncBoundsOnDisplayChange();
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

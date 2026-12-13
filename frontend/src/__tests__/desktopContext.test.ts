import { describe, it, expect, vi } from 'vitest';
import {
  classifyAppType,
  detectActiveExternalWindow,
  findMatchingWindowsWithStatus,
  matchWindowsByAppQuery,
  parseActiveWindowCandidates,
  parseWindowListCandidates,
  resolveFriendlyAppName,
  ScreenCaptureManager,
} from '../../desktop/desktopContext';
import {
  detectLinuxDisplayServer,
  detectWindowsLinux,
  detectWindowsMac,
  parseWmctrlWindowList,
  parseXpropActiveWindowId,
} from '../../desktop/platform/windowDetector';
import {
  computeCanonicalSequenceDigest,
  proposeActionSequenceFromUserCommand,
} from '../utils/actionProposal';
import { computeSequenceDigest, windowMatchesTarget } from '../../desktop/desktopActionExecutor';

describe('Desktop Context & ScreenCaptureManager (Stage 2)', () => {
  it('classifies common Windows applications into IDE, browser, terminal, document, and other', () => {
    expect(classifyAppType('Code', 'app.py - SDK-9 - Visual Studio Code')).toBe('ide');
    expect(classifyAppType('chrome', 'FastAPI Docs - Google Chrome')).toBe('browser');
    expect(classifyAppType('WindowsTerminal', 'PowerShell')).toBe('terminal');
    expect(classifyAppType('WINWORD', 'Project_Report.docx - Word')).toBe('document');
    expect(classifyAppType('explorer', 'Downloads')).toBe('other');

    expect(resolveFriendlyAppName('Code', 'main.py')).toBe('Visual Studio Code');
    expect(resolveFriendlyAppName('WINWORD', 'Doc1')).toBe('Microsoft Word');
    expect(resolveFriendlyAppName('', '')).toBe('Unknown Application');
  });

  it('excludes own Electron PID, assistant title, and OS shell frames during active window detection', () => {
    const raw = JSON.stringify([
      { pid: 9999, processName: 'electron', title: 'AcademiaAI // Emerald Vortex Co-Pilot', x: 1000, y: 500, width: 500, height: 270 },
      { pid: 101, processName: 'SearchHost', title: 'Search', x: 0, y: 0, width: 400, height: 400 },
      { pid: 4412, processName: 'Code', title: 'main.py - SDK-9-new - Visual Studio Code', x: 10, y: 10, width: 1200, height: 800 },
    ]);

    const detected = parseActiveWindowCandidates(raw, 9999);
    expect(detected.available).toBe(true);
    expect(detected.appName).toBe('Visual Studio Code');
    expect(detected.processName).toBe('Code');
    expect(detected.windowTitle).toBe('main.py - SDK-9-new - Visual Studio Code');
    expect(detected.appType).toBe('ide');
    expect(detected.pid).toBe(4412);
  });

  it('handles malformed or unavailable window metadata gracefully', () => {
    expect(parseActiveWindowCandidates('', 100).available).toBe(false);
    expect(parseActiveWindowCandidates('not-json', 100).available).toBe(false);
    expect(parseActiveWindowCandidates('[]', 100).available).toBe(false);
  });

  it('keeps Screen Context OFF by default, requires explicit opt-in, and clears on disable', async () => {
    const mockImage = {
      getSize: () => ({ width: 1280, height: 720 }),
      resize: () => mockImage,
      toJPEG: () => Buffer.from('fake-jpeg-bytes'),
    };
    const getSources = vi.fn().mockResolvedValue([
      {
        id: 'screen:1:0',
        display_id: '1',
        name: 'Entire Screen',
        thumbnail: mockImage,
      },
    ]);
    const setOpacity = vi.fn();
    const detectWindow = vi.fn().mockResolvedValue({
      available: true,
      appName: 'Visual Studio Code',
      processName: 'Code',
      windowTitle: 'app.py - VS Code',
      appType: 'ide',
      pid: 2222,
      bounds: { x: 0, y: 0, width: 1000, height: 800 },
    });

    const manager = new ScreenCaptureManager({
      desktopCapturer: { getSources: getSources as never },
      screen: {
        getPrimaryDisplay: () => ({ id: 1 } as never),
        getDisplayMatching: () => ({ id: 1 } as never),
        getAllDisplays: () => ([{ id: 1 }] as never),
      },
      getMainWindow: () => ({
        isDestroyed: () => false,
        isVisible: () => true,
        setOpacity,
        getBounds: () => ({ x: 800, y: 400, width: 500, height: 270 }),
      }),
      detectWindow,
      excludePid: 9999,
    });

    expect(manager.isConsentGranted()).toBe(false);
    const blockedWindow = await manager.getActiveExternalWindow();
    expect(blockedWindow.available).toBe(false);
    await expect(manager.captureContext()).rejects.toThrow(/explicit user opt-in/i);
    expect(getSources).not.toHaveBeenCalled();

    // Opt in -> captures screenshot cleanly & hides own window opacity briefly
    expect(manager.setConsent(true)).toEqual({ enabled: true });
    const snapshot = await manager.captureContext();
    expect(snapshot.permissionGranted).toBe(true);
    expect(snapshot.activeWindow.appName).toBe('Visual Studio Code');
    expect(snapshot.screenshot?.mimeType).toBe('image/jpeg');
    expect(snapshot.screenshot?.imageBase64).toBe(Buffer.from('fake-jpeg-bytes').toString('base64'));
    expect(setOpacity).toHaveBeenNthCalledWith(1, 0);
    expect(setOpacity).toHaveBeenNthCalledWith(2, 1);

    // Disable -> immediately blocks capture again
    expect(manager.setConsent(false)).toEqual({ enabled: false });
    await expect(manager.captureContext()).rejects.toThrow(/disabled/i);
  });

  it('enforces maximum screenshot byte limit cleanly', async () => {
    const oversizedBuf = Buffer.alloc(1500, 0xaa);
    const mockBigImage = {
      getSize: () => ({ width: 1280, height: 720 }),
      resize: () => mockBigImage,
      toJPEG: () => oversizedBuf,
    };

    const manager = new ScreenCaptureManager({
      desktopCapturer: {
        getSources: vi.fn().mockResolvedValue([
          { id: 'screen:1:0', display_id: '1', name: 'Screen 1', thumbnail: mockBigImage },
        ]) as never,
      },
      screen: {
        getPrimaryDisplay: () => ({ id: 1 } as never),
        getDisplayMatching: () => ({ id: 1 } as never),
        getAllDisplays: () => ([{ id: 1 }] as never),
      },
      getMainWindow: () => null,
      detectWindow: vi.fn().mockResolvedValue({
        available: true,
        appName: 'Google Chrome',
        processName: 'chrome',
        windowTitle: 'Stack Overflow',
        appType: 'browser',
      }),
      maxBytes: 1000,
    });

    manager.setConsent(true);
    await expect(manager.captureContext()).rejects.toThrow(/exceeds maximum allowed limit/i);
  });

  it('resolves explicit app queries like Notepad with HWND + PID and lists multiple windows cleanly', () => {
    const raw = JSON.stringify([
      { pid: 100, hwnd: '900', processName: 'msedge', title: 'Microsoft Edge', x: 0, y: 0, width: 1200, height: 800 },
      { pid: 201, hwnd: '1001', processName: 'notepad', title: 'Untitled - Notepad', x: 20, y: 20, width: 600, height: 500 },
      { pid: 202, hwnd: '1002', processName: 'notepad', title: 'notes.txt - Notepad', x: 40, y: 40, width: 600, height: 500 },
    ]);

    const all = parseWindowListCandidates(raw, 9999, { includeMinimized: true });
    const notepadMatches = matchWindowsByAppQuery(all, 'Notepad');
    expect(notepadMatches).toHaveLength(2);
    expect(notepadMatches[0].hwnd).toBe('1001');
    expect(notepadMatches[1].hwnd).toBe('1002');
    expect(notepadMatches[0].windowTitle).toBe('Untitled - Notepad');
    expect(notepadMatches[1].windowTitle).toBe('notes.txt - Notepad');
    expect(matchWindowsByAppQuery(all, 'Calculator')).toHaveLength(0);
  });

  it('[Simulated] supports macOS & Linux app classification and .app query stripping cleanly', () => {
    expect(classifyAppType('TextEdit', 'notes.txt')).toBe('document');
    expect(classifyAppType('iTerm2', 'zsh')).toBe('terminal');
    expect(classifyAppType('gedit', 'draft.md')).toBe('document');
    expect(classifyAppType('Konsole', 'bash')).toBe('terminal');
    expect(resolveFriendlyAppName('TextEdit', 'Untitled')).toBe('TextEdit');
    expect(resolveFriendlyAppName('gnome-text-editor', 'main.py')).toBe('Text Editor');

    const macCandidates = parseWindowListCandidates(
      JSON.stringify([
        { pid: 310, windowId: '801', processName: 'TextEdit', title: 'Draft.rtf', bundleId: 'com.apple.TextEdit' },
        { pid: 311, windowId: '802', processName: 'Safari', title: 'Docs', bundleId: 'com.apple.Safari' },
      ]),
      9999,
      { includeMinimized: true }
    );
    const matched = matchWindowsByAppQuery(macCandidates, 'TextEdit.app');
    expect(matched).toHaveLength(1);
    expect(matched[0].windowId).toBe('801');
    expect(matched[0].bundleId).toBe('com.apple.TextEdit');
  });

  it('[Simulated macOS] handles missing Accessibility, AppleEvents error, partial metadata, and strips unstable pid:index IDs', async () => {
    const execFileFn = vi.fn();

    // Missing Accessibility -> never executes osascript or guesses target
    const deniedAx = await detectWindowsMac(true, {
      systemPreferences: {
        isTrustedAccessibilityClient: () => false,
        getMediaAccessStatus: () => 'denied',
      },
      execFileFn,
    });
    expect(deniedAx.candidates).toEqual([]);
    expect(deniedAx.unavailableReason).toMatch(/Accessibility permission is required/i);
    expect(execFileFn).not.toHaveBeenCalled();

    // Accessibility granted, but AppleEvents -1743 rejected
    execFileFn.mockRejectedValueOnce(
      Object.assign(new Error('Command failed'), {
        stderr: 'execution error: Not authorized to send Apple events to System Events. (-1743)',
      })
    );
    const deniedAe = await findMatchingWindowsWithStatus('TextEdit', {
      platform: 'darwin',
      systemPreferences: {
        isTrustedAccessibilityClient: () => true,
        getMediaAccessStatus: () => 'granted',
      },
      execFileFn,
    });
    expect(deniedAe.windows).toEqual([]);
    expect(deniedAe.unavailableReason).toMatch(/Automation permission.*-1743|Apple Events/i);

    // Accessibility granted, but Screen Recording denied and window titles stripped -> does not pretend metadata is complete
    execFileFn.mockResolvedValueOnce({
      stdout: JSON.stringify([
        { pid: 400, processName: 'TextEdit', title: '', isForeground: true, x: 0, y: 0, width: 600, height: 400 },
      ]),
      stderr: '',
    });
    const partialMeta = await detectWindowsMac(true, {
      systemPreferences: {
        isTrustedAccessibilityClient: () => true,
        getMediaAccessStatus: () => 'denied',
      },
      execFileFn,
    });
    expect(partialMeta.candidates).toEqual([]);
    expect(partialMeta.unavailableReason).toMatch(/Screen Recording permission/i);

    // Synthetic index-based windowId ("pid:idx") must never be treated as a stable ID
    execFileFn.mockResolvedValueOnce({
      stdout: JSON.stringify([
        { pid: 501, windowId: '501:0', bundleId: 'com.apple.TextEdit', processName: 'TextEdit', title: 'Notes.txt', isForeground: true, isMinimized: false, x: 50, y: 50, width: 700, height: 500 },
      ]),
      stderr: '',
    });
    const activeWithoutStableId = await detectActiveExternalWindow({
      platform: 'darwin',
      excludePid: 9999,
      systemPreferences: {
        isTrustedAccessibilityClient: () => true,
        getMediaAccessStatus: () => 'granted',
      },
      execFileFn,
    });
    expect(activeWithoutStableId.available).toBe(true);
    expect(activeWithoutStableId.windowId).toBeUndefined();
    expect(activeWithoutStableId.windowTitle).toBe('Notes.txt');

    // Genuine AXWindowNumber preserves stable windowId
    execFileFn.mockResolvedValueOnce({
      stdout: JSON.stringify([
        { pid: 501, windowId: '98241', bundleId: 'com.apple.TextEdit', processName: 'TextEdit', title: 'Notes.txt', isForeground: true, isMinimized: false, x: 50, y: 50, width: 700, height: 500 },
      ]),
      stderr: '',
    });
    const activeMac = await detectActiveExternalWindow({
      platform: 'darwin',
      excludePid: 9999,
      systemPreferences: {
        isTrustedAccessibilityClient: () => true,
        getMediaAccessStatus: () => 'granted',
      },
      execFileFn,
    });
    expect(activeMac.available).toBe(true);
    expect(activeMac.windowId).toBe('98241');
    expect(activeMac.windowTitle).toBe('Notes.txt');
  });

  it('[Simulated Linux] detects Wayland vs X11, parses wmctrl/xprop safely, and refuses target inference when unavailable', async () => {
    expect(detectLinuxDisplayServer({ XDG_SESSION_TYPE: 'wayland', WAYLAND_DISPLAY: 'wayland-0' })).toBe('wayland');
    expect(detectLinuxDisplayServer({ XDG_SESSION_TYPE: 'x11', DISPLAY: ':0' })).toBe('x11');

    const execFileFn = vi.fn();

    // Wayland explicitly refuses window detection without spawning X11 binaries
    const waylandRes = await findMatchingWindowsWithStatus('gedit', {
      platform: 'linux',
      env: { XDG_SESSION_TYPE: 'wayland', WAYLAND_DISPLAY: 'wayland-0' },
      execFileFn,
    });
    expect(waylandRes.windows).toEqual([]);
    expect(waylandRes.unavailableReason).toMatch(/Wayland session detected/i);
    expect(execFileFn).not.toHaveBeenCalled();

    // X11 wmctrl + xprop + ps parsing
    expect(parseXpropActiveWindowId('_NET_ACTIVE_WINDOW(WINDOW): window id # 0x04a00003\n')).toBe('0x4a00003');
    const parsedLines = parseWmctrlWindowList(
      '0x04a00003  0 2310   100  120  900  700 host *notes.md - Text Editor\n0x05000007  0 2455   0    0    1280 800 host Mozilla Firefox\n',
      '0x4a00003',
      { 2310: 'gedit', 2455: 'firefox' }
    );
    expect(parsedLines).toHaveLength(2);
    expect(parsedLines[0].windowId).toBe('0x4a00003');
    expect(parsedLines[0].isForeground).toBe(true);
    expect(parsedLines[0].processName).toBe('gedit');

    // Missing wmctrl and xdotool (ENOENT) fails cleanly with actionable message
    execFileFn
      .mockResolvedValueOnce({ stdout: '', stderr: '' }) // xprop
      .mockRejectedValueOnce(Object.assign(new Error('not found'), { code: 'ENOENT' })) // wmctrl
      .mockRejectedValueOnce(Object.assign(new Error('not found'), { code: 'ENOENT' })); // xdotool
    const missingTools = await detectWindowsLinux(true, {
      env: { XDG_SESSION_TYPE: 'x11', DISPLAY: ':0' },
      execFileFn,
    });
    expect(missingTools.candidates).toEqual([]);
    expect(missingTools.unavailableReason).toMatch(/wmctrl or xdotool/i);
  });

  it('[Simulated] enforces macOS Screen Recording permission denial in ScreenCaptureManager & strict windowId digest invalidation', async () => {
    const getSources = vi.fn();
    const manager = new ScreenCaptureManager({
      desktopCapturer: { getSources } as never,
      screen: {
        getPrimaryDisplay: () => ({ id: 1 } as never),
        getDisplayMatching: () => ({ id: 1 } as never),
        getAllDisplays: () => ([{ id: 1 }] as never),
      },
      getMainWindow: () => null,
      detectWindow: vi.fn().mockResolvedValue({
        available: true,
        appName: 'TextEdit',
        processName: 'TextEdit',
        windowTitle: 'Untitled',
        appType: 'document',
        pid: 501,
        windowId: '98241',
      }),
      getScreenPermissionStatus: () => 'denied',
    });

    manager.setConsent(true);
    const snapshot = await manager.captureContext({ includeScreenshot: true });
    expect(snapshot.permissionGranted).toBe(true);
    expect(snapshot.screenshot).toBeUndefined();
    expect(snapshot.captureError).toMatch(/Screen Recording permission is denied/i);
    expect(getSources).not.toHaveBeenCalled();

    // Strict windowId digest & target-window verification
    const winA = {
      available: true,
      appName: 'TextEdit',
      processName: 'TextEdit',
      windowTitle: 'Notes.txt',
      appType: 'document' as const,
      pid: 501,
      windowId: '98241',
    };
    const seq = proposeActionSequenceFromUserCommand('Type Hello in TextEdit', winA)!;
    expect(seq.sequenceDigest).toBe(computeCanonicalSequenceDigest(seq));
    expect(seq.sequenceDigest).toBe(computeSequenceDigest(seq));
    expect(windowMatchesTarget(winA, seq.targetWindow)).toBe(true);

    // Changing windowId invalidates target match and alters digest
    const winB = { ...winA, windowId: '98242' };
    expect(windowMatchesTarget(winB, seq.targetWindow)).toBe(false);
    const tampered = { ...seq, targetWindow: { ...seq.targetWindow, windowId: '98242' } };
    expect(computeSequenceDigest(tampered)).not.toBe(seq.sequenceDigest);
  });
});

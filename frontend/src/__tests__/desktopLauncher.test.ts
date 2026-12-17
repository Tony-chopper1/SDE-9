import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it, expect, vi } from 'vitest';
import {
  DesktopAssistantLauncher,
  discoverLinuxDesktopApps,
  resolveDesktopAppEntry,
  tokenizeDesktopExec,
  validateSafeWebUrl,
} from '../../desktop/desktopLauncher';
import { computeFrameDiffRatio } from '../utils/screenShareDiff';

describe('DesktopAssistantLauncher', () => {
  it('validates only http and https URLs safely', () => {
    expect(validateSafeWebUrl('https://www.youtube.com')).toBe('https://www.youtube.com/');
    expect(validateSafeWebUrl('http://localhost:8000')).toBe('http://localhost:8000/');
    expect(validateSafeWebUrl('file:///etc/passwd')).toBeNull();
    expect(validateSafeWebUrl('javascript:alert(1)')).toBeNull();
    expect(validateSafeWebUrl('https://youtube.com\nrm -rf /')).toBeNull();
  });

  it('launches YouTube in Brave on Linux Wayland via detached spawn without shell', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sde-pavan-browser-'));
    try {
      fs.writeFileSync(
        path.join(tmpDir, 'org.example.Browser.desktop'),
        [
          '[Desktop Entry]',
          'Type=Application',
          'Name=Brave Browser',
          'Exec=/usr/bin/brave-browser %U',
        ].join('\n'),
        'utf8'
      );
      const spawnFn = vi.fn().mockReturnValue(null);
      const launcher = new DesktopAssistantLauncher({
        platform: 'linux',
        spawnFn,
        desktopDirs: [tmpDir],
      });

      const res = await launcher.launch({
        type: 'open_url',
        app: 'brave',
        url: 'https://www.youtube.com',
        targetLabel: 'YouTube in Brave',
      });

      expect(res.ok).toBe(true);
      expect(spawnFn).toHaveBeenCalledWith(
        '/usr/bin/brave-browser',
        ['https://www.youtube.com/'],
        { detached: true, stdio: 'ignore' }
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('opens a URL with the requested installed Windows browser without invoking a shell', async () => {
    const spawnFn = vi.fn().mockReturnValue(null);
    const openExternalFn = vi.fn().mockResolvedValue(undefined);
    const chromePath = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
    const launcher = new DesktopAssistantLauncher({
      platform: 'win32',
      spawnFn,
      existsFn: (candidate) => candidate === chromePath,
      openExternalFn,
      env: { ProgramFiles: 'C:\\Program Files' },
    });

    const res = await launcher.launch({
      type: 'open_url',
      app: 'Google Chrome',
      url: 'https://www.youtube.com',
    });

    expect(res.ok).toBe(true);
    expect(spawnFn).toHaveBeenCalledWith(
      chromePath,
      ['https://www.youtube.com/'],
      { detached: true, stdio: 'ignore' }
    );
    expect(openExternalFn).not.toHaveBeenCalled();
  });

  it('opens uninstalled Windows browsers in the default browser and rejects arbitrary app commands', async () => {
    const spawnFn = vi.fn().mockReturnValue(null);
    const openExternalFn = vi.fn().mockResolvedValue(undefined);
    const launcher = new DesktopAssistantLauncher({
      platform: 'win32',
      spawnFn,
      existsFn: () => false,
      openExternalFn,
      env: { ProgramFiles: 'C:\\Program Files' },
    });

    const urlResult = await launcher.launch({
      type: 'open_url',
      app: 'brave',
      url: 'https://www.youtube.com',
    });
    expect(urlResult.ok).toBe(true);
    expect(openExternalFn).toHaveBeenCalledWith('https://www.youtube.com/');

    const appResult = await launcher.launch({ type: 'launch_app', app: 'powershell.exe' });
    expect(appResult.ok).toBe(false);
    expect(appResult.error).toBe('unsupported_app');

    const filesResult = await launcher.launch({ type: 'launch_app', app: 'File Explorer' });
    expect(filesResult.ok).toBe(true);
    expect(spawnFn).toHaveBeenCalledWith(
      'explorer.exe',
      [],
      { detached: true, stdio: 'ignore' }
    );
  });

  it('blocks dangerous URL schemes cleanly', async () => {
    const spawnFn = vi.fn();
    const launcher = new DesktopAssistantLauncher({
      platform: 'linux',
      spawnFn,
    });

    const res = await launcher.launch({
      type: 'open_url',
      app: 'brave',
      url: 'file:///etc/shadow',
    });

    expect(res.ok).toBe(false);
    expect(res.error).toBe('invalid_url');
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it('resolves Linux text editor aliases cleanly', () => {
    const entry = resolveDesktopAppEntry('texteditor', [
      {
        desktopId: 'org.gnome.TextEditor.desktop',
        name: 'Text Editor',
        genericName: 'Text Editor',
        keywords: 'write;notepad;',
        categories: ['Utility'],
        execCommand: 'gnome-text-editor',
        execBinary: 'gnome-text-editor',
        execArgs: [],
      },
    ]);
    expect(entry?.execBinary).toBe('gnome-text-editor');
  });

  it('triggers Linux volume control and detects screen frame changes', async () => {
    const spawnFn = vi.fn().mockReturnValue(null);
    const launcher = new DesktopAssistantLauncher({
      platform: 'linux',
      spawnFn,
    });
    const volRes = await launcher.launch({
      type: 'volume_control',
      app: 'up',
      targetLabel: 'Volume Up',
    });
    expect(volRes.ok).toBe(true);
    expect(spawnFn).toHaveBeenCalledWith(
      'pactl',
      ['set-sink-volume', '@DEFAULT_SINK@', '+10%'],
      { detached: true, stdio: 'ignore' }
    );

    const frameA = new Uint8ClampedArray([10, 10, 10, 255, 10, 10, 10, 255]);
    const frameSame = new Uint8ClampedArray([12, 10, 11, 255, 10, 10, 10, 255]);
    const frameChanged = new Uint8ClampedArray([220, 220, 220, 255, 10, 10, 10, 255]);
    expect(computeFrameDiffRatio(frameA, frameSame)).toBe(0);
    expect(computeFrameDiffRatio(frameA, frameChanged)).toBe(0.5);
  });

  it('discovers installed .desktop apps, strips field codes, and launches third-party apps without shell', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sde-pavan-desktop-'));
    try {
      fs.writeFileSync(
        path.join(tmpDir, 'com.obsproject.Studio.desktop'),
        [
          '[Desktop Entry]',
          'Type=Application',
          'Name=OBS Studio',
          'GenericName=Screen Recorder',
          'Exec=env QT_QPA_PLATFORM=wayland "/usr/bin/obs" --startrecording %U',
          'Categories=AudioVideo;Video;',
          'Keywords=video;record;stream;',
        ].join('\n'),
        'utf8'
      );
      fs.writeFileSync(
        path.join(tmpDir, 'hidden-helper.desktop'),
        ['[Desktop Entry]', 'Type=Application', 'Name=Hidden Helper', 'NoDisplay=true', 'Exec=/usr/bin/true'].join('\n'),
        'utf8'
      );

      expect(tokenizeDesktopExec('env FOO=1 "/usr/bin/vlc" --started-from-file %U')).toEqual({
        command: '/usr/bin/vlc',
        args: ['--started-from-file'],
      });

      const discovered = discoverLinuxDesktopApps([tmpDir]);
      expect(discovered).toHaveLength(1);
      expect(discovered[0].name).toBe('OBS Studio');
      expect(discovered[0].categories).toEqual(['AudioVideo', 'Video']);
      expect(discovered[0].execArgs).toEqual(['--startrecording']);

      expect(resolveDesktopAppEntry('obs', discovered)?.desktopId).toBe('com.obsproject.Studio.desktop');
      expect(resolveDesktopAppEntry('screen recorder', discovered)?.name).toBe('OBS Studio');

      fs.writeFileSync(
        path.join(tmpDir, 'antigravity.desktop'),
        ['[Desktop Entry]', 'Type=Application', 'Name=Antigravity', 'Exec=/usr/bin/antigravity %F'].join('\n'),
        'utf8'
      );
      const updated = discoverLinuxDesktopApps([tmpDir]);
      expect(resolveDesktopAppEntry('antigravity ide', updated)?.name).toBe('Antigravity');

      const spawnFn = vi.fn().mockReturnValue(null);
      const launcher = new DesktopAssistantLauncher({
        platform: 'linux',
        spawnFn,
        existsFn: (filePath) => filePath === '/home/user/hello_world.c',
        desktopDirs: [tmpDir],
      });

      const launchRes = await launcher.launch({ type: 'launch_app', app: 'obs' });
      expect(launchRes.ok).toBe(true);
      expect(launchRes.message).toContain('OBS Studio');
      expect(spawnFn).toHaveBeenCalledWith(
        '/usr/bin/obs',
        ['--startrecording'],
        { detached: true, stdio: 'ignore' }
      );

      const ideLaunch = await launcher.launch({
        type: 'launch_app',
        app: 'antigravity ide',
        filePath: '/home/user/hello_world.c',
      });
      expect(ideLaunch.ok).toBe(true);
      expect(spawnFn).toHaveBeenCalledWith(
        '/usr/bin/antigravity',
        ['/home/user/hello_world.c'],
        { detached: true, stdio: 'ignore' }
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

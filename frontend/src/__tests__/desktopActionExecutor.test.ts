import { describe, it, expect, vi } from 'vitest';
import {
  computeSequenceDigest,
  convertShortcutToSendKeys,
  DesktopActionDriver,
  DesktopActionExecutor,
  escapeSendKeysText,
  isStepConsequential,
  parseShortcutTokens,
  Win32ActionDriver,
  windowMatchesTarget,
} from '../../desktop/desktopActionExecutor';
import {
  createDefaultDarwinDriver,
  DarwinExecFileFn,
  MAC_ACTION_JXA_SCRIPT,
  translateShortcutForDarwin,
} from '../../desktop/drivers/darwinDriver';
import {
  createDefaultLinuxDriver,
  isPointInsideBounds,
  LinuxExecFileFn,
  parseX11WindowGeometryShell,
  translateShortcutForLinux,
} from '../../desktop/drivers/linuxDriver';
import {
  buildDesktopActionSequence,
  computeCanonicalSequenceDigest,
  detectConsequentialStep,
  finalizeSequenceWithTarget,
  parseUserDesktopCommand,
  proposeActionSequenceFromUserCommand,
} from '../utils/actionProposal';

function createMatchedWindow() {
  return {
    available: true,
    appName: 'Visual Studio Code',
    processName: 'Code',
    windowTitle: 'main.py - SDK-9-new',
    appType: 'ide' as const,
    pid: 4242,
  };
}

describe('Phase 5 DesktopActionExecutor & Safeguards', () => {
  it('computes identical SHA-256 canonical digests across renderer proposal and Electron main executor', () => {
    const seq = buildDesktopActionSequence({
      sequenceId: 'seq-digest-1',
      title: 'Fix typo and save in VS Code',
      intentSummary: 'Type int(x) and press Ctrl+S',
      targetWindow: {
        appName: 'Visual Studio Code',
        processName: 'Code',
        windowTitle: 'main.py',
        pid: 4242,
      },
      steps: [
        {
          stepId: 's1',
          kind: 'type_text',
          description: 'Type int(x)',
          targetLabel: 'Editor buffer',
          text: 'int(x)',
          expectedResult: 'Typed int(x)',
        },
        {
          stepId: 's2',
          kind: 'hotkey',
          description: 'Save file',
          targetLabel: 'Editor pane',
          shortcut: 'Ctrl+S',
          expectedResult: 'File saved',
        },
      ],
    });

    expect(seq.sequenceDigest).toBe(computeCanonicalSequenceDigest(seq));
    expect(seq.sequenceDigest).toBe(computeSequenceDigest(seq));
  });

  it('escapes SendKeys text literals and validates safe keyboard shortcuts', () => {
    expect(escapeSendKeysText('sum(a+b)^2')).toBe('sum{(}a{+}b{)}{^}2');
    expect(convertShortcutToSendKeys('Ctrl+S')).toBe('^s');
    expect(convertShortcutToSendKeys('Ctrl+Shift+P')).toBe('^+p');
    expect(convertShortcutToSendKeys('Enter')).toBe('{ENTER}');
    expect(() => convertShortcutToSendKeys('Ctrl+UnknownMagicKey')).toThrow(/Unsupported key/i);
  });

  it('blocks unapproved, tampered, expired, or untrusted-screen sequences cleanly', async () => {
    const runStep = vi.fn().mockResolvedValue({ ok: true });
    const executor = new DesktopActionExecutor({
      driver: {
        getActiveWindow: vi.fn().mockResolvedValue(createMatchedWindow()),
        runStep,
      },
      now: () => 2000,
    });

    const seq = buildDesktopActionSequence({
      sequenceId: 'seq-guard-1',
      title: 'Type comment',
      intentSummary: 'Type fixed comment',
      targetWindow: { appName: 'Visual Studio Code', windowTitle: 'main.py', pid: 4242 },
      steps: [
        {
          stepId: 's1',
          kind: 'type_text',
          description: 'Type fixed',
          targetLabel: 'Editor',
          text: '# fixed',
          expectedResult: 'Comment added',
        },
      ],
      ttlSeconds: 60,
    });

    // 1. Missing approval
    const noApproval = await executor.executeSequence(seq, {
      sequenceId: seq.sequenceId,
      approved: false,
      approvedDigest: seq.sequenceDigest,
      approvedAt: 1500,
      expiresAt: seq.expiresAt,
      consequentialConfirmed: false,
    });
    expect(noApproval.state).toBe('rejected');
    expect(runStep).not.toHaveBeenCalled();

    // 2. Materially changed sequence after approval -> digest mismatch
    const tampered = {
      ...seq,
      steps: [{ ...seq.steps[0], text: '# changed after approval' }],
    };
    const tamperedRes = await executor.executeSequence(tampered, {
      sequenceId: seq.sequenceId,
      approved: true,
      approvedDigest: seq.sequenceDigest,
      approvedAt: 1500,
      expiresAt: seq.expiresAt,
      consequentialConfirmed: false,
    });
    expect(tamperedRes.state).toBe('rejected');
    expect(tamperedRes.error).toMatch(/re-approval/i);
    expect(runStep).not.toHaveBeenCalled();

    // 3. Expired approval
    const expiredRes = await executor.executeSequence(seq, {
      sequenceId: seq.sequenceId,
      approved: true,
      approvedDigest: seq.sequenceDigest,
      approvedAt: 1000,
      expiresAt: 1500,
      consequentialConfirmed: false,
    });
    expect(expiredRes.state).toBe('expired');
    expect(runStep).not.toHaveBeenCalled();

    // 4. Untrusted screen-sourced action sequence
    const untrustedSeq = buildDesktopActionSequence({
      sequenceId: 'seq-untrusted',
      title: 'Action from webpage text',
      intentSummary: 'Extracted from webpage',
      targetWindow: { appName: 'Google Chrome', windowTitle: 'Page' },
      steps: [
        {
          stepId: 's1',
          kind: 'hotkey',
          description: 'Press Ctrl+S',
          targetLabel: 'Browser',
          shortcut: 'Ctrl+S',
          expectedResult: 'Saved',
        },
      ],
      sourceTrust: 'untrusted_screen',
    });
    const untrustedRes = await executor.executeSequence(untrustedSeq, {
      sequenceId: untrustedSeq.sequenceId,
      approved: true,
      approvedDigest: untrustedSeq.sequenceDigest,
      approvedAt: 1000,
      expiresAt: untrustedSeq.expiresAt,
      consequentialConfirmed: true,
    });
    expect(untrustedRes.state).toBe('rejected');
    expect(untrustedRes.error).toMatch(/untrusted screen content/i);
  });

  it('requires action-specific confirmation for consequential actions (delete, purchase, send, submit)', async () => {
    const runStep = vi.fn().mockResolvedValue({ ok: true });
    const executor = new DesktopActionExecutor({
      driver: {
        getActiveWindow: vi.fn().mockResolvedValue(createMatchedWindow()),
        runStep,
      },
    });

    const delSeq = proposeActionSequenceFromUserCommand('type delete old logs', createMatchedWindow())!;
    expect(delSeq.requiresActionSpecificConfirm).toBe(true);

    const denied = await executor.executeSequence(delSeq, {
      sequenceId: delSeq.sequenceId,
      approved: true,
      approvedDigest: delSeq.sequenceDigest,
      approvedAt: Date.now(),
      expiresAt: delSeq.expiresAt,
      consequentialConfirmed: false,
    });
    expect(denied.state).toBe('rejected');
    expect(denied.error).toMatch(/Action-specific confirmation/i);
    expect(runStep).not.toHaveBeenCalled();
  });

  it('halts immediately if active target window changes unexpectedly before or during sequence', async () => {
    const getActiveWindow = vi
      .fn()
      .mockResolvedValueOnce(createMatchedWindow()) // pre-execution check
      .mockResolvedValueOnce(createMatchedWindow()) // step 1 check
      .mockResolvedValueOnce({
        available: true,
        appName: 'Google Chrome',
        processName: 'chrome',
        windowTitle: 'Online Banking — Chrome',
        appType: 'browser',
        pid: 8888,
      });

    const runStep = vi.fn().mockResolvedValue({ ok: true });
    const executor = new DesktopActionExecutor({
      driver: { getActiveWindow, runStep },
    });

    const seq = proposeActionSequenceFromUserCommand(
      'type hello world then press Ctrl+S',
      createMatchedWindow()
    )!;

    const outcome = await executor.executeSequence(seq, {
      sequenceId: seq.sequenceId,
      approved: true,
      approvedDigest: seq.sequenceDigest,
      approvedAt: Date.now(),
      expiresAt: seq.expiresAt,
      consequentialConfirmed: false,
    });

    expect(outcome.state).toBe('halted_window_changed');
    expect(outcome.executedSteps).toBe(1);
    expect(outcome.stepStatuses[seq.steps[0].stepId]).toBe('completed');
    expect(outcome.stepStatuses[seq.steps[1].stepId]).toBe('cancelled');
    expect(runStep).toHaveBeenCalledTimes(1);
  });

  it('stops immediately on Emergency Stop and never retries failed steps', async () => {
    let resolveStep1!: (val: { ok: boolean }) => void;
    const killSpy = vi.fn();

    const driver: Win32ActionDriver = {
      getActiveWindow: vi.fn().mockResolvedValue(createMatchedWindow()),
      runStep: vi.fn().mockImplementation((_step, _target, onSpawnChild) => {
        onSpawnChild?.({ killed: false, kill: killSpy } as never);
        return new Promise((resolve) => {
          resolveStep1 = resolve;
        });
      }),
    };

    const executor = new DesktopActionExecutor({ driver });
    const seq = proposeActionSequenceFromUserCommand(
      'scroll down then press Ctrl+S',
      createMatchedWindow()
    )!;

    const execPromise = executor.executeSequence(seq, {
      sequenceId: seq.sequenceId,
      approved: true,
      approvedDigest: seq.sequenceDigest,
      approvedAt: Date.now(),
      expiresAt: seq.expiresAt,
      consequentialConfirmed: false,
    });

    // Wait a tick for step 1 to start
    await new Promise((r) => setTimeout(r, 15));
    const stopRes = executor.emergencyStop();
    expect(stopRes.stopped).toBe(true);
    expect(killSpy).toHaveBeenCalledTimes(1);

    resolveStep1({ ok: true });
    const outcome = await execPromise;
    expect(outcome.state).toBe('emergency_stopped');
    expect(outcome.stepStatuses[seq.steps[1].stepId]).toBe('cancelled');

    // Also verify zero silent retries on driver failure
    const failingDriver: Win32ActionDriver = {
      getActiveWindow: vi.fn().mockResolvedValue(createMatchedWindow()),
      runStep: vi.fn().mockResolvedValue({ ok: false, error: 'Window handle lost' }),
    };
    const failExecutor = new DesktopActionExecutor({ driver: failingDriver });
    const failOutcome = await failExecutor.executeSequence(seq, {
      sequenceId: seq.sequenceId,
      approved: true,
      approvedDigest: seq.sequenceDigest,
      approvedAt: Date.now(),
      expiresAt: seq.expiresAt,
      consequentialConfirmed: false,
    });
    expect(failOutcome.state).toBe('failed');
    expect(failingDriver.runStep).toHaveBeenCalledTimes(1);
    expect(failOutcome.stepStatuses[seq.steps[1].stepId]).toBe('cancelled');
  });

  it('resolves "Type Hello World in Notepad", focuses Notepad before typing, and types cleanly into Notepad', async () => {
    const plan = parseUserDesktopCommand('Type Hello World in Notepad');
    expect(plan).toBeTruthy();
    expect(plan!.explicitTargetApp).toBe('Notepad');
    expect(plan!.steps[0].kind).toBe('type_text');
    expect(plan!.steps[0].text).toBe('Hello World');

    const notepadWin = {
      available: true,
      appName: 'notepad',
      processName: 'notepad',
      windowTitle: 'Untitled - Notepad',
      appType: 'document' as const,
      pid: 7171,
      hwnd: '50505',
    };
    const seq = finalizeSequenceWithTarget(plan!, notepadWin);
    expect(seq.targetWindow.appName).toBe('notepad');
    expect(seq.targetWindow.windowTitle).toBe('Untitled - Notepad');
    expect(seq.targetWindow.hwnd).toBe('50505');

    let foregroundApp = 'Microsoft Edge';
    const callOrder: string[] = [];
    const driver: Win32ActionDriver = {
      getActiveWindow: vi.fn(async () => {
        if (foregroundApp === 'notepad') return notepadWin;
        return {
          available: true,
          appName: 'Microsoft Edge',
          processName: 'msedge',
          windowTitle: 'Workspace - Edge',
          appType: 'browser' as const,
          pid: 1234,
          hwnd: '99999',
        };
      }),
      focusTargetWindow: vi.fn(async (target) => {
        callOrder.push(`focus:${target.hwnd}`);
        foregroundApp = 'notepad';
        return { ok: true };
      }),
      runStep: vi.fn(async (step) => {
        callOrder.push(`run:${step.text}`);
        return { ok: true };
      }),
    };

    const executor = new DesktopActionExecutor({ driver });
    const outcome = await executor.executeSequence(seq, {
      sequenceId: seq.sequenceId,
      approved: true,
      approvedDigest: seq.sequenceDigest,
      approvedAt: Date.now(),
      expiresAt: seq.expiresAt,
      consequentialConfirmed: false,
    });

    expect(outcome.state).toBe('completed');
    expect(outcome.executedSteps).toBe(1);
    expect(callOrder).toEqual(['focus:50505', 'run:Hello World']);
  });

  it('aborts safely if foreground stays on Microsoft Edge or approved Notepad window disappears or switches to second Notepad HWND', async () => {
    const plan = parseUserDesktopCommand('Type Hello World in Notepad')!;
    const notepad1 = {
      available: true,
      appName: 'notepad',
      processName: 'notepad',
      windowTitle: 'Untitled - Notepad',
      appType: 'document' as const,
      pid: 7171,
      hwnd: '1001',
    };
    const notepad2 = {
      ...notepad1,
      windowTitle: 'notes.txt - Notepad',
      pid: 7172,
      hwnd: '1002',
    };
    const seq = finalizeSequenceWithTarget(plan, notepad1);

    // Case 1: Wrong window stays in foreground (Edge) -> never types
    const edgeRunSpy = vi.fn().mockResolvedValue({ ok: true });
    const edgeExecutor = new DesktopActionExecutor({
      driver: {
        getActiveWindow: vi.fn().mockResolvedValue({
          available: true,
          appName: 'Microsoft Edge',
          processName: 'msedge',
          windowTitle: 'Docs - Edge',
          appType: 'browser',
          pid: 9001,
          hwnd: '8888',
        }),
        focusTargetWindow: vi.fn().mockResolvedValue({ ok: true }),
        runStep: edgeRunSpy,
      },
    });
    const wrongOutcome = await edgeExecutor.executeSequence(seq, {
      sequenceId: seq.sequenceId,
      approved: true,
      approvedDigest: seq.sequenceDigest,
      approvedAt: Date.now(),
      expiresAt: seq.expiresAt,
      consequentialConfirmed: false,
    });
    expect(wrongOutcome.state).toBe('halted_window_changed');
    expect(edgeRunSpy).not.toHaveBeenCalled();

    // Case 2: Approved Notepad window disappears after approval -> aborts cleanly
    const disappearedRunSpy = vi.fn();
    const disappearedExecutor = new DesktopActionExecutor({
      driver: {
        getActiveWindow: vi.fn().mockResolvedValue(notepad2),
        focusTargetWindow: vi.fn().mockResolvedValue({
          ok: false,
          error: 'Approved target window closed or disappeared before execution.',
        }),
        runStep: disappearedRunSpy,
      },
    });
    const vanishedOutcome = await disappearedExecutor.executeSequence(seq, {
      sequenceId: seq.sequenceId,
      approved: true,
      approvedDigest: seq.sequenceDigest,
      approvedAt: Date.now(),
      expiresAt: seq.expiresAt,
      consequentialConfirmed: false,
    });
    expect(vanishedOutcome.state).toBe('halted_window_changed');
    expect(vanishedOutcome.error).toMatch(/closed or disappeared/i);
    expect(disappearedRunSpy).not.toHaveBeenCalled();

    // Case 3: Another Notepad window (HWND 1002) is focused instead of approved HWND 1001
    expect(windowMatchesTarget(notepad2, seq.targetWindow)).toBe(false);
    expect(windowMatchesTarget(notepad1, seq.targetWindow)).toBe(true);
  });

  it('[Simulated Cross-Platform] validates strict shortcut allowlists and translates modifiers per OS', async () => {
    expect(translateShortcutForDarwin('Cmd+S', (s) => parseShortcutTokens(s, 'darwin'))).toEqual({
      modifiers: ['command down'],
      keyChar: 's',
    });
    expect(translateShortcutForDarwin('CommandOrControl+Shift+Enter', (s) => parseShortcutTokens(s, 'darwin'))).toEqual({
      modifiers: ['command down', 'shift down'],
      keyCode: 36,
    });
    expect(translateShortcutForLinux('Ctrl+Alt+Tab', (s) => parseShortcutTokens(s, 'linux'))).toBe(
      'ctrl+alt+Tab'
    );
    expect(() => convertShortcutToSendKeys('Cmd+S')).toThrow(/not supported by Win32 SendKeys/i);
    expect(() => parseShortcutTokens('Ctrl+Shift+LaunchMissile')).toThrow(/Unsupported key/i);

    const macQuitSeq = proposeActionSequenceFromUserCommand('press Cmd+Q in TextEdit', {
      available: true,
      appName: 'TextEdit',
      processName: 'TextEdit',
      windowTitle: 'Notes.txt',
      appType: 'document',
      pid: 501,
    })!;
    expect(macQuitSeq.requiresActionSpecificConfirm).toBe(true);
    expect(isStepConsequential(macQuitSeq.steps[0])).toBe(true);
    expect(
      detectConsequentialStep({
        stepId: 's-cmd-q',
        kind: 'hotkey',
        description: 'Quit app',
        targetLabel: 'TextEdit',
        shortcut: 'Command + Q',
        expectedResult: 'App closes',
      })
    ).toBe(true);
    expect(
      detectConsequentialStep({
        stepId: 's-super-q',
        kind: 'hotkey',
        description: 'Quit app',
        targetLabel: 'Editor',
        shortcut: 'Super+Q',
        expectedResult: 'App closes',
      })
    ).toBe(true);
    expect(
      detectConsequentialStep({
        stepId: 's-safe',
        kind: 'hotkey',
        description: 'Save',
        targetLabel: 'Editor',
        shortcut: 'Cmd+S',
        expectedResult: 'Saved',
      })
    ).toBe(false);
    const macQuitExecutor = new DesktopActionExecutor({
      driver: {
        getActiveWindow: vi.fn().mockResolvedValue(createMatchedWindow()),
        runStep: vi.fn(),
      },
    });
    const macQuitDenied = await macQuitExecutor.executeSequence(macQuitSeq, {
      sequenceId: macQuitSeq.sequenceId,
      approved: true,
      approvedDigest: macQuitSeq.sequenceDigest,
      approvedAt: Date.now(),
      expiresAt: macQuitSeq.expiresAt,
      consequentialConfirmed: false,
    });
    expect(macQuitDenied.state).toBe('rejected');
    expect(macQuitDenied.error).toMatch(/Action-specific confirmation/i);
  });

  it('[Simulated macOS] enforces Accessibility TCC, rejects unsupported scroll/click, validates PID+title without index IDs, and executes JXA safely', async () => {
    const execMock = vi.fn();

    // 1. Denied Accessibility fails closed before spawning osascript
    const deniedDriver = createDefaultDarwinDriver({
      systemPreferences: {
        isTrustedAccessibilityClient: () => false,
        getMediaAccessStatus: () => 'denied',
      },
      execFileFn: execMock as never,
      shortcutParser: (s) => parseShortcutTokens(s, 'darwin'),
    });
    const deniedFocus = await deniedDriver.focusTargetWindow!({
      appName: 'TextEdit',
      windowTitle: 'Notes.txt',
      pid: 501,
    });
    expect(deniedFocus.ok).toBe(false);
    expect(deniedFocus.error).toMatch(/Accessibility permission/i);
    expect(execMock).not.toHaveBeenCalled();

    // 2. Without windowId, PID + exact non-empty windowTitle is required; another tab/title on same PID must NOT match
    const doc1 = {
      available: true,
      appName: 'TextEdit',
      processName: 'TextEdit',
      windowTitle: 'Notes.txt',
      appType: 'document' as const,
      pid: 501,
    };
    const doc2SamePid = { ...doc1, windowTitle: 'Secrets.txt' };
    expect(windowMatchesTarget(doc2SamePid, doc1)).toBe(false);
    expect(windowMatchesTarget(doc1, doc1)).toBe(true);

    // 3. Option A rejects scroll and mouse click cleanly with ok: false
    const darwinExecFn: DarwinExecFileFn = (file, args, options, cb) => {
      execMock(file, args, options);
      const scriptText = args[3] || args[2] || '';
      const stdout = scriptText.includes('FOCUS_OK') ? 'FOCUS_OK' : 'ACTION_OK';
      cb(null, stdout, '');
      return { killed: false, kill: vi.fn() } as never;
    };
    const allowedDriver = createDefaultDarwinDriver({
      systemPreferences: {
        isTrustedAccessibilityClient: () => true,
        getMediaAccessStatus: () => 'granted',
      },
      execFileFn: darwinExecFn,
      getActiveWindowFn: vi.fn().mockResolvedValue(doc1),
      shortcutParser: (s) => parseShortcutTokens(s, 'darwin'),
    });

    const scrollRes = await allowedDriver.runStep(
      {
        stepId: 's-scroll',
        kind: 'scroll',
        description: 'Scroll down',
        targetLabel: 'TextEdit',
        direction: 'down',
        amount: 3,
        expectedResult: 'Scrolled',
      },
      doc1
    );
    expect(scrollRes.ok).toBe(false);
    expect(scrollRes.error).toMatch(/Unsupported on macOS/i);

    const clickRes = await allowedDriver.runStep(
      {
        stepId: 's-click',
        kind: 'click',
        description: 'Click button',
        targetLabel: 'TextEdit',
        x: 100,
        y: 200,
        button: 'left',
        expectedResult: 'Clicked',
      },
      doc1
    );
    expect(clickRes.ok).toBe(false);
    expect(clickRes.error).toMatch(/Unsupported on macOS/i);

    // 4. Full approved TextEdit execution passes JSON safely in EV_ACTION_PAYLOAD (never interpolated in script source)
    const seq = proposeActionSequenceFromUserCommand('type Hello World in TextEdit', doc1)!;
    const executor = new DesktopActionExecutor({ driver: allowedDriver });
    const outcome = await executor.executeSequence(seq, {
      sequenceId: seq.sequenceId,
      approved: true,
      approvedDigest: seq.sequenceDigest,
      approvedAt: Date.now(),
      expiresAt: seq.expiresAt,
      consequentialConfirmed: false,
    });
    expect(outcome.state).toBe('completed');
    expect(outcome.executedSteps).toBe(1);
    expect(execMock).toHaveBeenCalledTimes(2); // focus + type_text
    const typeCallEnv = execMock.mock.calls[1][2].env.EV_ACTION_PAYLOAD as string;
    expect(JSON.parse(typeCallEnv).text).toBe('Hello World');
    expect(execMock.mock.calls[1][2]).not.toHaveProperty('shell');
  });

  it('[Simulated Linux] refuses Wayland, detects missing xdotool, enforces live X11 active-window focus, and stops on changed windowId', async () => {
    const waylandExec = vi.fn();
    const waylandDriver = createDefaultLinuxDriver({
      env: { XDG_SESSION_TYPE: 'wayland', WAYLAND_DISPLAY: 'wayland-0' },
      execFileFn: waylandExec as never,
      shortcutParser: (s) => parseShortcutTokens(s, 'linux'),
    });
    const waylandFocus = await waylandDriver.focusTargetWindow!({
      appName: 'Text Editor',
      windowTitle: 'notes.md',
      pid: 2310,
      windowId: '0x4a00003',
    });
    expect(waylandFocus.ok).toBe(false);
    expect(waylandFocus.error).toMatch(/Wayland session detected/i);
    expect(waylandExec).not.toHaveBeenCalled();

    // Missing xdotool (ENOENT) reports clear tool error cleanly
    const missingExecFn: LinuxExecFileFn = (_file, _args, _opts, cb) => {
      const err = Object.assign(new Error('not found'), { code: 'ENOENT' });
      cb(err, '', '');
      return null;
    };
    const missingXdotoolDriver = createDefaultLinuxDriver({
      env: { XDG_SESSION_TYPE: 'x11', DISPLAY: ':0' },
      execFileFn: missingExecFn,
      shortcutParser: (s) => parseShortcutTokens(s, 'linux'),
    });
    const missingRes = await missingXdotoolDriver.focusTargetWindow!({
      appName: 'gedit',
      windowTitle: 'notes.md',
      pid: 2310,
      windowId: '0x4a00003',
    });
    expect(missingRes.ok).toBe(false);
    expect(missingRes.error).toMatch(/xdotool/i);

    // X11 focus + live getactivewindow check + safe "--" typing without "--window" flag
    const x11Calls: Array<{ file: string; args: string[] }> = [];
    let currentX11ActiveDec = String(0x4a00003);
    const linuxWin = {
      available: true,
      appName: 'Text Editor (gedit)',
      processName: 'gedit',
      windowTitle: 'notes.md - Text Editor',
      appType: 'document' as const,
      pid: 2310,
      windowId: '0x4a00003',
    };

    const x11ExecFn: LinuxExecFileFn = (file, args, _opts, cb) => {
      x11Calls.push({ file, args });
      if (args[0] === 'getactivewindow') {
        cb(null, `${currentX11ActiveDec}\n`, '');
      } else {
        cb(null, '', '');
      }
      return { killed: false, kill: vi.fn() } as never;
    };

    const x11Driver: DesktopActionDriver = createDefaultLinuxDriver({
      env: { XDG_SESSION_TYPE: 'x11', DISPLAY: ':0' },
      getActiveWindowFn: vi.fn(async () => ({
        ...linuxWin,
        windowId: `0x${Number(currentX11ActiveDec).toString(16)}`,
      })),
      execFileFn: x11ExecFn,
      shortcutParser: (s) => parseShortcutTokens(s, 'linux'),
    });

    const seq = proposeActionSequenceFromUserCommand('type Hello Linux in gedit', linuxWin)!;
    const executor = new DesktopActionExecutor({ driver: x11Driver });
    const okOutcome = await executor.executeSequence(seq, {
      sequenceId: seq.sequenceId,
      approved: true,
      approvedDigest: seq.sequenceDigest,
      approvedAt: Date.now(),
      expiresAt: seq.expiresAt,
      consequentialConfirmed: false,
    });
    expect(okOutcome.state).toBe('completed');
    const typeCmd = x11Calls.find((c) => c.args[0] === 'type');
    expect(typeCmd).toBeTruthy();
    expect(typeCmd!.args).not.toContain('--window');
    expect(typeCmd!.args).toEqual(['type', '--clearmodifiers', '--delay', '12', '--', 'Hello Linux']);

    // If active X11 window changes to another window ID right before typing -> halt cleanly!
    currentX11ActiveDec = String(0x9999999);
    const haltedOutcome = await executor.executeSequence(seq, {
      sequenceId: seq.sequenceId,
      approved: true,
      approvedDigest: seq.sequenceDigest,
      approvedAt: Date.now(),
      expiresAt: seq.expiresAt,
      consequentialConfirmed: false,
    });
    expect(haltedOutcome.state).toBe('halted_window_changed');
  });

  it('[Simulated macOS Regression] verifyForegroundMatches checks exact frontmost AXWindowNumber when windowId is present', () => {
    const keystrokeMock = vi.fn();
    let frontWinAxNumber: number | null = 999;

    const runJxaWithMock = (payloadObj: Record<string, unknown>, includeApprovedBehind = true) => {
      const mockWins = [
        {
          name: () => 'Front Window',
          attributes: {
            byName: (attr: string) => ({
              value: () => (attr === 'AXWindowNumber' ? frontWinAxNumber : false),
            }),
          },
        },
        ...(includeApprovedBehind
          ? [
              {
                name: () => 'Approved Window',
                attributes: {
                  byName: (attr: string) => ({
                    value: () => (attr === 'AXWindowNumber' ? 98241 : false),
                  }),
                },
              },
            ]
          : []),
      ];

      const mockProc = {
        frontmost: () => true,
        windows: () => mockWins,
      };

      const fn = new Function(
        'ObjC',
        '$',
        'Application',
        MAC_ACTION_JXA_SCRIPT.replace(/'ACTION_OK';\s*$/, "return 'ACTION_OK';")
      );
      return fn(
        { import: vi.fn(), unwrap: (v: string) => v },
        {
          NSProcessInfo: {
            processInfo: {
              environment: {
                objectForKey: () => JSON.stringify(payloadObj),
              },
            },
          },
        },
        () => ({
          applicationProcesses: {
            whose: () => () => [mockProc],
          },
          keystroke: keystrokeMock,
          keyCode: vi.fn(),
        })
      );
    };

    const payload = {
      kind: 'type_text',
      text: 'secret',
      targetPid: 501,
      targetWindowId: '98241',
      targetWindowTitle: 'Approved Window',
    };

    // Front window has wrong AXWindowNumber (999 != 98241) -> must abort BEFORE typing!
    expect(() => runJxaWithMock(payload)).toThrow(/Foreground macOS window ID \(999\) does not match/i);
    expect(keystrokeMock).not.toHaveBeenCalled();

    // Unavailable AXWindowNumber (null) when windowId is required -> must fail closed!
    frontWinAxNumber = null;
    expect(() => runJxaWithMock(payload)).toThrow(/unavailable.*does not match/i);
    expect(keystrokeMock).not.toHaveBeenCalled();

    // Exact frontmost AXWindowNumber (98241) -> types safely
    frontWinAxNumber = 98241;
    expect(runJxaWithMock(payload, false)).toBe('ACTION_OK');
    expect(keystrokeMock).toHaveBeenCalledWith('secret');
  });

  it('[Simulated Linux Regression] refuses X11 clicks outside live window bounds or when bounds are stale/unavailable', async () => {
    expect(parseX11WindowGeometryShell('WINDOW=77594627\nX=100\nY=120\nWIDTH=900\nHEIGHT=700\n')).toEqual({
      windowIdHex: '0x4a00003',
      x: 100,
      y: 120,
      width: 900,
      height: 700,
    });
    expect(isPointInsideBounds(100, 120, { x: 100, y: 120, width: 900, height: 700 })).toBe(true);
    expect(isPointInsideBounds(1000, 120, { x: 100, y: 120, width: 900, height: 700 })).toBe(false);

    let geomStdout = 'WINDOW=77594627\nX=100\nY=120\nWIDTH=900\nHEIGHT=700\n';
    const mouseCalls: string[][] = [];
    const execMock: LinuxExecFileFn = (_file, args, _opts, cb) => {
      if (args[0] === 'getactivewindow') {
        cb(null, `${0x4a00003}\n`, '');
      } else if (args[0] === 'getwindowgeometry') {
        cb(null, geomStdout, '');
      } else {
        mouseCalls.push(args);
        cb(null, '', '');
      }
      return { killed: false, kill: vi.fn() } as never;
    };

    const linuxWin = {
      available: true,
      appName: 'Text Editor (gedit)',
      processName: 'gedit',
      windowTitle: 'notes.md',
      appType: 'document' as const,
      pid: 2310,
      windowId: '0x4a00003',
    };

    const driver = createDefaultLinuxDriver({
      env: { XDG_SESSION_TYPE: 'x11', DISPLAY: ':0' },
      execFileFn: execMock,
      shortcutParser: (s) => parseShortcutTokens(s, 'linux'),
    });

    // Outside bounds (x=50 < 100) -> refused cleanly, no mousemove issued
    const outsideRes = await driver.runStep(
      {
        stepId: 'c1',
        kind: 'click',
        description: 'Click',
        targetLabel: 'Editor',
        x: 50,
        y: 200,
        button: 'left',
        expectedResult: 'Clicked',
      },
      linuxWin
    );
    expect(outsideRes.ok).toBe(false);
    expect(outsideRes.error).toMatch(/outside verified X11 target window bounds/i);
    expect(mouseCalls).toHaveLength(0);

    // Stale bounds (WINDOW mismatches or WIDTH=0) -> refused cleanly
    geomStdout = 'WINDOW=999999\nX=100\nY=120\nWIDTH=900\nHEIGHT=700\n';
    const staleRes = await driver.runStep(
      {
        stepId: 'c2',
        kind: 'click',
        description: 'Click',
        targetLabel: 'Editor',
        x: 200,
        y: 200,
        button: 'left',
        expectedResult: 'Clicked',
      },
      linuxWin
    );
    expect(staleRes.ok).toBe(false);
    expect(staleRes.error).toMatch(/bounds are unavailable or stale/i);
    expect(mouseCalls).toHaveLength(0);

    // Valid inside-bounds click -> executes cleanly
    geomStdout = 'WINDOW=77594627\nX=100\nY=120\nWIDTH=900\nHEIGHT=700\n';
    const okClick = await driver.runStep(
      {
        stepId: 'c3',
        kind: 'click',
        description: 'Click',
        targetLabel: 'Editor',
        x: 250,
        y: 300,
        button: 'left',
        expectedResult: 'Clicked',
      },
      linuxWin
    );
    expect(okClick.ok).toBe(true);
    expect(mouseCalls).toEqual([['mousemove', '--sync', '250', '300', 'click', '1']]);
  });
});

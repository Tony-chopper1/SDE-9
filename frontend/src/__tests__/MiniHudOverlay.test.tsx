import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react';
import { MiniHudOverlay } from '../components/MiniHudOverlay';
import { ApprovalRequest } from '../types/workflow';
import { buildDesktopActionSequence } from '../utils/actionProposal';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('MiniHudOverlay Component', () => {
  const baseProps = {
    isOpen: true,
    recordingState: 'idle' as const,
    micAmplitude: 0.2,
    liveText: 'Check dict.get on line 42 — KeyError fixed?',
    latestConfidence: 0.96,
    isScreenContextEnabled: false,
    voiceReplyEnabled: false,
    isSpeaking: false,
    isMockMode: false,
    onToggleMic: vi.fn(),
    onToggleVoiceReply: vi.fn(),
    onStopSpeaking: vi.fn(),
    onToggleScreenContext: vi.fn(),
    onSubmitCommand: vi.fn(),
    onExpandToStudio: vi.fn(),
    onCloseHud: vi.fn(),
  };

  it('does not render when isOpen is false', () => {
    render(<MiniHudOverlay {...baseProps} isOpen={false} />);
    expect(screen.queryByRole('complementary', { name: 'Emerald Vortex Mini-HUD' })).toBeNull();
  });

  it('renders glassmorphism speech-bubble pill, live transcript, confidence badge, and 3 Pixel Dock buttons', () => {
    const { container } = render(<MiniHudOverlay {...baseProps} recordingState="recording" />);

    expect(screen.getByText('Listening...')).toBeTruthy();
    expect(screen.getByText('AcademiaAI // TONY Prism HUD')).toBeTruthy();
    expect(screen.getByText('Check dict.get on line 42 — KeyError fixed?')).toBeTruthy();
    expect(screen.getByText('96%')).toBeTruthy();

    expect(container.querySelector('.pixel-dock')).toBeTruthy();
    expect(container.querySelectorAll('.pixel-dock-btn')).toHaveLength(3);
    expect(screen.getByRole('button', { name: /microphone/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /spoken voice replies/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Toggle Mini-HUD Screen Context \(currently OFF, Alt\+C\)/i })).toBeTruthy();
  });

  it('never shows "reading screen" when Screen Context is OFF, and shows it only when ON', () => {
    const { rerender } = render(
      <MiniHudOverlay {...baseProps} recordingState="recording" isScreenContextEnabled={false} />
    );

    expect(screen.queryByText(/reading screen/i)).toBeNull();
    expect(screen.getByText('Listening...')).toBeTruthy();

    rerender(
      <MiniHudOverlay {...baseProps} recordingState="recording" isScreenContextEnabled={true} />
    );

    expect(screen.getByText('Listening · Reading screen...')).toBeTruthy();
  });

  it('collapses to pixel-dock mode and reopens glass transcript box when dock core is clicked', () => {
    render(<MiniHudOverlay {...baseProps} />);

    const collapseBtn = screen.getByRole('button', { name: 'Minimize to pixel dock' });
    fireEvent.click(collapseBtn);

    expect(screen.queryByRole('region', { name: 'Mini-HUD live transcript bubble' })).toBeNull();

    const dockCoreBtn = screen.getByRole('button', { name: 'Open Mini-HUD transcript bubble' });
    fireEvent.click(dockCoreBtn);

    expect(screen.getByRole('region', { name: 'Mini-HUD live transcript bubble' })).toBeTruthy();
  });

  it('invokes expand and close callbacks cleanly', () => {
    const onExpand = vi.fn();
    const onClose = vi.fn();
    render(
      <MiniHudOverlay
        {...baseProps}
        onExpandToStudio={onExpand}
        onCloseHud={onClose}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Expand to Full Studio' }));
    expect(onExpand).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Close Mini-HUD' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('submits inline command input via onSubmitCommand', () => {
    const onSubmitCommand = vi.fn();
    render(<MiniHudOverlay {...baseProps} onSubmitCommand={onSubmitCommand} />);

    const input = screen.getByLabelText('Mini-HUD command prompt');
    fireEvent.change(input, { target: { value: 'calculate 2 + 2' } });
    fireEvent.submit(input.closest('form')!);

    expect(onSubmitCommand).toHaveBeenCalledWith('calculate 2 + 2');
  });

  it('exposes a Cancel control while a command is in flight and keeps the input editable', () => {
    const onCancelCommand = vi.fn();
    render(
      <MiniHudOverlay
        {...baseProps}
        isSubmittingCommand
        onCancelCommand={onCancelCommand}
      />
    );

    // Input must stay typable so a stalled request never locks the HUD.
    const input = screen.getByLabelText('Mini-HUD command prompt');
    expect((input as HTMLInputElement).disabled).toBe(false);
    fireEvent.change(input, { target: { value: 'next question' } });
    expect((input as HTMLInputElement).value).toBe('next question');

    fireEvent.click(screen.getByRole('button', { name: 'Cancel the current request' }));
    expect(onCancelCommand).toHaveBeenCalledTimes(1);
  });

  it('cancels an in-flight command with the Escape key', () => {
    const onCancelCommand = vi.fn();
    render(
      <MiniHudOverlay
        {...baseProps}
        isSubmittingCommand
        onCancelCommand={onCancelCommand}
      />
    );

    fireEvent.keyDown(screen.getByLabelText('Mini-HUD command prompt'), { key: 'Escape' });
    expect(onCancelCommand).toHaveBeenCalledTimes(1);
  });

  it('renders inline approval bar when pendingApproval is present and handles Approve / Reject / Details', () => {
    const onApprove = vi.fn();
    const onReject = vi.fn();
    const onDetails = vi.fn();
    const pendingApproval: ApprovalRequest = {
      request_id: 'req-mini-1',
      plan_id: 'plan-mini-1',
      session_id: 'sess-mini-1',
      safety_level: 'C',
      status: 'PENDING',
      created_at: 1730000000,
      tool_name: 'file.move',
      action: 'Move workspace file',
    };

    render(
      <MiniHudOverlay
        {...baseProps}
        pendingApproval={pendingApproval}
        onApprove={onApprove}
        onReject={onReject}
        onOpenApprovalDetails={onDetails}
      />
    );

    expect(screen.getByText('Awaiting Approval · Level C')).toBeTruthy();
    expect(screen.getByText('file.move')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Approve pending action from Mini-HUD' }));
    expect(onApprove).toHaveBeenCalledWith('req-mini-1');

    fireEvent.click(screen.getByRole('button', { name: 'Reject pending action from Mini-HUD' }));
    expect(onReject).toHaveBeenCalledWith('req-mini-1');

    fireEvent.click(screen.getByRole('button', { name: 'Open full approval details dialog' }));
    expect(onDetails).toHaveBeenCalledTimes(1);
  });

  it('supports instant Barge-In speech interruption when isSpeaking is true', () => {
    const onStopSpeaking = vi.fn();
    const onToggleVoiceReply = vi.fn();
    render(
      <MiniHudOverlay
        {...baseProps}
        voiceReplyEnabled={true}
        isSpeaking={true}
        onStopSpeaking={onStopSpeaking}
        onToggleVoiceReply={onToggleVoiceReply}
      />
    );

    const bargeBtn = screen.getByRole('button', {
      name: /Interrupt assistant voice reply \(Barge-In\)/i,
    });
    fireEvent.click(bargeBtn);
    expect(onStopSpeaking).toHaveBeenCalledTimes(1);
    expect(onToggleVoiceReply).not.toHaveBeenCalled();
  });

  it('uses Document Picture-in-Picture pop-out API when supported', async () => {
    const closeSpy = vi.fn();
    const pipDoc = document.implementation.createHTMLDocument('PiP HUD');
    const mockPipWin = {
      document: pipDoc,
      closed: false,
      close: closeSpy,
      addEventListener: vi.fn(),
    } as unknown as Window;

    const requestWindow = vi.fn().mockResolvedValue(mockPipWin);
    Object.defineProperty(window, 'documentPictureInPicture', {
      configurable: true,
      value: { requestWindow },
    });

    const { unmount } = render(<MiniHudOverlay {...baseProps} />);

    const popOutBtn = screen.getByRole('button', {
      name: 'Pop out floating desktop window',
    });
    fireEvent.click(popOutBtn);

    await waitFor(() => {
      expect(requestWindow).toHaveBeenCalledWith({ width: 470, height: 230 });
    });

    unmount();
    expect(closeSpy).toHaveBeenCalled();
    delete (window as unknown as { documentPictureInPicture?: unknown }).documentPictureInPicture;
  });

  it('renders Prism glassmorphism transcript box, pixel dock LEDs, and live waveform ribbon', () => {
    const { container } = render(
      <MiniHudOverlay {...baseProps} recordingState="recording" micAmplitude={0.75} />
    );

    expect(container.querySelector('.mini-hud-pill.mini-hud-glass.is-listening')).toBeTruthy();
    expect(container.querySelector('.pixel-dock.state-recording')).toBeTruthy();
    expect(container.querySelector('.pixel-dock-led-matrix')).toBeTruthy();
    expect(container.querySelector('.mini-hud-ribbon-wrap.is-live-wave')).toBeTruthy();
    expect(container.querySelector('.mini-hud-ribbon-svg.ribbon-prism')).toBeTruthy();
  });

  it('allows repositioning via pixel dock anchor in Electron desktop mode without blocking the 3 dock buttons', () => {
    const moveWindowBy = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(window, 'desktopAPI', {
      configurable: true,
      value: {
        isDesktop: true,
        getWindowState: vi.fn(),
        setWindowMode: vi.fn(),
        minimizeWindow: vi.fn(),
        closeWindow: vi.fn(),
        moveWindowBy,
        onWindowModeChange: vi.fn(() => () => {}),
        onGlobalToggleCapture: vi.fn(() => () => {}),
      },
    });

    const { container } = render(<MiniHudOverlay {...baseProps} />);
    const dockAnchor = container.querySelector('.mini-hud-pixel-anchor')!;

    fireEvent(
      dockAnchor,
      new MouseEvent('pointerdown', {
        bubbles: true,
        screenX: 100,
        screenY: 100,
        clientX: 100,
        clientY: 100,
      })
    );
    fireEvent(
      window,
      new MouseEvent('pointermove', {
        bubbles: true,
        screenX: 112,
        screenY: 105,
        clientX: 112,
        clientY: 105,
      })
    );
    fireEvent.pointerUp(window);

    expect(moveWindowBy).toHaveBeenCalledWith(12, 5);

    const micBtn = container.querySelector('.pixel-dock-btn.btn-mic')!;
    fireEvent(
      micBtn,
      new MouseEvent('pointerdown', {
        bubbles: true,
        screenX: 112,
        screenY: 105,
        clientX: 112,
        clientY: 105,
      })
    );
    fireEvent(
      window,
      new MouseEvent('pointermove', {
        bubbles: true,
        screenX: 130,
        screenY: 120,
        clientX: 130,
        clientY: 120,
      })
    );
    fireEvent.pointerUp(window);

    expect(moveWindowBy).toHaveBeenCalledTimes(1);
    delete (window as unknown as { desktopAPI?: unknown }).desktopAPI;
  });

  it('shows actual screen capture status and errors separately from consent', () => {
    const onToggleScreenContext = vi.fn();
    const onRetry = vi.fn();
    const onClear = vi.fn();

    const { rerender } = render(
      <MiniHudOverlay
        {...baseProps}
        isScreenContextEnabled={true}
        screenCaptureStatus="error"
        screenCaptureError="Screen Recording permission is denied."
        activeAppName="Visual Studio Code"
        contextIssue="Python TypeError"
        assistantReply="A string is passed where an integer is expected."
        suggestedSolution="Wrap argument in int()."
        hasRetryableCommand={true}
        onToggleScreenContext={onToggleScreenContext}
        onRetryLastCommand={onRetry}
        onClearConversation={onClear}
      />
    );

    expect(screen.getByText('SCREEN CAPTURE ERROR')).toBeTruthy();
    expect(screen.getByText('Screen Recording permission is denied.')).toBeTruthy();
    expect(screen.queryByText('Visual Studio Code')).toBeNull();
    expect(screen.getByText('Python TypeError')).toBeTruthy();
    expect(screen.getByText(/Wrap argument in int\(\)/i)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Disable Screen Context immediately' }));
    expect(onToggleScreenContext).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Retry last question' }));
    expect(onRetry).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Clear conversation' }));
    expect(onClear).toHaveBeenCalledTimes(1);

    rerender(
      <MiniHudOverlay
        {...baseProps}
        isScreenContextEnabled={true}
        screenCaptureStatus="streaming"
        activeAppName="Visual Studio Code"
        isSubmittingCommand={true}
      />
    );
    expect(screen.getByText(/Analyzing request/i)).toBeTruthy();
    expect(screen.getByText('SCREEN CAPTURE LIVE')).toBeTruthy();
    expect(screen.queryByText('Visual Studio Code')).toBeNull();
  });

  it('renders Phase 5 desktop action gate and Emergency Stop inside Mini-HUD cleanly', () => {
    const onApproveSeq = vi.fn();
    const onRejectSeq = vi.fn();
    const onCancelSeq = vi.fn();
    const onStop = vi.fn();

    const seq = buildDesktopActionSequence({
      sequenceId: 'seq-mini-1',
      title: 'Scroll down in VS Code',
      intentSummary: 'Scroll down 3 notches',
      targetWindow: { appName: 'Visual Studio Code', windowTitle: 'app.py' },
      steps: [
        {
          stepId: 'step-1',
          kind: 'scroll',
          description: 'Scroll down',
          targetLabel: 'Editor pane',
          direction: 'down',
          amount: 3,
          expectedResult: 'Scrolled down',
        },
      ],
    });

    render(
      <MiniHudOverlay
        {...baseProps}
        desktopActionSequence={seq}
        desktopActionState="awaiting_approval"
        desktopStepStatuses={{ 'step-1': 'pending' }}
        onApproveDesktopSequence={onApproveSeq}
        onRejectDesktopSequence={onRejectSeq}
        onCancelDesktopSequence={onCancelSeq}
        onEmergencyStopDesktopActions={onStop}
      />
    );

    expect(screen.getByText('Action Gate · Visual Studio Code')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Approve desktop action from Mini-HUD' }));
    expect(onApproveSeq).toHaveBeenCalledWith(false);

    fireEvent.click(screen.getByRole('button', { name: 'Reject desktop action from Mini-HUD' }));
    expect(onRejectSeq).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Cancel desktop action sequence' }));
    expect(onCancelSeq).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Emergency Stop desktop actions' }));
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it('starts collapsed as movable Pixel Dock in idle desktop mode, wakes on trigger, and auto-returns to dock when idle', () => {
    vi.useFakeTimers();
    const moveWindowBy = vi.fn().mockResolvedValue(undefined);
    const setCompactOrbMode = vi.fn().mockResolvedValue({});
    const onToggleWakeWord = vi.fn();

    Object.defineProperty(window, 'desktopAPI', {
      configurable: true,
      writable: true,
      value: {
        isDesktop: true,
        platform: 'linux',
        moveWindowBy,
        setCompactOrbMode,
      },
    });

    try {
      const { rerender } = render(
        <MiniHudOverlay
          {...baseProps}
          wakeWordEnabled={true}
          wakeActivationSeq={0}
          onToggleWakeWord={onToggleWakeWord}
        />
      );

      // In idle compact mode, only the Pixel Dock is visible (transcript box collapsed)
      expect(screen.queryByRole('region', { name: 'Mini-HUD live transcript bubble' })).toBeNull();
      expect(setCompactOrbMode).toHaveBeenCalledWith(true);

      // Dragging the Pixel Dock core must move the desktop window without opening the bubble
      const dockCoreBtn = screen.getByRole('button', { name: 'Open Mini-HUD transcript bubble' });
      fireEvent(
        dockCoreBtn,
        new MouseEvent('pointerdown', {
          bubbles: true,
          clientX: 100,
          clientY: 100,
          screenX: 100,
          screenY: 100,
        })
      );
      fireEvent(
        window,
        new MouseEvent('pointermove', {
          bubbles: true,
          clientX: 140,
          clientY: 120,
          screenX: 140,
          screenY: 120,
        })
      );
      fireEvent.pointerUp(window);
      fireEvent.click(dockCoreBtn);

      expect(moveWindowBy).toHaveBeenCalledWith(40, 20);
      expect(screen.queryByRole('region', { name: 'Mini-HUD live transcript bubble' })).toBeNull();

      // Wake trigger (e.g., Hey / Tony / Hey Tony / 1 clap) expands the glass transcript box
      rerender(
        <MiniHudOverlay
          {...baseProps}
          wakeWordEnabled={true}
          wakeActivationSeq={1}
          onToggleWakeWord={onToggleWakeWord}
        />
      );
      expect(screen.getByRole('region', { name: 'Mini-HUD live transcript bubble' })).toBeTruthy();
      expect(setCompactOrbMode).toHaveBeenCalledWith(false);

      const wakeBtn = screen.getByRole('button', { name: 'Toggle Hey Tony wake word' });
      expect(wakeBtn.textContent).toContain('Hey Tony ON');
      fireEvent.click(wakeBtn);
      expect(onToggleWakeWord).toHaveBeenCalledTimes(1);

      // When idle with nothing active, it automatically returns to the Pixel Dock
      act(() => {
        vi.advanceTimersByTime(6600);
      });
      expect(screen.queryByRole('region', { name: 'Mini-HUD live transcript bubble' })).toBeNull();
      expect(setCompactOrbMode).toHaveBeenLastCalledWith(true);
    } finally {
      vi.useRealTimers();
      delete (window as unknown as { desktopAPI?: unknown }).desktopAPI;
    }
  });

  it('resets dock/box back to top-center when "x" key is pressed 2 times outside text inputs', () => {
    const resetHudPosition = vi.fn().mockResolvedValue({});
    const moveWindowBy = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(window, 'desktopAPI', {
      configurable: true,
      writable: true,
      value: {
        isDesktop: true,
        platform: 'linux',
        moveWindowBy,
        resetHudPosition,
      },
    });

    try {
      render(<MiniHudOverlay {...baseProps} />);

      // Pressing "x" once must not reset yet
      fireEvent.keyDown(window, { key: 'x' });
      expect(resetHudPosition).not.toHaveBeenCalled();

      // Typing "xx" inside the command input must NOT trigger reset
      const input = screen.getByLabelText('Mini-HUD command prompt');
      fireEvent.keyDown(input, { key: 'x' });
      fireEvent.keyDown(input, { key: 'x' });
      expect(resetHudPosition).not.toHaveBeenCalled();

      // Pressing "x" twice quickly outside inputs snaps back to top-center
      fireEvent.keyDown(window, { key: 'x' });
      fireEvent.keyDown(window, { key: 'x' });
      expect(resetHudPosition).toHaveBeenCalledTimes(1);
    } finally {
      delete (window as unknown as { desktopAPI?: unknown }).desktopAPI;
    }
  });

  it('renders file/folder delete permission prompt inside Mini-HUD and requires explicit click', () => {
    const onConfirmFileDelete = vi.fn();
    render(
      <MiniHudOverlay
        {...baseProps}
        pendingFileDelete={{
          deleteToken: 'tok-123',
          resolvedPath: '/home/user/Desktop/old.txt',
          targetKind: 'file',
          message: "Confirm permanent delete of file 'old.txt'.",
        }}
        onConfirmFileDelete={onConfirmFileDelete}
      />
    );

    expect(screen.getByText('DELETE PERMISSION')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Approve permanent delete' }));
    expect(onConfirmFileDelete).toHaveBeenCalledWith(true);

    fireEvent.click(screen.getByRole('button', { name: 'Cancel file delete' }));
    expect(onConfirmFileDelete).toHaveBeenCalledWith(false);
  });

  it('dynamically flips transcript box above/below and aligns left/center/right based on dock placement', () => {
    let placementCb: ((p: { vertical: 'below' | 'above'; horizontal: 'left' | 'center' | 'right' }) => void) | null = null;
    Object.defineProperty(window, 'desktopAPI', {
      configurable: true,
      writable: true,
      value: {
        isDesktop: true,
        platform: 'linux',
        onDockPlacementChanged: (cb: typeof placementCb) => {
          placementCb = cb;
          return () => {
            placementCb = null;
          };
        },
      },
    });

    try {
      const { container } = render(<MiniHudOverlay {...baseProps} />);
      const aside = container.querySelector('.mini-hud-floating-dock')!;
      expect(aside.classList.contains('is-place-below')).toBe(true);
      expect(aside.classList.contains('is-align-center')).toBe(true);

      // Dock first, transcript pill second when below
      expect(aside.children[0].classList.contains('mini-hud-pixel-anchor')).toBe(true);
      expect(aside.children[1].classList.contains('mini-hud-pill')).toBe(true);

      act(() => {
        placementCb?.({ vertical: 'above', horizontal: 'left' });
      });

      expect(aside.classList.contains('is-place-above')).toBe(true);
      expect(aside.classList.contains('is-align-left')).toBe(true);
      // Transcript pill flips above, dock stays anchored below
      expect(aside.children[0].classList.contains('mini-hud-pill')).toBe(true);
      expect(aside.children[1].classList.contains('mini-hud-pixel-anchor')).toBe(true);
    } finally {
      delete (window as unknown as { desktopAPI?: unknown }).desktopAPI;
    }
  });
});

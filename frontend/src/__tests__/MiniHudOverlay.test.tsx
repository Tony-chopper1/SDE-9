import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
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

  it('renders top-center Pixel Assistant Dock, speech-bubble drawer, live transcript, confidence badge, and 3 quick controls', () => {
    render(<MiniHudOverlay {...baseProps} recordingState="recording" />);

    expect(screen.getByRole('toolbar', { name: 'Pixel Assistant Dock' })).toBeTruthy();
    expect(screen.getByText('Listening...')).toBeTruthy();
    expect(screen.getByText('AcademiaAI // Emerald Vortex Mini-HUD')).toBeTruthy();
    expect(screen.getByText('Check dict.get on line 42 — KeyError fixed?')).toBeTruthy();
    expect(screen.getByText('96%')).toBeTruthy();

    expect(screen.getByRole('button', { name: /microphone/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /spoken voice replies/i })).toBeTruthy();
    expect(screen.getByRole('switch', { name: /Toggle Mini-HUD Screen Context \(currently OFF, Alt\+C\)/i })).toBeTruthy();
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

  it('collapses to compact dock-only mode and reopens drawer when expand button is clicked', () => {
    render(<MiniHudOverlay {...baseProps} />);

    const collapseBtn = screen.getByRole('button', { name: 'Collapse to dock only' });
    fireEvent.click(collapseBtn);

    expect(screen.queryByRole('region', { name: 'Mini-HUD live transcript bubble' })).toBeNull();
    expect(screen.getByRole('toolbar', { name: 'Pixel Assistant Dock' })).toBeTruthy();

    const expandDrawerBtn = screen.getByRole('button', { name: 'Expand Mini-HUD transcript bubble' });
    fireEvent.click(expandDrawerBtn);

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

  it('renders top-center Pixel Assistant Dock beacon, glassmorphic drawer, and live waveform ribbon', () => {
    const { container } = render(
      <MiniHudOverlay {...baseProps} recordingState="recording" micAmplitude={0.75} />
    );

    expect(container.querySelector('.mini-hud-floating-dock.is-top-center')).toBeTruthy();
    expect(container.querySelector('.pixel-assistant-dock.dock-state-recording')).toBeTruthy();
    expect(container.querySelector('.pixel-dock-beacon.state-recording')).toBeTruthy();
    expect(container.querySelector('.mini-hud-ribbon-wrap.is-live-wave')).toBeTruthy();
  });

  it('allows repositioning via Pixel Assistant Dock in Electron desktop mode without blocking quick buttons and syncs collapse height', () => {
    const moveWindowBy = vi.fn().mockResolvedValue(undefined);
    const setMiniHudExpanded = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(window, 'desktopAPI', {
      configurable: true,
      value: {
        isDesktop: true,
        getWindowState: vi.fn(),
        setWindowMode: vi.fn(),
        setMiniHudExpanded,
        minimizeWindow: vi.fn(),
        closeWindow: vi.fn(),
        moveWindowBy,
        onWindowModeChange: vi.fn(() => () => {}),
        onGlobalToggleCapture: vi.fn(() => () => {}),
      },
    });

    const { container } = render(<MiniHudOverlay {...baseProps} />);
    expect(setMiniHudExpanded).toHaveBeenCalledWith(true);

    const dockEl = container.querySelector('.pixel-assistant-dock')!;

    fireEvent(
      dockEl,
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

    const micBtn = container.querySelector('.pixel-dock-btn.dock-mic')!;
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

    fireEvent.click(screen.getByRole('button', { name: 'Collapse to dock only' }));
    expect(setMiniHudExpanded).toHaveBeenCalledWith(false);

    delete (window as unknown as { desktopAPI?: unknown }).desktopAPI;
  });

  it('supports top-center symmetric horizontal and downward dragging in browser mode', () => {
    const { container } = render(<MiniHudOverlay {...baseProps} />);
    const dockEl = container.querySelector('.pixel-assistant-dock')!;
    const floatingAside = container.querySelector('.mini-hud-floating-dock.is-top-center') as HTMLElement;

    fireEvent(
      dockEl,
      new MouseEvent('pointerdown', {
        bubbles: true,
        clientX: 200,
        clientY: 20,
      })
    );
    fireEvent(
      window,
      new MouseEvent('pointermove', {
        bubbles: true,
        clientX: 280,
        clientY: 65,
      })
    );
    fireEvent.pointerUp(window);

    expect(floatingAside.style.transform).toContain('translate3d(calc(-50% + 80px), 45px, 0)');
  });

  it('displays Screen Context ACTIVE indicator with active app, immediate disable, thinking state, issue/fix, Retry, and Clear', () => {
    const onToggleScreenContext = vi.fn();
    const onRetry = vi.fn();
    const onClear = vi.fn();

    const { rerender } = render(
      <MiniHudOverlay
        {...baseProps}
        isScreenContextEnabled={true}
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

    expect(screen.getByText('SCREEN CONTEXT ACTIVE')).toBeTruthy();
    expect(screen.getByText('Visual Studio Code')).toBeTruthy();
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
        activeAppName="Visual Studio Code"
        isSubmittingCommand={true}
      />
    );
    expect(screen.getByText(/Analyzing Visual Studio Code context/i)).toBeTruthy();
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
});

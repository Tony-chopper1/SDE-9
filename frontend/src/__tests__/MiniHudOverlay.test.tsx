import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { MiniHudOverlay } from '../components/MiniHudOverlay';
import { ApprovalRequest } from '../types/workflow';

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

  it('renders speech-bubble pill, live transcript, confidence badge, and 3 orbital satellites', () => {
    render(<MiniHudOverlay {...baseProps} recordingState="recording" />);

    expect(screen.getByText('Listening...')).toBeTruthy();
    expect(screen.getByText('AcademiaAI // Emerald Vortex Mini-HUD')).toBeTruthy();
    expect(screen.getByText('Check dict.get on line 42 — KeyError fixed?')).toBeTruthy();
    expect(screen.getByText('96%')).toBeTruthy();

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

  it('collapses to orb-only mode and reopens pill when orb core is clicked', () => {
    render(<MiniHudOverlay {...baseProps} />);

    const collapseBtn = screen.getByRole('button', { name: 'Minimize to orb only' });
    fireEvent.click(collapseBtn);

    expect(screen.queryByRole('region', { name: 'Mini-HUD live transcript bubble' })).toBeNull();

    const orbCoreBtn = screen.getByRole('button', { name: 'Open Mini-HUD transcript bubble' });
    fireEvent.click(orbCoreBtn);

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
});

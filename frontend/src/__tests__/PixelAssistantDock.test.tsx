import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { PixelAssistantDock } from '../components/PixelAssistantDock';

afterEach(() => {
  cleanup();
});

describe('PixelAssistantDock Component', () => {
  const baseProps = {
    dockState: 'idle' as const,
    statusHeadline: 'Standby',
    recordingState: 'idle' as const,
    micPermission: 'prompt' as const,
    micAmplitude: 0,
    voiceReplyEnabled: false,
    isSpeaking: false,
    ttsProvider: 'idle' as const,
    isScreenContextEnabled: false,
    activeAppName: null,
    hasReadableContent: true,
    isCollapsed: false,
    isMockMode: false,
    onToggleMic: vi.fn(),
    onToggleVoiceReply: vi.fn(),
    onStopSpeaking: vi.fn(),
    onToggleScreenContext: vi.fn(),
    onReadAloud: vi.fn(),
    onToggleCollapse: vi.fn(),
    onExpandToStudio: vi.fn(),
    onCloseHud: vi.fn(),
  };

  it('renders 3 primary controls (Mic, Speaker, Screen Reader) with Screen Context strictly OFF by default', () => {
    render(<PixelAssistantDock {...baseProps} />);

    expect(screen.getByRole('toolbar', { name: 'Pixel Assistant Dock' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Start microphone capture' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Enable spoken voice replies' })).toBeTruthy();

    const screenSwitch = screen.getByRole('switch', {
      name: 'Toggle Mini-HUD Screen Context (currently OFF, Alt+C)',
    });
    expect(screenSwitch.getAttribute('aria-checked')).toBe('false');

    const readAloudBtn = screen.getByRole('button', { name: 'Read latest reply aloud' });
    fireEvent.click(readAloudBtn);
    expect(baseProps.onReadAloud).toHaveBeenCalledTimes(1);
  });

  it('handles Mic, Speaker/Barge-In, Screen Context toggle, and Collapse callbacks', () => {
    const onToggleMic = vi.fn();
    const onToggleVoiceReply = vi.fn();
    const onStopSpeaking = vi.fn();
    const onToggleScreenContext = vi.fn();
    const onToggleCollapse = vi.fn();

    const { rerender } = render(
      <PixelAssistantDock
        {...baseProps}
        onToggleMic={onToggleMic}
        onToggleVoiceReply={onToggleVoiceReply}
        onStopSpeaking={onStopSpeaking}
        onToggleScreenContext={onToggleScreenContext}
        onToggleCollapse={onToggleCollapse}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Start microphone capture' }));
    expect(onToggleMic).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Enable spoken voice replies' }));
    expect(onToggleVoiceReply).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('switch'));
    expect(onToggleScreenContext).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Collapse to dock only' }));
    expect(onToggleCollapse).toHaveBeenCalledTimes(1);

    rerender(
      <PixelAssistantDock
        {...baseProps}
        voiceReplyEnabled={true}
        isSpeaking={true}
        ttsProvider="kokoro"
        onStopSpeaking={onStopSpeaking}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Interrupt assistant voice reply (Barge-In)' }));
    expect(onStopSpeaking).toHaveBeenCalledTimes(1);
  });
});

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { ContextSourcePanel } from '../components/ContextSourcePanel';

afterEach(() => {
  cleanup();
});

describe('ContextSourcePanel Component', () => {
  it('strictly defaults to Screen Context OFF and shows privacy-first notice', () => {
    const onToggle = vi.fn();
    render(
      <ContextSourcePanel
        isScreenContextEnabled={false}
        onToggleScreenContext={onToggle}
      />
    );

    const toggleBtn = screen.getByRole('switch');
    expect(toggleBtn.getAttribute('aria-checked')).toBe('false');

    expect(
      screen.getByText('Screen observation is disabled.')
    ).toBeTruthy();
    expect(
      screen.getByText(/No screen frames or application context are collected/i)
    ).toBeTruthy();

    fireEvent.click(toggleBtn);
    expect(onToggle).toHaveBeenCalledWith(true);
  });

  it('does not fabricate screen context outside the desktop runtime', () => {
    const onToggle = vi.fn();
    render(
      <ContextSourcePanel
        isScreenContextEnabled={true}
        onToggleScreenContext={onToggle}
      />
    );

    const toggleBtn = screen.getByRole('switch');
    expect(toggleBtn.getAttribute('aria-checked')).toBe('true');

    expect(screen.getByText('OBSERVATION UNAVAILABLE')).toBeTruthy();
    expect(screen.getByText(/No simulated screen data is used/i)).toBeTruthy();
    expect(screen.queryByText(/def handle_voice_query/i)).toBeNull();
    expect(screen.getByText(/Window unavailable/i)).toBeTruthy();
  });

  it('fails clearly when a live screen request has no desktop integration', async () => {
    render(
      <ContextSourcePanel
        isScreenContextEnabled={true}
        onToggleScreenContext={vi.fn()}
      />
    );

    const syncBtn = screen.getByRole('button', { name: 'Ask about current screen' });
    fireEvent.click(syncBtn);

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toMatch(/only in the GNOME Wayland desktop app/i);
    });
  });

  it('sends an explicit screen query through the live integration', async () => {
    const onSyncDesktopContext = vi.fn().mockResolvedValue(undefined);
    render(
      <ContextSourcePanel
        isScreenContextEnabled={true}
        onToggleScreenContext={vi.fn()}
        isDesktopRuntime={true}
        onSyncDesktopContext={onSyncDesktopContext}
      />
    );

    const syncBtn = screen.getByRole('button', { name: 'Ask about current screen' });
    fireEvent.click(syncBtn);

    await waitFor(() => {
      expect(onSyncDesktopContext).toHaveBeenCalledOnce();
      expect(screen.getByText(/Screen question sent with the latest authorized visual context/i)).toBeTruthy();
    });
  });

  it('renders only the latest sampled frame as a local preview', () => {
    render(
      <ContextSourcePanel
        isScreenContextEnabled={true}
        onToggleScreenContext={vi.fn()}
        isDesktopRuntime={true}
        latestPreview={{
          sequence: 2,
          capturedAt: 123,
          timestampNs: null,
          sourceIndex: 0,
          width: 640,
          height: 360,
          mimeType: 'image/jpeg',
          byteLength: 4,
          imageBase64: 'dGVzdA==',
        }}
      />
    );

    expect(
      screen.getByAltText('Latest authorized desktop observation preview').getAttribute('src')
    ).toContain('dGVzdA==');
    expect(screen.getByText(/Preview 640x360/)).toBeTruthy();
  });

  it('surfaces errors from the live observation request', async () => {
    render(
      <ContextSourcePanel
        isScreenContextEnabled={true}
        onToggleScreenContext={vi.fn()}
        isDesktopRuntime={true}
        onSyncDesktopContext={vi.fn().mockRejectedValue(new Error('Analysis failed.'))}
      />
    );

    const syncBtn = screen.getByRole('button', { name: 'Ask about current screen' });
    fireEvent.click(syncBtn);

    await waitFor(() => {
      const alert = screen.getByRole('alert');
      expect(alert.textContent).toContain('Analysis failed.');
    });
  });
});

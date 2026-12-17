import { describe, it, expect, vi, afterEach } from 'vitest';
import { WaylandVisualCaptureClient, type VisualCaptureEvent } from '../../desktop/waylandVisualCapture';

describe('Cross-platform VisualCaptureClient fallback', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('captures frames using desktopCapturer fallback on Windows/macOS/X11 when Wayland is inactive', async () => {
    const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02, 0xff, 0xd9]);
    const desktopCapturer = {
      getSources: vi.fn().mockResolvedValue([
        {
          id: 'screen:0:0',
          name: 'Entire screen',
          thumbnail: {
            isEmpty: () => false,
            getSize: () => ({ width: 1280, height: 720 }),
            toJPEG: () => fakeJpeg,
          },
        },
      ]),
    };

    const client = new WaylandVisualCaptureClient({ desktopCapturer });
    vi.spyOn(client, 'isWaylandPlatform').mockReturnValue(false);

    expect(client.isSupportedPlatform()).toBe(true);

    const events: VisualCaptureEvent[] = [];
    client.onEvent((event) => events.push(event));

    await client.start({ captureFps: 2, previewFps: 1, maxWidth: 1280, maxHeight: 720 });
    await client.pause();
    await client.stop();
    client.dispose();

    expect(events.some((e) => e.type === 'status' && e.state === 'STREAMING')).toBe(true);
    const frameEvent = events.find((e) => e.type === 'frame');
    expect(frameEvent).toBeDefined();
    if (frameEvent && frameEvent.type === 'frame') {
      expect(frameEvent.frame.mimeType).toBe('image/jpeg');
      expect(frameEvent.frame.width).toBe(1280);
      expect(frameEvent.frame.height).toBe(720);
      expect(frameEvent.frame.byteLength).toBe(fakeJpeg.length);
    }
    expect(events.some((e) => e.type === 'status' && e.state === 'PAUSED')).toBe(true);
    expect(events.some((e) => e.type === 'status' && e.state === 'IDLE')).toBe(true);
  });
});

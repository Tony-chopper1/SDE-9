import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VisualCaptureEvent } from '../types/desktop';
import { useLiveScreenShare } from '../hooks/useLiveScreenShare';

describe('useLiveScreenShare', () => {
  const desktopApiDescriptor = Object.getOwnPropertyDescriptor(window, 'desktopAPI');
  let emitEvent: ((event: VisualCaptureEvent) => void) | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => ({
      drawImage: vi.fn(),
      getImageData: vi.fn(() => ({ data: new Uint8ClampedArray(64 * 36 * 4) })),
    }) as never);
    vi.stubGlobal('Image', class {
      onload?: () => void;
      onerror?: () => void;
      set src(_value: string) {
        this.onload?.();
      }
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    if (desktopApiDescriptor) {
      Object.defineProperty(window, 'desktopAPI', desktopApiDescriptor);
    } else {
      delete (window as Window & { desktopAPI?: unknown }).desktopAPI;
    }
    emitEvent = undefined;
  });

  function installDesktopApi(overrides: Record<string, unknown> = {}) {
    const api = {
      startVisualObservation: vi.fn().mockResolvedValue({ accepted: true }),
      stopVisualObservation: vi.fn().mockResolvedValue({ stopped: true }),
      pauseVisualObservation: vi.fn().mockResolvedValue({ paused: true }),
      resumeVisualObservation: vi.fn().mockResolvedValue({ resumed: true }),
      selectVisualObservationSource: vi.fn().mockResolvedValue({ selected: true }),
      getActiveExternalWindow: vi.fn().mockResolvedValue({
        available: true,
        appName: 'Code',
        processName: 'code',
        windowTitle: 'main.ts',
        appType: 'ide',
      }),
      onVisualPerceptionEvent: vi.fn((callback: (event: VisualCaptureEvent) => void) => {
        emitEvent = callback;
        return vi.fn();
      }),
      ...overrides,
    };
    Object.defineProperty(window, 'desktopAPI', { configurable: true, value: api });
    return api;
  }

  it('starts on explicit enable and tears down the stream when disabled', async () => {
    const api = installDesktopApi();
    const { result, rerender } = renderHook(
      ({ enabled }) => useLiveScreenShare({ enabled }),
      { initialProps: { enabled: true } }
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(api.startVisualObservation).toHaveBeenCalledWith({
      captureFps: 2,
      previewFps: 1,
      maxWidth: 1280,
      maxHeight: 720,
    });
    expect(result.current.screenShareStatus).toBe('connecting');

    act(() => emitEvent?.({ type: 'status', state: 'STREAMING', captureFps: 5 }));
    expect(result.current.screenShareStatus).toBe('streaming');

    rerender({ enabled: false });
    expect(result.current.screenShareStatus).toBe('off');
    expect(result.current.captureCurrentFrameBase64()).toBeNull();
    expect(api.stopVisualObservation).toHaveBeenCalled();
  });

  it('publishes the latest valid frame and active application from portal events', async () => {
    installDesktopApi();
    const onContextSnapshot = vi.fn();
    const { result } = renderHook(() => useLiveScreenShare({
      enabled: true,
      onContextSnapshot,
    }));

    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      emitEvent?.({
        type: 'status',
        state: 'STREAMING',
        captureFps: 5,
        availableSources: [{
          nodeId: 7,
          width: 1920,
          height: 1080,
          sourceType: 1,
          position: [0, 0],
        }],
        selectedSource: {
          nodeId: 7,
          width: 1920,
          height: 1080,
          sourceType: 1,
          position: [0, 0],
        },
      });
      await Promise.resolve();
    });
    act(() => emitEvent?.({
      type: 'frame',
      frame: {
        sequence: 1,
        capturedAt: 456,
        timestampNs: 123,
        sourceIndex: 0,
        width: 1280,
        height: 720,
        mimeType: 'image/jpeg',
        byteLength: 10,
        imageBase64: 'ZmFrZQ==',
      },
    }));

    expect(result.current.captureCurrentFrameBase64()).toMatchObject({
      base64: 'ZmFrZQ==',
      width: 1280,
      height: 720,
      capturedAt: 456,
    });
    expect(result.current.lastFrameAt).toBe(456);
    expect(result.current.availableSources).toHaveLength(1);
    expect(onContextSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({ appName: 'Code' })
    );
  });

  it('surfaces portal and stream errors without falling back to browser capture', async () => {
    const api = installDesktopApi();
    const { result } = renderHook(() => useLiveScreenShare({ enabled: true }));
    await act(async () => {
      await Promise.resolve();
    });

    act(() => emitEvent?.({ type: 'status', state: 'ERROR', error: 'Authorization denied.' }));
    expect(result.current.screenShareStatus).toBe('error');
    expect(result.current.screenShareError).toBe('Authorization denied.');
    expect(api.startVisualObservation).toHaveBeenCalledTimes(1);
  });
});

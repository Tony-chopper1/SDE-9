import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, cleanup } from '@testing-library/react';
import { useSpeechBargeIn } from '../hooks/useSpeechBargeIn';

describe('useSpeechBargeIn', () => {
  const originalMediaDevices = navigator.mediaDevices;
  const originalAudioContext = window.AudioContext;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: originalMediaDevices,
    });
    window.AudioContext = originalAudioContext;
  });

  it('triggers onInterrupt when sustained voice RMS occurs during playback', async () => {
    const trackStop = vi.fn();
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn().mockResolvedValue({
          getTracks: () => [{ stop: trackStop }],
        }),
      },
    });

    class MockAnalyser {
      fftSize = 256;
      getByteTimeDomainData(buf: Uint8Array) {
        buf.fill(160); // Strong sustained deviation (~0.25 RMS)
      }
    }

    class MockAudioContext {
      createMediaStreamSource() {
        return { connect: vi.fn() };
      }
      createAnalyser() {
        return new MockAnalyser();
      }
      close() {
        return Promise.resolve();
      }
    }

    window.AudioContext = MockAudioContext as unknown as typeof AudioContext;

    const onInterrupt = vi.fn();
    renderHook(() =>
      useSpeechBargeIn({
        enabled: true,
        onInterrupt,
        settleGraceMs: 200,
        rmsThreshold: 0.045,
        consecutiveFrames: 3,
      })
    );

    await vi.advanceTimersByTimeAsync(360);
    expect(onInterrupt).toHaveBeenCalledTimes(1);
    expect(trackStop).toHaveBeenCalledTimes(1);
  });

  it('does not monitor microphone when disabled', () => {
    const getUserMedia = vi.fn();
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia },
    });

    renderHook(() =>
      useSpeechBargeIn({
        enabled: false,
        onInterrupt: vi.fn(),
      })
    );

    expect(getUserMedia).not.toHaveBeenCalled();
  });
});

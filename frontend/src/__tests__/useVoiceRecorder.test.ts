import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useVoiceRecorder } from '../hooks/useVoiceRecorder';
import {
  ISpeechRecognition,
  SpeechRecognitionEvent,
  SpeechRecognitionErrorEvent,
} from '../types/speech';

describe('useVoiceRecorder hook', () => {
  let createdRecognition: MockRecognition | null = null;
  let createdMediaRecorder: MockMediaRecorder | null = null;

  class MockMediaRecorder {
    state: string = 'inactive';
    start = vi.fn(() => {
      this.state = 'recording';
    });
    pause = vi.fn(() => {
      this.state = 'paused';
    });
    resume = vi.fn(() => {
      this.state = 'recording';
    });
    stop = vi.fn(() => {
      this.state = 'inactive';
      this.onstop?.(new Event('stop'));
    });
    ondataavailable: ((event: BlobEvent) => void) | null = null;
    onstop: ((event: Event) => void) | null = null;

    constructor() {
      createdMediaRecorder = this;
    }
  }

  class MockRecognition implements ISpeechRecognition {
    lang = 'en-US';
    continuous = true;
    interimResults = true;
    onresult: ((event: SpeechRecognitionEvent) => void) | null = null;
    onerror: ((event: SpeechRecognitionErrorEvent) => void) | null = null;
    onend: (() => void) | null = null;

    start = vi.fn();
    stop = vi.fn(() => {
      this.onend?.();
    });
    abort = vi.fn();

    constructor() {
      createdRecognition = this;
    }

    addEventListener = vi.fn();
    removeEventListener = vi.fn();
    dispatchEvent = vi.fn().mockReturnValue(true);
  }

  beforeEach(() => {
    createdRecognition = null;
    createdMediaRecorder = null;
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn().mockResolvedValue({
          getTracks: () => [{ stop: vi.fn() }],
        }),
      },
    });

    vi.stubGlobal('SpeechRecognition', MockRecognition);
    vi.stubGlobal('MediaRecorder', MockMediaRecorder);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('accumulates speech recognition interim and final results', async () => {
    const onSessionComplete = vi.fn();
    const { result } = renderHook(() => useVoiceRecorder({ onSessionComplete }));

    await act(async () => {
      await result.current.startRecording();
    });

    expect(result.current.isRecording).toBe(true);
    expect(createdRecognition).toBeTruthy();

    // Simulate recognition onresult
    act(() => {
      if (createdRecognition?.onresult) {
        const mockEvent = {
          resultIndex: 0,
          results: [
            {
              isFinal: true,
              length: 1,
              0: { transcript: 'First final phrase.', confidence: 0.99 },
            },
          ],
        } as unknown as SpeechRecognitionEvent;
        createdRecognition.onresult(mockEvent);
      }
    });

    expect(result.current.liveTranscript).toBe('First final phrase.');

    // Stop recording and verify onSessionComplete callback
    act(() => {
      result.current.stopRecording();
    });

    expect(result.current.isRecording).toBe(false);
    expect(onSessionComplete).toHaveBeenCalledWith('First final phrase.');
  });

  it('handles speech recognition error event', async () => {
    const { result } = renderHook(() => useVoiceRecorder());

    await act(async () => {
      await result.current.startRecording();
    });

    act(() => {
      if (createdRecognition?.onerror) {
        const mockErr = {
          error: 'not-allowed',
        } as SpeechRecognitionErrorEvent;
        createdRecognition.onerror(mockErr);
      }
    });

    expect(result.current.errorMessage).toContain('Microphone permission was denied');
    expect(result.current.micPermission).toBe('denied');
  });

  it('handles missing getUserMedia support gracefully and sets permission to unsupported', async () => {
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: null,
    });

    const { result } = renderHook(() => useVoiceRecorder());

    expect(result.current.micPermission).toBe('unsupported');

    await act(async () => {
      await result.current.startRecording();
    });

    expect(result.current.isRecording).toBe(false);
    expect(result.current.errorMessage).toContain('Microphone access is not supported');
    expect(result.current.micPermission).toBe('unsupported');
  });

  it('initializes micPermission as prompt and transitions to granted upon successful getUserMedia', async () => {
    const { result } = renderHook(() => useVoiceRecorder());

    // Initially prompt (or fallback when permissions API not configured)
    expect(result.current.micPermission).toBe('prompt');

    await act(async () => {
      await result.current.startRecording();
    });

    expect(result.current.micPermission).toBe('granted');
  });

  it('transitions micPermission to denied when getUserMedia rejects with NotAllowedError', async () => {
    const deniedErr = new Error('Permission denied');
    deniedErr.name = 'NotAllowedError';

    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn().mockRejectedValue(deniedErr),
      },
    });

    const { result } = renderHook(() => useVoiceRecorder());

    await act(async () => {
      await result.current.startRecording();
    });

    expect(result.current.micPermission).toBe('denied');
    expect(result.current.errorMessage).toContain('Microphone permission was denied');
  });

  it('queries Permissions API when available and responds to permission changes', async () => {
    let changeListener: (() => void) | null = null;
    const fakeStatus = {
      state: 'prompt' as PermissionState,
      set onchange(fn: (() => void) | null) {
        changeListener = fn;
      },
      get onchange(): (() => void) | null {
        return changeListener;
      },
    };

    Object.defineProperty(navigator, 'permissions', {
      configurable: true,
      value: {
        query: vi.fn().mockResolvedValue(fakeStatus),
      },
    });

    const { result } = renderHook(() => useVoiceRecorder());

    // Wait for promise tick
    await act(async () => {
      await Promise.resolve();
    });

    expect(result.current.micPermission).toBe('prompt');

    // Simulate permission grant in browser
    act(() => {
      fakeStatus.state = 'granted';
      if (changeListener) {
        changeListener();
      }
    });

    expect(result.current.micPermission).toBe('granted');

    // Simulate permission denial in browser
    act(() => {
      fakeStatus.state = 'denied';
      if (changeListener) {
        changeListener();
      }
    });

    expect(result.current.micPermission).toBe('denied');
  });

  it('falls back to prompt when Permissions API query throws or is not supported', async () => {
    Object.defineProperty(navigator, 'permissions', {
      configurable: true,
      value: {
        query: vi.fn().mockRejectedValue(new Error('Query error')),
      },
    });

    const { result } = renderHook(() => useVoiceRecorder());

    await act(async () => {
      await Promise.resolve();
    });

    expect(result.current.micPermission).toBe('prompt');
  });

  it('handles pause and resume of voice recording correctly', async () => {
    const { result } = renderHook(() => useVoiceRecorder());

    await act(async () => {
      await result.current.startRecording();
    });

    expect(result.current.recordingState).toBe('recording');
    expect(result.current.isPaused).toBe(false);
    expect(result.current.isRecording).toBe(true);
    expect(createdMediaRecorder?.state).toBe('recording');

    // Pause recording
    act(() => {
      result.current.pauseRecording();
    });

    expect(result.current.recordingState).toBe('paused');
    expect(result.current.isPaused).toBe(true);
    expect(result.current.isRecording).toBe(true);
    expect(createdMediaRecorder?.pause).toHaveBeenCalled();

    // Resume recording
    act(() => {
      result.current.resumeRecording();
    });

    expect(result.current.recordingState).toBe('recording');
    expect(result.current.isPaused).toBe(false);
    expect(createdMediaRecorder?.resume).toHaveBeenCalled();

    // Stop recording
    act(() => {
      result.current.stopRecording();
    });

    expect(result.current.recordingState).toBe('idle');
    expect(result.current.isRecording).toBe(false);
  });

  it('tracks interim revisions without changing the active segment ID', async () => {
    const segmentUpdates: unknown[] = [];
    const { result } = renderHook(() =>
      useVoiceRecorder({
        onSegmentUpdate: (seg) => segmentUpdates.push({ ...seg }),
      })
    );

    await act(async () => {
      await result.current.startRecording();
    });

    // 1st interim result
    act(() => {
      if (createdRecognition?.onresult) {
        createdRecognition.onresult({
          resultIndex: 0,
          results: [
            {
              isFinal: false,
              length: 1,
              0: { transcript: 'Interim step one', confidence: 0.88 },
            },
          ],
        } as unknown as SpeechRecognitionEvent);
      }
    });

    expect(result.current.liveRevision).toBe(1);
    expect(result.current.currentSegment?.revision).toBe(1);
    expect(result.current.currentSegment?.is_final).toBe(false);
    const activeSegmentId = result.current.currentSegment?.id;
    expect(activeSegmentId).toBeTruthy();

    // 2nd interim refinement (same utterance)
    act(() => {
      if (createdRecognition?.onresult) {
        createdRecognition.onresult({
          resultIndex: 0,
          results: [
            {
              isFinal: false,
              length: 1,
              0: { transcript: 'Interim step one refined', confidence: 0.91 },
            },
          ],
        } as unknown as SpeechRecognitionEvent);
      }
    });

    expect(result.current.liveRevision).toBe(2);
    expect(result.current.currentSegment?.revision).toBe(2);
    // Segment ID should NOT change across revisions of same segment!
    expect(result.current.currentSegment?.id).toBe(activeSegmentId);

    // Final result
    act(() => {
      if (createdRecognition?.onresult) {
        createdRecognition.onresult({
          resultIndex: 0,
          results: [
            {
              isFinal: true,
              length: 1,
              0: { transcript: 'Interim step one completed.', confidence: 0.97 },
            },
          ],
        } as unknown as SpeechRecognitionEvent);
      }
    });

    expect(result.current.currentSegment?.is_final).toBe(true);
    expect(result.current.currentSegment?.id).toBe(activeSegmentId);
  });

  it('preserves transcripts across pause and resume without text loss or duplicate segments', async () => {
    const onSessionComplete = vi.fn();
    const { result } = renderHook(() => useVoiceRecorder({ onSessionComplete }));

    await act(async () => {
      await result.current.startRecording();
    });

    // Speak first sentence
    act(() => {
      if (createdRecognition?.onresult) {
        createdRecognition.onresult({
          resultIndex: 0,
          results: [
            {
              isFinal: true,
              length: 1,
              0: { transcript: 'First sentence before pause.', confidence: 0.98 },
            },
          ],
        } as unknown as SpeechRecognitionEvent);
      }
    });

    expect(result.current.liveTranscript).toBe('First sentence before pause.');

    // Pause recording
    act(() => {
      result.current.pauseRecording();
    });
    expect(result.current.recordingState).toBe('paused');

    // Resume recording
    act(() => {
      result.current.resumeRecording();
    });
    expect(result.current.recordingState).toBe('recording');

    // Speak second sentence after resume
    act(() => {
      if (createdRecognition?.onresult) {
        createdRecognition.onresult({
          resultIndex: 0,
          results: [
            {
              isFinal: true,
              length: 1,
              0: { transcript: 'Second sentence after resume.', confidence: 0.96 },
            },
          ],
        } as unknown as SpeechRecognitionEvent);
      }
    });

    expect(result.current.liveTranscript).toBe(
      'First sentence before pause. Second sentence after resume.'
    );

    // Stop recording
    act(() => {
      result.current.stopRecording();
    });

    expect(onSessionComplete).toHaveBeenCalledWith(
      'First sentence before pause. Second sentence after resume.'
    );
  });

  it('captures MediaRecorder audio chunks for Electron backend STT when SpeechRecognition is absent', async () => {
    vi.stubGlobal('SpeechRecognition', undefined);
    vi.stubGlobal('webkitSpeechRecognition', undefined);
    const onAudioCaptured = vi.fn();

    const { result } = renderHook(() => useVoiceRecorder({ onAudioCaptured }));

    await act(async () => {
      await result.current.startRecording();
    });

    // No noisy unsupported error banner when MediaRecorder fallback + STT callback is configured
    expect(result.current.errorMessage).toBe('');
    expect(result.current.isRecording).toBe(true);

    act(() => {
      createdMediaRecorder?.ondataavailable?.({
        data: new Blob(['pcm-frame-bytes'], { type: 'audio/webm' }),
      } as unknown as BlobEvent);
    });

    act(() => {
      result.current.stopRecording();
    });

    expect(onAudioCaptured).toHaveBeenCalledTimes(1);
    const [blob, mimeType] = onAudioCaptured.mock.calls[0];
    expect(blob).toBeInstanceOf(Blob);
    expect(mimeType).toContain('audio/');
  });

  it('prefers MediaRecorder backend STT in Electron desktop mode even when webkitSpeechRecognition exists', async () => {
    class FailingWebkitRecognition extends MockRecognition {
      start = vi.fn(() => {
        this.onerror?.({ error: 'network' } as SpeechRecognitionErrorEvent);
      });
    }

    vi.stubGlobal('SpeechRecognition', undefined);
    vi.stubGlobal('webkitSpeechRecognition', FailingWebkitRecognition);
    (window as unknown as { desktopAPI?: { isDesktop: boolean } }).desktopAPI = {
      isDesktop: true,
    };

    try {
      const onAudioCaptured = vi.fn().mockResolvedValue(undefined);
      const { result } = renderHook(() => useVoiceRecorder({ onAudioCaptured }));

      await act(async () => {
        await result.current.startRecording();
      });

      // Browser Web Speech must NOT be started in Electron when MediaRecorder + onAudioCaptured exist
      expect(createdRecognition).toBeNull();
      expect(result.current.errorMessage).toBe('');
      expect(result.current.isRecording).toBe(true);
      expect(createdMediaRecorder?.start).toHaveBeenCalledWith(1000);

      act(() => {
        createdMediaRecorder?.ondataavailable?.({
          data: new Blob(['chunk-1-'], { type: 'audio/webm' }),
        } as unknown as BlobEvent);
        createdMediaRecorder?.ondataavailable?.({
          data: new Blob(['chunk-2'], { type: 'audio/webm' }),
        } as unknown as BlobEvent);
      });

      // Chunks accumulate during recording and only upload once as a single complete Blob on stop
      expect(onAudioCaptured).not.toHaveBeenCalled();

      await act(async () => {
        await result.current.stopRecording();
      });

      expect(onAudioCaptured).toHaveBeenCalledTimes(1);
      const [combinedBlob] = onAudioCaptured.mock.calls[0];
      expect(combinedBlob.size).toBe('chunk-1-chunk-2'.length);
      expect(result.current.errorMessage).toBe('');
      expect(result.current.isRecording).toBe(false);
    } finally {
      delete (window as unknown as { desktopAPI?: unknown }).desktopAPI;
    }
  });

  it('shows visible error feedback when zero audio chunks are captured in Electron mode', async () => {
    vi.stubGlobal('SpeechRecognition', undefined);
    vi.stubGlobal('webkitSpeechRecognition', undefined);
    (window as unknown as { desktopAPI?: { isDesktop: boolean } }).desktopAPI = {
      isDesktop: true,
    };

    try {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const onAudioCaptured = vi.fn().mockResolvedValue(undefined);
      const { result } = renderHook(() => useVoiceRecorder({ onAudioCaptured }));

      await act(async () => {
        await result.current.startRecording();
      });

      await act(async () => {
        await result.current.stopRecording();
      });

      expect(onAudioCaptured).not.toHaveBeenCalled();
      expect(result.current.errorMessage).toContain('No audio was captured from the microphone');
      expect(warnSpy).toHaveBeenCalled();
    } finally {
      delete (window as unknown as { desktopAPI?: unknown }).desktopAPI;
    }
  });

  it('handles unexpected inactive MediaRecorder state on stop without silently skipping buffered audio', async () => {
    vi.stubGlobal('SpeechRecognition', undefined);
    vi.stubGlobal('webkitSpeechRecognition', undefined);
    (window as unknown as { desktopAPI?: { isDesktop: boolean } }).desktopAPI = {
      isDesktop: true,
    };

    try {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const onAudioCaptured = vi.fn().mockResolvedValue(undefined);
      const { result } = renderHook(() => useVoiceRecorder({ onAudioCaptured }));

      // Case 1: Unexpectedly inactive WITH buffered chunks -> must still upload
      await act(async () => {
        await result.current.startRecording();
      });
      act(() => {
        createdMediaRecorder?.ondataavailable?.({
          data: new Blob(['buffered-audio'], { type: 'audio/webm' }),
        } as unknown as BlobEvent);
        if (createdMediaRecorder) {
          createdMediaRecorder.state = 'inactive';
        }
      });
      await act(async () => {
        await result.current.stopRecording();
      });
      expect(onAudioCaptured).toHaveBeenCalledTimes(1);
      expect(result.current.errorMessage).toBe('');

      // Case 2: Unexpectedly inactive with NO buffered chunks -> visible error feedback
      await act(async () => {
        await result.current.startRecording();
      });
      act(() => {
        if (createdMediaRecorder) {
          createdMediaRecorder.state = 'inactive';
        }
      });
      await act(async () => {
        await result.current.stopRecording();
      });
      expect(result.current.errorMessage).toContain('Audio recorder stopped unexpectedly');
      expect(warnSpy).toHaveBeenCalled();
    } finally {
      delete (window as unknown as { desktopAPI?: unknown }).desktopAPI;
    }
  });

  it('uploads complete audio after Pause -> Resume -> Stop in Electron desktop mode', async () => {
    vi.stubGlobal('SpeechRecognition', undefined);
    vi.stubGlobal('webkitSpeechRecognition', undefined);
    (window as unknown as { desktopAPI?: { isDesktop: boolean } }).desktopAPI = {
      isDesktop: true,
    };

    try {
      const onAudioCaptured = vi.fn().mockResolvedValue(undefined);
      const { result } = renderHook(() => useVoiceRecorder({ onAudioCaptured }));

      await act(async () => {
        await result.current.startRecording();
      });

      act(() => {
        createdMediaRecorder?.ondataavailable?.({
          data: new Blob(['part1-'], { type: 'audio/webm' }),
        } as unknown as BlobEvent);
        result.current.pauseRecording();
      });
      expect(result.current.isPaused).toBe(true);

      act(() => {
        result.current.resumeRecording();
        createdMediaRecorder?.ondataavailable?.({
          data: new Blob(['part2'], { type: 'audio/webm' }),
        } as unknown as BlobEvent);
      });
      expect(result.current.isPaused).toBe(false);

      await act(async () => {
        await result.current.stopRecording();
      });

      expect(onAudioCaptured).toHaveBeenCalledTimes(1);
      expect(onAudioCaptured.mock.calls[0][0].size).toBe('part1-part2'.length);
    } finally {
      delete (window as unknown as { desktopAPI?: unknown }).desktopAPI;
    }
  });

  it('awaits async onAudioCaptured completion before resolving stopRecording', async () => {
    vi.stubGlobal('SpeechRecognition', undefined);
    vi.stubGlobal('webkitSpeechRecognition', undefined);

    let resolveUpload!: () => void;
    const uploadPromise = new Promise<void>((resolve) => {
      resolveUpload = resolve;
    });
    const onAudioCaptured = vi.fn().mockReturnValue(uploadPromise);

    const { result } = renderHook(() => useVoiceRecorder({ onAudioCaptured }));

    await act(async () => {
      await result.current.startRecording();
    });

    act(() => {
      createdMediaRecorder?.ondataavailable?.({
        data: new Blob(['recorded-bytes'], { type: 'audio/webm' }),
      } as unknown as BlobEvent);
    });

    let stopSettled = false;
    let stopPromise: Promise<void> | undefined;
    act(() => {
      stopPromise = result.current.stopRecording();
      void stopPromise?.then(() => {
        stopSettled = true;
      });
    });

    expect(stopPromise).toBeInstanceOf(Promise);
    expect(onAudioCaptured).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    expect(stopSettled).toBe(false);

    await act(async () => {
      resolveUpload();
      await stopPromise;
    });

    expect(stopSettled).toBe(true);
  });

  it('preserves browser SpeechRecognition when not running in Electron desktop mode', async () => {
    delete (window as unknown as { desktopAPI?: unknown }).desktopAPI;
    const onAudioCaptured = vi.fn();

    const { result } = renderHook(() => useVoiceRecorder({ onAudioCaptured }));

    await act(async () => {
      await result.current.startRecording();
    });

    expect(createdRecognition).toBeTruthy();
    expect(createdRecognition?.start).toHaveBeenCalledTimes(1);

    act(() => {
      result.current.stopRecording();
    });
  });
});

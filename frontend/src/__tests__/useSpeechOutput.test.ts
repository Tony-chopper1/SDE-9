import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useSpeechOutput } from '../hooks/useSpeechOutput';
import { TypedVoicebotClient } from '../api_client';

describe('useSpeechOutput hook (Neural TTS & Browser Fallback)', () => {
  const originalCreateObjectUrl = URL.createObjectURL;
  const originalRevokeObjectUrl = URL.revokeObjectURL;

  beforeEach(() => {
    URL.createObjectURL = vi.fn(() => 'blob:mock-tts-wav');
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    URL.createObjectURL = originalCreateObjectUrl;
    URL.revokeObjectURL = originalRevokeObjectUrl;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('plays Kokoro WAV audio from /api/v1/tts/synthesize and revokes blob URL on end/barge-in', async () => {
    const createdAudios: MockAudio[] = [];

    class MockAudio {
      onended: (() => void) | null = null;
      onerror: (() => void) | null = null;
      src: string;
      play = vi.fn().mockResolvedValue(undefined);
      pause = vi.fn();
      constructor(src: string) {
        this.src = src;
        createdAudios.push(this);
      }
    }
    vi.stubGlobal('Audio', MockAudio);

    const client = new TypedVoicebotClient();
    vi.spyOn(client, 'synthesizeSpeech').mockResolvedValueOnce({
      audioBlob: new Blob(['RIFFwav'], { type: 'audio/wav' }),
      provider: 'kokoro',
      voice: 'af_sky+af_bella',
    });

    const { result } = renderHook(() =>
      useSpeechOutput({ voiceReplyEnabled: true, client })
    );

    await act(async () => {
      await result.current.speakText('Hello from Kokoro');
    });

    const audioInstance = createdAudios[0];
    expect(result.current.ttsProvider).toBe('kokoro');
    expect(result.current.isSpeaking).toBe(true);
    expect(audioInstance?.play).toHaveBeenCalledTimes(1);

    act(() => {
      audioInstance?.onended?.();
    });
    expect(result.current.isSpeaking).toBe(false);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:mock-tts-wav');
  });

  it('falls back to window.speechSynthesis when backend returns mock WAV or errors', async () => {
    const speakSpy = vi.fn();
    const cancelSpy = vi.fn();
    class MockUtterance {
      text: string;
      rate = 1;
      onstart: (() => void) | null = null;
      onend: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(text: string) {
        this.text = text;
      }
    }
    vi.stubGlobal('SpeechSynthesisUtterance', MockUtterance);
    Object.defineProperty(window, 'speechSynthesis', {
      configurable: true,
      value: { speak: speakSpy, cancel: cancelSpy },
    });

    const client = new TypedVoicebotClient();
    vi.spyOn(client, 'synthesizeSpeech').mockRejectedValueOnce(new Error('HTTP 503'));

    const { result } = renderHook(() =>
      useSpeechOutput({ voiceReplyEnabled: false, client })
    );

    // Ignored when voiceReplyEnabled is false and force is not set
    await act(async () => {
      await result.current.speakText('Ignored');
    });
    expect(speakSpy).not.toHaveBeenCalled();

    // Force read-aloud falls back to browser speechSynthesis cleanly
    await act(async () => {
      await result.current.speakText('Read aloud test', { force: true });
    });
    expect(result.current.ttsProvider).toBe('webspeech');
    expect(speakSpy).toHaveBeenCalledTimes(1);

    act(() => {
      result.current.stopSpeaking();
    });
    expect(cancelSpy).toHaveBeenCalled();
    expect(result.current.isSpeaking).toBe(false);
  });
});

import { useCallback, useEffect, useRef, useState } from 'react';
import { TypedVoicebotClient } from '../api_client';

export type TTSProviderKind = 'idle' | 'kokoro' | 'mock' | 'webspeech';

export interface UseSpeechOutputOptions {
  voiceReplyEnabled: boolean;
  voice?: string;
  speed?: number;
  client?: TypedVoicebotClient;
}

export function useSpeechOutput(options: UseSpeechOutputOptions) {
  const { voiceReplyEnabled, voice, speed, client } = options;
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [ttsProvider, setTtsProvider] = useState<TTSProviderKind>('idle');

  const abortControllerRef = useRef<AbortController | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const objectUrlRef = useRef<string | null>(null);
  const requestSeqRef = useRef(0);

  const cleanupAudioElement = useCallback(() => {
    if (audioRef.current) {
      try {
        audioRef.current.onended = null;
        audioRef.current.onerror = null;
        audioRef.current.pause();
        audioRef.current.src = '';
      } catch {
        // Ignore audio element teardown errors
      }
      audioRef.current = null;
    }
    if (objectUrlRef.current && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      try {
        URL.revokeObjectURL(objectUrlRef.current);
      } catch {
        // Ignore URL revoke failures
      }
      objectUrlRef.current = null;
    }
  }, []);

  const cancelBrowserSpeech = useCallback(() => {
    if (typeof window !== 'undefined' && 'speechSynthesis' in window && window.speechSynthesis) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // Ignore speechSynthesis cancel failures
      }
    }
  }, []);

  const stopSpeaking = useCallback(() => {
    requestSeqRef.current += 1;
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    cleanupAudioElement();
    cancelBrowserSpeech();
    setIsSpeaking(false);
  }, [cancelBrowserSpeech, cleanupAudioElement]);

  const speakWithBrowserFallback = useCallback(
    (cleanText: string, seq: number): boolean => {
      if (
        typeof window === 'undefined' ||
        !('speechSynthesis' in window) ||
        !window.speechSynthesis ||
        typeof SpeechSynthesisUtterance === 'undefined'
      ) {
        if (requestSeqRef.current === seq) {
          setIsSpeaking(false);
        }
        return false;
      }

      try {
        cancelBrowserSpeech();
        const utterance = new SpeechSynthesisUtterance(cleanText);
        if (typeof speed === 'number' && Number.isFinite(speed)) {
          utterance.rate = Math.max(0.5, Math.min(2.0, speed));
        }
        utterance.onstart = () => {
          if (requestSeqRef.current === seq) {
            setTtsProvider('webspeech');
            setIsSpeaking(true);
          }
        };
        utterance.onend = () => {
          if (requestSeqRef.current === seq) {
            setIsSpeaking(false);
          }
        };
        utterance.onerror = () => {
          if (requestSeqRef.current === seq) {
            setIsSpeaking(false);
          }
        };
        setTtsProvider('webspeech');
        setIsSpeaking(true);
        window.speechSynthesis.speak(utterance);
        return true;
      } catch {
        if (requestSeqRef.current === seq) {
          setIsSpeaking(false);
        }
        return false;
      }
    },
    [cancelBrowserSpeech, speed]
  );

  const speakText = useCallback(
    async (text: string, speakOptions?: { force?: boolean }): Promise<void> => {
      const cleanText = text.trim();
      if (!cleanText) return;
      if (!speakOptions?.force && !voiceReplyEnabled) return;

      stopSpeaking();
      const seq = requestSeqRef.current;
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      abortControllerRef.current = controller;

      try {
        const apiClient = client ?? new TypedVoicebotClient();
        const result = await apiClient.synthesizeSpeech({
          text: cleanText,
          voice,
          speed,
          signal: controller?.signal,
        });

        if (requestSeqRef.current !== seq) {
          return;
        }

        if (result.provider === 'mock') {
          setTtsProvider('mock');
          // Backend mock provider returns silent WAV; use browser speechSynthesis if available
          if (!speakWithBrowserFallback(cleanText, seq)) {
            setIsSpeaking(false);
          }
          return;
        }

        if (
          result.audioBlob.size > 0 &&
          typeof Audio !== 'undefined' &&
          typeof URL !== 'undefined' &&
          typeof URL.createObjectURL === 'function'
        ) {
          const url = URL.createObjectURL(result.audioBlob);
          objectUrlRef.current = url;
          const audio = new Audio(url);
          audioRef.current = audio;

          setTtsProvider(result.provider === 'kokoro' ? 'kokoro' : 'kokoro');
          setIsSpeaking(true);

          audio.onended = () => {
            if (requestSeqRef.current === seq) {
              cleanupAudioElement();
              setIsSpeaking(false);
            }
          };

          audio.onerror = () => {
            if (requestSeqRef.current === seq) {
              cleanupAudioElement();
              speakWithBrowserFallback(cleanText, seq);
            }
          };

          try {
            await audio.play();
          } catch {
            if (requestSeqRef.current === seq) {
              cleanupAudioElement();
              speakWithBrowserFallback(cleanText, seq);
            }
          }
          return;
        }

        speakWithBrowserFallback(cleanText, seq);
      } catch (err: unknown) {
        if (err instanceof Error && err.name === 'AbortError') {
          return;
        }
        if (requestSeqRef.current !== seq) {
          return;
        }
        speakWithBrowserFallback(cleanText, seq);
      } finally {
        if (abortControllerRef.current === controller) {
          abortControllerRef.current = null;
        }
      }
    },
    [
      cleanupAudioElement,
      client,
      speakWithBrowserFallback,
      speed,
      stopSpeaking,
      voice,
      voiceReplyEnabled,
    ]
  );

  useEffect(() => {
    return () => {
      stopSpeaking();
    };
  }, [stopSpeaking]);

  return {
    isSpeaking,
    ttsProvider,
    speakText,
    stopSpeaking,
  };
}

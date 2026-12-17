import { useEffect, useRef } from 'react';

export interface UseSpeechBargeInOptions {
  enabled: boolean;
  onInterrupt: () => void;
  settleGraceMs?: number;
  rmsThreshold?: number;
  consecutiveFrames?: number;
}

/**
 * Monitors the microphone with echo cancellation while the assistant is speaking
 * so any real human voice immediately interrupts (pauses/stops) AI speech.
 */
export function useSpeechBargeIn({
  enabled,
  onInterrupt,
  settleGraceMs = 350,
  rmsThreshold = 0.045,
  consecutiveFrames = 3,
}: UseSpeechBargeInOptions): void {
  const onInterruptRef = useRef(onInterrupt);

  useEffect(() => {
    onInterruptRef.current = onInterrupt;
  }, [onInterrupt]);

  useEffect(() => {
    if (!enabled) {
      return;
    }
    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices?.getUserMedia
    ) {
      return;
    }

    let cancelled = false;
    let triggered = false;
    let stream: MediaStream | null = null;
    let audioCtx: AudioContext | null = null;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let voiceFrames = 0;

    const cleanup = () => {
      cancelled = true;
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (audioCtx) {
        try {
          void audioCtx.close();
        } catch {
          // Ignore close errors
        }
        audioCtx = null;
      }
      if (stream) {
        stream.getTracks().forEach((track) => track.stop());
        stream = null;
      }
    };

    const startMonitor = async () => {
      try {
        const micStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        });
        if (cancelled) {
          micStream.getTracks().forEach((track) => track.stop());
          return;
        }
        stream = micStream;

        const win = window as unknown as {
          AudioContext?: typeof AudioContext;
          webkitAudioContext?: typeof AudioContext;
        };
        const AudioCtx = win.AudioContext || win.webkitAudioContext;
        if (!AudioCtx) return;

        audioCtx = new AudioCtx();
        if (
          typeof audioCtx.createMediaStreamSource !== 'function' ||
          typeof audioCtx.createAnalyser !== 'function'
        ) {
          cleanup();
          return;
        }

        const source = audioCtx.createMediaStreamSource(micStream);
        const analyser = audioCtx.createAnalyser();
        analyser.fftSize = 256;
        source.connect(analyser);

        const dataArray = new Uint8Array(analyser.fftSize);
        const startedAt = Date.now();

        pollTimer = setInterval(() => {
          if (cancelled || triggered) return;
          if (Date.now() - startedAt < settleGraceMs) {
            return;
          }

          analyser.getByteTimeDomainData(dataArray);
          let sumSq = 0;
          for (let i = 0; i < dataArray.length; i++) {
            const norm = (dataArray[i] - 128) / 128;
            sumSq += norm * norm;
          }
          const rms = Math.sqrt(sumSq / Math.max(1, dataArray.length));

          if (rms >= rmsThreshold) {
            voiceFrames += 1;
            if (voiceFrames >= consecutiveFrames) {
              triggered = true;
              cleanup();
              onInterruptRef.current();
            }
          } else {
            voiceFrames = Math.max(0, voiceFrames - 1);
          }
        }, 40);
      } catch {
        // Microphone unavailable or denied; stay quiet cleanly
      }
    };

    void startMonitor();
    return cleanup;
  }, [enabled, settleGraceMs, rmsThreshold, consecutiveFrames]);
}

import { useEffect, useRef } from 'react';
import { ClapTransientDetector, parseWakeWord, WakeWordMatch } from '../utils/wakeWord';

export interface UseWakeWordOptions {
  enabled: boolean;
  paused: boolean;
  onTranscribeClip: (audioBlob: Blob, mimeType: string) => Promise<string | null>;
  onWakeDetected: (match: WakeWordMatch) => void;
}

/**
 * Low-CPU passive wake detector supporting "Hey", "Tony", "Hey Tony", and single hand-clap (1 time).
 * Uses zero-latency AnalyserNode impulse detection for claps and short energy-gated clips for Whisper wake phrases.
 */
export function useWakeWord({
  enabled,
  paused,
  onTranscribeClip,
  onWakeDetected,
}: UseWakeWordOptions): void {
  const onTranscribeRef = useRef(onTranscribeClip);
  const onWakeRef = useRef(onWakeDetected);
  const pausedRef = useRef(paused);

  useEffect(() => {
    onTranscribeRef.current = onTranscribeClip;
  }, [onTranscribeClip]);

  useEffect(() => {
    onWakeRef.current = onWakeDetected;
  }, [onWakeDetected]);

  useEffect(() => {
    pausedRef.current = paused;
  }, [paused]);

  useEffect(() => {
    if (!enabled || paused) {
      return;
    }
    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices?.getUserMedia ||
      typeof MediaRecorder === 'undefined'
    ) {
      return;
    }

    let cancelled = false;
    let stream: MediaStream | null = null;
    let audioCtx: AudioContext | null = null;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let recorder: MediaRecorder | null = null;
    let isCapturingClip = false;
    let isUploadingClip = false;
    let speechStartedAt = 0;
    let lastVoiceAt = 0;
    let cooldownUntil = 0;
    let skipClipUpload = false;
    const clapDetector = new ClapTransientDetector();

    const cleanup = () => {
      cancelled = true;
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (recorder && recorder.state !== 'inactive') {
        try {
          recorder.stop();
        } catch {
          // Ignore stop errors during cleanup
        }
      }
      recorder = null;
      if (audioCtx) {
        try {
          void audioCtx.close();
        } catch {
          // Ignore close errors
        }
        audioCtx = null;
      }
      if (stream) {
        stream.getTracks().forEach((t) => t.stop());
        stream = null;
      }
    };

    const startPassiveMonitor = async () => {
      try {
        const micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
        if (cancelled) {
          micStream.getTracks().forEach((t) => t.stop());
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
        const source = audioCtx.createMediaStreamSource(micStream);
        const analyser = audioCtx.createAnalyser();
        analyser.fftSize = 256;
        source.connect(analyser);

        const dataArray = new Uint8Array(analyser.fftSize);
        const freqArray = new Uint8Array(analyser.frequencyBinCount);
        const preferredMime =
          typeof MediaRecorder.isTypeSupported === 'function' &&
          MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
            ? 'audio/webm;codecs=opus'
            : 'audio/webm';

        const beginUtteranceClip = () => {
          if (cancelled || !stream || isCapturingClip || isUploadingClip || pausedRef.current) return;
          const chunks: Blob[] = [];
          skipClipUpload = false;
          try {
            const rec = new MediaRecorder(stream, { mimeType: preferredMime });
            recorder = rec;
            isCapturingClip = true;
            const now = Date.now();
            speechStartedAt = now;
            lastVoiceAt = now;

            rec.ondataavailable = (ev: BlobEvent) => {
              if (ev.data && ev.data.size > 0) {
                chunks.push(ev.data);
              }
            };

            rec.onstop = () => {
              isCapturingClip = false;
              const shouldSkip = skipClipUpload;
              skipClipUpload = false;
              if (cancelled || pausedRef.current || shouldSkip || chunks.length === 0) return;
              const blob = new Blob(chunks, { type: rec.mimeType || 'audio/webm' });
              if (blob.size < 400) return;

              isUploadingClip = true;
              void onTranscribeRef
                .current(blob, rec.mimeType || 'audio/webm')
                .then((transcript) => {
                  if (cancelled || pausedRef.current || !transcript) return;
                  const match = parseWakeWord(transcript);
                  if (match.matched) {
                    cooldownUntil = Date.now() + 1800;
                    onWakeRef.current(match);
                  }
                })
                .catch(() => {
                  // Ignore transient wake-word STT errors silently
                })
                .finally(() => {
                  isUploadingClip = false;
                });
            };

            rec.start(200);
          } catch {
            isCapturingClip = false;
          }
        };

        pollTimer = setInterval(() => {
          if (cancelled || pausedRef.current || Date.now() < cooldownUntil) {
            return;
          }
          analyser.getByteTimeDomainData(dataArray);
          analyser.getByteFrequencyData(freqArray);

          let sumSq = 0;
          let peak = 0;
          for (let i = 0; i < dataArray.length; i++) {
            const norm = Math.abs((dataArray[i] - 128) / 128);
            if (norm > peak) peak = norm;
            sumSq += norm * norm;
          }
          const rms = Math.sqrt(sumSq / Math.max(1, dataArray.length));

          // Measure upper-mid/high frequency snap (bins >= ~20% Nyquist) for crisp single-clap detection
          const highStart = Math.max(4, Math.floor(freqArray.length * 0.2));
          let highSum = 0;
          for (let i = highStart; i < freqArray.length; i++) {
            highSum += freqArray[i] / 255;
          }
          const highFreqEnergy = highSum / Math.max(1, freqArray.length - highStart);

          const now = Date.now();
          if (clapDetector.sample({ rms, peak, highFreqEnergy, nowMs: now })) {
            cooldownUntil = now + 1800;
            if (isCapturingClip && recorder && recorder.state !== 'inactive') {
              skipClipUpload = true;
              try {
                recorder.stop();
              } catch {
                isCapturingClip = false;
              }
            }
            onWakeRef.current({ matched: true, wakePhrase: 'Clap', inlineCommand: '' });
            return;
          }

          const level = Math.min(1, Math.max(0, rms * 6.0));

          if (!isCapturingClip) {
            if (!isUploadingClip && level >= 0.035) {
              beginUtteranceClip();
            }
            return;
          }

          if (level >= 0.025) {
            lastVoiceAt = now;
          }

          const elapsed = now - speechStartedAt;
          const silenceElapsed = now - lastVoiceAt;
          if ((elapsed >= 320 && silenceElapsed >= 600) || elapsed >= 4200) {
            if (recorder && recorder.state !== 'inactive') {
              try {
                recorder.stop();
              } catch {
                isCapturingClip = false;
              }
            }
          }
        }, 40);
      } catch {
        // Microphone unavailable or denied; stay silent gracefully
      }
    };

    void startPassiveMonitor();

    return cleanup;
  }, [enabled, paused]);
}

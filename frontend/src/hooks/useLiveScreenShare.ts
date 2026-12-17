import { useCallback, useEffect, useRef, useState } from 'react';
import { computeFrameDiffRatio } from '../utils/screenShareDiff';
import {
  ExternalWindowInfo,
  VisualCaptureEvent,
  VisualCaptureFrame,
  VisualCaptureSource,
} from '../types/desktop';

export type LiveScreenShareStatus = 'off' | 'connecting' | 'streaming' | 'paused' | 'fallback' | 'error';

export interface ScreenChangeEvent {
  diffRatio: number;
  frameBase64: string;
  mimeType: 'image/jpeg';
  width: number;
  height: number;
  capturedAt: number;
}

export interface UseLiveScreenShareOptions {
  enabled: boolean;
  onSignificantChange?: (event: ScreenChangeEvent) => void;
  onContextSnapshot?: (activeWindow: ExternalWindowInfo) => void;
  minDiffRatio?: number;
  changeCooldownMs?: number;
}

function mapStatus(state: string): LiveScreenShareStatus {
  switch (state) {
    case 'REQUESTING_PERMISSION':
    case 'INITIALIZING':
    case 'STOPPING':
      return 'connecting';
    case 'STREAMING':
      return 'streaming';
    case 'PAUSED':
      return 'paused';
    case 'ERROR':
      return 'error';
    default:
      return 'off';
  }
}

export function useLiveScreenShare({
  enabled,
  onSignificantChange,
  onContextSnapshot,
  minDiffRatio = 0.08,
  changeCooldownMs = 6000,
}: UseLiveScreenShareOptions) {
  const [status, setStatus] = useState<LiveScreenShareStatus>('off');
  const [captureError, setCaptureError] = useState<string | null>(null);
  const [lastChangeAt, setLastChangeAt] = useState<number | null>(null);
  const [lastFrameAt, setLastFrameAt] = useState<number | null>(null);
  const [changeCount, setChangeCount] = useState(0);
  const [availableSources, setAvailableSources] = useState<VisualCaptureSource[]>([]);
  const [selectedSourceIndex, setSelectedSourceIndex] = useState(0);
  const [captureFps, setCaptureFps] = useState(0);
  const [latestPreview, setLatestPreview] = useState<VisualCaptureFrame | null>(null);

  const latestFrameRef = useRef<VisualCaptureFrame | null>(null);
  const onChangeRef = useRef(onSignificantChange);
  const onSnapshotRef = useRef(onContextSnapshot);
  const selectedSourceRef = useRef(0);

  useEffect(() => {
    onChangeRef.current = onSignificantChange;
  }, [onSignificantChange]);

  useEffect(() => {
    onSnapshotRef.current = onContextSnapshot;
  }, [onContextSnapshot]);

  const pauseObservation = useCallback(async () => {
    const api = typeof window !== 'undefined' ? window.desktopAPI : undefined;
    try {
      if (!api?.pauseVisualObservation) throw new Error('Pause control is unavailable.');
      await api.pauseVisualObservation();
      latestFrameRef.current = null;
      setLatestPreview(null);
      setLastFrameAt(null);
    } catch (error) {
      setCaptureError(error instanceof Error ? error.message : 'Could not pause observation.');
    }
  }, []);

  const resumeObservation = useCallback(async () => {
    const api = typeof window !== 'undefined' ? window.desktopAPI : undefined;
    try {
      if (!api?.resumeVisualObservation) throw new Error('Resume control is unavailable.');
      await api.resumeVisualObservation();
    } catch (error) {
      setCaptureError(error instanceof Error ? error.message : 'Could not resume observation.');
    }
  }, []);

  const restartObservation = useCallback(async () => {
    const api = typeof window !== 'undefined' ? window.desktopAPI : undefined;
    try {
      if (!api?.restartVisualObservation) throw new Error('Restart control is unavailable.');
      await api.restartVisualObservation({
        captureFps: 5,
        previewFps: 1,
        maxWidth: 1280,
        maxHeight: 720,
        sourceIndex: selectedSourceRef.current,
      });
    } catch (error) {
      setCaptureError(error instanceof Error ? error.message : 'Could not restart observation.');
    }
  }, []);

  const stopObservation = useCallback(async () => {
    const api = typeof window !== 'undefined' ? window.desktopAPI : undefined;
    await api?.stopVisualObservation?.();
    latestFrameRef.current = null;
    setLatestPreview(null);
    setLastFrameAt(null);
    setStatus('off');
    setCaptureError(null);
  }, []);

  const selectSource = useCallback(async (sourceIndex: number) => {
    const api = typeof window !== 'undefined' ? window.desktopAPI : undefined;
    try {
      if (!api?.selectVisualObservationSource) throw new Error('Source selection is unavailable.');
      await api.selectVisualObservationSource(sourceIndex);
      selectedSourceRef.current = sourceIndex;
      setSelectedSourceIndex(sourceIndex);
    } catch (error) {
      setCaptureError(error instanceof Error ? error.message : 'Could not change capture source.');
    }
  }, []);

  const captureCurrentFrameBase64 = useCallback(() => {
    const frame = latestFrameRef.current;
    if (!frame) return null;
    return {
      base64: frame.imageBase64,
      mimeType: frame.mimeType,
      width: frame.width,
      height: frame.height,
      capturedAt: frame.capturedAt,
    };
  }, []);

  useEffect(() => {
    const api = typeof window !== 'undefined' ? window.desktopAPI : undefined;
    let cancelled = false;
    let previousSample: Uint8ClampedArray | null = null;
    let lastNotifiedAt = 0;
    let unsubscribe: (() => void) | undefined;

    const clearCaptureState = () => {
      latestFrameRef.current = null;
      previousSample = null;
      setLatestPreview(null);
      setLastFrameAt(null);
      setAvailableSources([]);
      setCaptureFps(0);
    };

    if (!enabled) {
      clearCaptureState();
      setStatus('off');
      setCaptureError(null);
      return;
    }

    if (!api?.startVisualObservation || !api.onVisualPerceptionEvent) {
      setStatus('fallback');
      setCaptureError('Continuous visual observation requires the desktop app.');
      return;
    }

    setStatus('connecting');
    setCaptureError(null);

    const handleEvent = (event: VisualCaptureEvent) => {
      if (cancelled) return;
      if (event.type === 'error') {
        setCaptureError(event.error);
        return;
      }
      if (event.type === 'status') {
        setStatus(mapStatus(event.state));
        setCaptureError(event.state === 'STREAMING' ? null : event.error || null);
        if (
          event.state === 'PAUSED' ||
          event.state === 'STOPPING' ||
          event.state === 'IDLE' ||
          event.state === 'ERROR'
        ) {
          latestFrameRef.current = null;
          setLatestPreview(null);
          setLastFrameAt(null);
        }
        if (event.availableSources) {
          setAvailableSources(event.availableSources);
          const index = event.availableSources.findIndex(
            (source) => source.nodeId === event.selectedSource?.nodeId
          );
          const nextIndex = index >= 0 ? index : 0;
          selectedSourceRef.current = nextIndex;
          setSelectedSourceIndex(nextIndex);
        }
        if (event.captureFps) setCaptureFps(event.captureFps);
        return;
      }
      if (event.type === 'frame') {
        const frame = event.frame;
        if (
          frame.width <= 0 ||
          frame.height <= 0 ||
          frame.byteLength <= 0 ||
          frame.byteLength > 1_500_000
        ) {
          return;
        }
        const normalizedFrame: VisualCaptureFrame =
          frame.capturedAt >= 1_000_000_000 && frame.capturedAt < 10_000_000_000
            ? { ...frame, capturedAt: Math.round(frame.capturedAt * 1000) }
            : frame;
        latestFrameRef.current = normalizedFrame;
        setLatestPreview(normalizedFrame);
        setLastFrameAt(normalizedFrame.capturedAt);
        setCaptureError(null);
        void sampleFrame(normalizedFrame);
      }
    };

    const sampleFrame = (frame: VisualCaptureFrame) => {
      if (typeof document === 'undefined' || typeof Image === 'undefined') return;
      const sampleCanvas = document.createElement('canvas');
      sampleCanvas.width = 64;
      sampleCanvas.height = 36;
      const sampleContext = sampleCanvas.getContext('2d', { willReadFrequently: true });
      if (!sampleContext) return;

      const image = new Image();
      image.onload = () => {
        if (cancelled) return;
        sampleContext.drawImage(image, 0, 0, 64, 36);
        const currentSample = sampleContext.getImageData(0, 0, 64, 36).data;
        if (!previousSample) {
          previousSample = new Uint8ClampedArray(currentSample);
          lastNotifiedAt = frame.capturedAt;
          onChangeRef.current?.({
            diffRatio: 1,
            frameBase64: frame.imageBase64,
            mimeType: frame.mimeType,
            width: frame.width,
            height: frame.height,
            capturedAt: frame.capturedAt,
          });
          return;
        }
        const diffRatio = computeFrameDiffRatio(previousSample, currentSample);
        if (diffRatio < minDiffRatio) return;
        previousSample = new Uint8ClampedArray(currentSample);
        if (frame.capturedAt - lastNotifiedAt < changeCooldownMs) return;
        lastNotifiedAt = frame.capturedAt;
        setLastChangeAt(frame.capturedAt);
        setChangeCount((count) => count + 1);
        onChangeRef.current?.({
          diffRatio,
          frameBase64: frame.imageBase64,
          mimeType: frame.mimeType,
          width: frame.width,
          height: frame.height,
          capturedAt: frame.capturedAt,
        });
      };
      image.onerror = () => {
        if (!cancelled) setCaptureError('The capture engine returned an invalid image frame.');
      };
      image.src = `data:image/jpeg;base64,${frame.imageBase64}`;
    };

    unsubscribe = api.onVisualPerceptionEvent(handleEvent);
    void api.startVisualObservation({
      // Screen-context diffing does not need 5 fps; a lower rate keeps the
      // GStreamer/JPEG pipeline from competing with the HUD for CPU.
      captureFps: 2,
      previewFps: 1,
      maxWidth: 1280,
      maxHeight: 720,
    }).catch((error: unknown) => {
      if (cancelled) return;
      setStatus('error');
      setCaptureError(error instanceof Error ? error.message : 'Could not start visual observation.');
    });

    return () => {
      cancelled = true;
      unsubscribe?.();
      clearCaptureState();
      void api.stopVisualObservation?.().catch(() => undefined);
      setStatus('off');
    };
  }, [changeCooldownMs, enabled, minDiffRatio]);

  useEffect(() => {
    const api = typeof window !== 'undefined' ? window.desktopAPI : undefined;
    if (!enabled || status !== 'streaming' || !api?.getActiveExternalWindow) return;
    let active = true;
    let inFlight = false;
    const refreshActiveWindow = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const activeWindow = await api.getActiveExternalWindow?.();
        if (active && activeWindow) {
          onSnapshotRef.current?.(activeWindow);
        }
      } catch (error) {
        if (active) {
          setCaptureError(error instanceof Error ? error.message : 'Could not read the active app.');
        }
      } finally {
        inFlight = false;
      }
    };
    void refreshActiveWindow();
    const timer = setInterval(() => void refreshActiveWindow(), 3000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [enabled, status]);

  return {
    captureCurrentFrameBase64,
    latestPreview,
    screenShareStatus: status,
    screenShareError: captureError,
    lastScreenChangeAt: lastChangeAt,
    lastFrameAt,
    screenChangeCount: changeCount,
    availableSources,
    selectedSourceIndex,
    captureFps,
    pauseObservation,
    resumeObservation,
    restartObservation,
    stopObservation,
    selectSource,
  };
}

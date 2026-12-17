import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

export type VisualObservationState =
  | 'IDLE'
  | 'REQUESTING_PERMISSION'
  | 'INITIALIZING'
  | 'STREAMING'
  | 'PAUSED'
  | 'STOPPING'
  | 'ERROR';

export interface VisualCaptureSource {
  nodeId: number;
  width: number;
  height: number;
  sourceType: number;
  position: [number, number];
}

export interface VisualCaptureFrame {
  sequence: number;
  capturedAt: number;
  timestampNs: number | null;
  sourceIndex: number;
  width: number;
  height: number;
  mimeType: 'image/jpeg';
  byteLength: number;
  imageBase64: string;
}

export type VisualCaptureEvent =
  | { type: 'status'; state: VisualObservationState; error?: string; selectedSource?: VisualCaptureSource;
      availableSources?: VisualCaptureSource[]; captureFps?: number; frameWidth?: number; frameHeight?: number }
  | { type: 'frame'; frame: VisualCaptureFrame }
  | { type: 'error'; error: string };

interface HelperMessage {
  type?: string;
  ok?: boolean;
  state?: VisualObservationState;
  error?: string;
  selectedSource?: VisualCaptureSource;
  availableSources?: VisualCaptureSource[];
  captureFps?: number;
  frameWidth?: number;
  frameHeight?: number;
  sequence?: number;
  capturedAt?: number;
  timestampNs?: number | null;
  sourceIndex?: number;
  width?: number;
  height?: number;
  mimeType?: string;
  byteLength?: number;
  imageBase64?: string;
  ready?: boolean;
}

export interface DesktopCapturerLike {
  getSources: (options: {
    types: Array<'screen' | 'window'>;
    thumbnailSize?: { width: number; height: number };
  }) => Promise<Array<{
    id: string;
    name: string;
    display_id?: string;
    thumbnail: {
      isEmpty: () => boolean;
      getSize: () => { width: number; height: number };
      toJPEG: (quality: number) => Buffer;
    };
  }>>;
}

export class WaylandVisualCaptureClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private startPromise: Promise<void> | null = null;
  private stdoutBuffer = '';
  private ready = false;
  private disposed = false;
  private listeners = new Set<(event: VisualCaptureEvent) => void>();
  private opChain: Promise<void> = Promise.resolve();
  private readonly desktopCapturer?: DesktopCapturerLike;
  private fallbackTimer: ReturnType<typeof setInterval> | null = null;
  private fallbackPaused = false;
  private fallbackSequence = 0;
  private fallbackSourceIndex = 0;
  private fallbackOptions: {
    captureFps: number;
    previewFps: number;
    maxWidth: number;
    maxHeight: number;
    jpegQuality: number;
  } = {
    captureFps: 2,
    previewFps: 1,
    maxWidth: 1280,
    maxHeight: 720,
    jpegQuality: 70,
  };
  private fallbackSources: VisualCaptureSource[] = [];

  constructor(deps: { desktopCapturer?: DesktopCapturerLike } = {}) {
    this.desktopCapturer = deps.desktopCapturer;
  }

  public isWaylandPlatform(): boolean {
    return process.platform === 'linux' && Boolean(
      process.env.WAYLAND_DISPLAY ||
      (process.env.XDG_SESSION_TYPE || '').toLowerCase() === 'wayland'
    );
  }

  public isSupportedPlatform(): boolean {
    return this.isWaylandPlatform() || Boolean(this.desktopCapturer);
  }

  public onEvent(listener: (event: VisualCaptureEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private publish(event: VisualCaptureEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  private resolveHelperPath(): string {
    const candidates = [
      path.join(__dirname, 'wayland_visual_capture.py'),
      path.resolve(__dirname, '..', '..', 'desktop', 'wayland_visual_capture.py'),
      path.resolve(process.cwd(), 'frontend', 'desktop', 'wayland_visual_capture.py'),
    ];
    const helper = candidates.find((candidate) => fs.existsSync(candidate));
    if (!helper) throw new Error('Wayland visual capture helper was not found.');
    return helper;
  }

  private async ensureStarted(): Promise<void> {
    if (this.disposed) throw new Error('Wayland visual capture client has been disposed.');
    if (!this.isWaylandPlatform()) {
      throw new Error('Wayland visual capture helper requires a Wayland session.');
    }
    if (this.child && !this.child.killed && this.ready) return;
    if (this.startPromise) return this.startPromise;

    this.startPromise = new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      };

      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawn(
          fs.existsSync('/usr/bin/python3') ? '/usr/bin/python3' : 'python3',
          ['-u', this.resolveHelperPath()],
          { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env } }
        );
      } catch (error) {
        finish(error instanceof Error ? error : new Error('Could not start visual capture helper.'));
        return;
      }

      this.child = child;
      this.stdoutBuffer = '';
      this.ready = false;
      child.stdin.on('error', () => undefined);
      child.stderr.on('data', (chunk: Buffer) => {
        const detail = chunk.toString('utf8').trim();
        if (!detail) return;
        console.warn('[wayland-visual-capture]', detail);
        if (/(?:traceback|fatal|runtimeerror|exception|gstreamer.*error)/i.test(detail)) {
          this.publish({ type: 'error', error: detail });
        }
      });
      child.stdout.on('data', (chunk: Buffer) => {
        this.stdoutBuffer += chunk.toString('utf8');
        let newline = this.stdoutBuffer.indexOf('\n');
        while (newline !== -1) {
          const line = this.stdoutBuffer.slice(0, newline);
          this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
          this.handleLine(line, finish);
          newline = this.stdoutBuffer.indexOf('\n');
        }
      });
      child.once('error', (error) => {
        this.child = null;
        this.ready = false;
        finish(error);
      });
      child.once('exit', (code, signal) => {
        this.child = null;
        this.ready = false;
        const cleanExit = this.disposed || (!signal && code === 0);
        const error = `Visual capture helper exited (${signal || code || 'unknown'}).`;
        if (!cleanExit) {
          this.publish({ type: 'error', error });
        }
        finish(cleanExit ? undefined : new Error(error));
      });

      const timer = setTimeout(
        () => finish(new Error('Timed out waiting for the visual capture helper.')),
        5000
      );
    }).finally(() => {
      this.startPromise = null;
    });

    return this.startPromise;
  }

  private handleLine(line: string, finish?: (error?: Error) => void): void {
    if (!line.trim()) return;
    let message: HelperMessage;
    try {
      message = JSON.parse(line) as HelperMessage;
    } catch {
      this.publish({ type: 'error', error: 'Visual capture helper returned invalid JSON.' });
      return;
    }
    if (message.type === 'ready' || message.ready) {
      this.ready = true;
      finish?.();
      return;
    }
    if (message.type === 'status' && message.state) {
      this.publish({
        type: 'status',
        state: message.state,
        error: message.error,
        selectedSource: message.selectedSource,
        availableSources: message.availableSources,
        captureFps: message.captureFps,
        frameWidth: message.frameWidth,
        frameHeight: message.frameHeight,
      });
      return;
    }
    if (
      message.type === 'frame' &&
      typeof message.imageBase64 === 'string' &&
      message.mimeType === 'image/jpeg' &&
      Number.isFinite(message.width) &&
      Number.isFinite(message.height)
    ) {
      const rawCapturedAt = Number(message.capturedAt);
      const capturedAtMs = Number.isFinite(rawCapturedAt)
        ? rawCapturedAt < 1_000_000_000_000
          ? Math.round(rawCapturedAt * 1000)
          : rawCapturedAt
        : Date.now();
      this.publish({
        type: 'frame',
        frame: {
          sequence: Number(message.sequence),
          capturedAt: capturedAtMs,
          timestampNs: typeof message.timestampNs === 'number' ? message.timestampNs : null,
          sourceIndex: Number(message.sourceIndex),
          width: Number(message.width),
          height: Number(message.height),
          mimeType: 'image/jpeg',
          byteLength: Number(message.byteLength),
          imageBase64: message.imageBase64,
        },
      });
      return;
    }
    if (message.type === 'command' && message.ok === false) {
      this.publish({ type: 'error', error: message.error || 'Visual capture command failed.' });
    }
  }

  private async send(command: string, options: Record<string, unknown> = {}): Promise<void> {
    await this.ensureStarted();
    const child = this.child;
    if (!child || child.killed || !child.stdin.writable) {
      throw new Error('Wayland visual capture helper is not available.');
    }
    await new Promise<void>((resolve, reject) => {
      child.stdin.write(`${JSON.stringify({ command, ...options })}\n`, (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.opChain.then(task, task);
    this.opChain = run.then(() => undefined, () => undefined);
    return run;
  }

  private clearFallbackTimer(): void {
    if (this.fallbackTimer) {
      clearInterval(this.fallbackTimer);
      this.fallbackTimer = null;
    }
  }

  private async pollDesktopCapturerFrame(): Promise<void> {
    if (!this.desktopCapturer || this.fallbackPaused || this.disposed) return;
    try {
      const sources = await this.desktopCapturer.getSources({
        types: ['screen'],
        thumbnailSize: {
          width: this.fallbackOptions.maxWidth,
          height: this.fallbackOptions.maxHeight,
        },
      });
      if (!sources || sources.length === 0) {
        this.publish({
          type: 'status',
          state: 'ERROR',
          error: 'No screen source was available for capture.',
        });
        return;
      }
      this.fallbackSources = sources.map((src, idx) => {
        const size = src.thumbnail.getSize();
        return {
          nodeId: idx + 1,
          width: size.width || this.fallbackOptions.maxWidth,
          height: size.height || this.fallbackOptions.maxHeight,
          sourceType: 1,
          position: [0, 0],
        };
      });
      if (this.fallbackSourceIndex >= sources.length) {
        this.fallbackSourceIndex = 0;
      }
      const chosen = sources[this.fallbackSourceIndex];
      const meta = this.fallbackSources[this.fallbackSourceIndex];
      if (!chosen || chosen.thumbnail.isEmpty()) return;
      const jpeg = chosen.thumbnail.toJPEG(this.fallbackOptions.jpegQuality);
      if (!jpeg || jpeg.length === 0 || jpeg.length > 900_000) return;

      this.publish({
        type: 'status',
        state: 'STREAMING',
        selectedSource: meta,
        availableSources: this.fallbackSources,
        captureFps: this.fallbackOptions.captureFps,
        frameWidth: meta.width,
        frameHeight: meta.height,
      });

      this.fallbackSequence += 1;
      this.publish({
        type: 'frame',
        frame: {
          sequence: this.fallbackSequence,
          capturedAt: Date.now() / 1000,
          timestampNs: null,
          sourceIndex: this.fallbackSourceIndex,
          width: meta.width,
          height: meta.height,
          mimeType: 'image/jpeg',
          byteLength: jpeg.length,
          imageBase64: jpeg.toString('base64'),
        },
      });
    } catch (error) {
      this.publish({
        type: 'status',
        state: 'ERROR',
        error: error instanceof Error ? error.message : 'Desktop screen capture failed.',
      });
    }
  }

  private async startDesktopCapturer(options: {
    captureFps?: number;
    previewFps?: number;
    maxWidth?: number;
    maxHeight?: number;
    sourceIndex?: number;
  } = {}): Promise<void> {
    if (!this.desktopCapturer) {
      throw new Error('Screen capture is unavailable on this platform.');
    }
    this.clearFallbackTimer();
    this.fallbackPaused = false;
    this.fallbackOptions = {
      captureFps: Math.max(1, Math.min(10, Number(options.captureFps) || 2)),
      previewFps: Math.max(1, Math.min(2, Number(options.previewFps) || 1)),
      maxWidth: Math.max(320, Math.min(1920, Number(options.maxWidth) || 1280)),
      maxHeight: Math.max(240, Math.min(1080, Number(options.maxHeight) || 720)),
      jpegQuality: 70,
    };
    if (typeof options.sourceIndex === 'number' && options.sourceIndex >= 0) {
      this.fallbackSourceIndex = options.sourceIndex;
    }
    this.publish({ type: 'status', state: 'INITIALIZING' });
    await this.pollDesktopCapturerFrame();
    const intervalMs = Math.max(500, Math.round(1000 / this.fallbackOptions.previewFps));
    this.fallbackTimer = setInterval(() => {
      void this.pollDesktopCapturerFrame();
    }, intervalMs);
  }

  public async start(options: {
    captureFps?: number;
    previewFps?: number;
    maxWidth?: number;
    maxHeight?: number;
    sourceIndex?: number;
  } = {}): Promise<void> {
    return this.enqueue(async () => {
      if (!this.isWaylandPlatform()) {
        await this.startDesktopCapturer(options);
        return;
      }
      await this.send('START', options);
    });
  }

  public async pause(): Promise<void> {
    return this.enqueue(async () => {
      if (!this.isWaylandPlatform()) {
        this.fallbackPaused = true;
        this.clearFallbackTimer();
        this.publish({
          type: 'status',
          state: 'PAUSED',
          selectedSource: this.fallbackSources[this.fallbackSourceIndex],
        });
        return;
      }
      await this.send('PAUSE');
    });
  }

  public async resume(): Promise<void> {
    return this.enqueue(async () => {
      if (!this.isWaylandPlatform()) {
        this.fallbackPaused = false;
        const intervalMs = Math.max(500, Math.round(1000 / this.fallbackOptions.previewFps));
        await this.pollDesktopCapturerFrame();
        this.clearFallbackTimer();
        this.fallbackTimer = setInterval(() => {
          void this.pollDesktopCapturerFrame();
        }, intervalMs);
        return;
      }
      await this.send('RESUME');
    });
  }

  public async stop(options: { clearToken?: boolean } = {}): Promise<void> {
    return this.enqueue(async () => {
      if (!this.isWaylandPlatform()) {
        this.fallbackPaused = false;
        this.clearFallbackTimer();
        this.publish({ type: 'status', state: 'IDLE' });
        return;
      }
      if (options.clearToken) {
        try {
          fs.rmSync(path.join(os.homedir(), '.config', 'sde_pavan', 'screencast_token'), { force: true });
        } catch {
          // Best-effort token revocation.
        }
      }
      if (!this.child || this.child.killed) return;
      await this.send('STOP', options);
    });
  }

  public async restart(options: {
    captureFps?: number;
    previewFps?: number;
    maxWidth?: number;
    maxHeight?: number;
    sourceIndex?: number;
    clearToken?: boolean;
  } = {}): Promise<void> {
    return this.enqueue(async () => {
      if (!this.isWaylandPlatform()) {
        await this.startDesktopCapturer(options);
        return;
      }
      if (options.clearToken) {
        try {
          fs.rmSync(path.join(os.homedir(), '.config', 'sde_pavan', 'screencast_token'), { force: true });
        } catch {
          // Best-effort token revocation.
        }
      }
      await this.send('RESTART', options);
    });
  }

  public async selectSource(sourceIndex: number): Promise<void> {
    if (!Number.isInteger(sourceIndex) || sourceIndex < 0) {
      throw new Error('Invalid visual capture source index.');
    }
    return this.enqueue(async () => {
      if (!this.isWaylandPlatform()) {
        this.fallbackSourceIndex = sourceIndex;
        await this.pollDesktopCapturerFrame();
        return;
      }
      await this.send('SELECT_SOURCE', { sourceIndex });
    });
  }

  public dispose(): void {
    this.disposed = true;
    this.clearFallbackTimer();
    const child = this.child;
    this.child = null;
    this.ready = false;
    if (!child || child.killed) return;
    try {
      if (child.stdin.writable) child.stdin.write('{"command":"QUIT"}\n');
    } catch {
      // Process shutdown owns any remaining resources.
    }
    setTimeout(() => {
      if (!child.killed) child.kill('SIGTERM');
    }, 500);
  }
}

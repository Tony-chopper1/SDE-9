import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import fs from 'fs';
import path from 'path';

export interface WaylandAtspiControl {
  role: string;
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WaylandAtspiWindow {
  appName: string;
  processName: string;
  windowTitle: string;
  pid: number;
  isForeground: boolean;
  isMinimized?: boolean;
  bounds: { x: number; y: number; width: number; height: number } | null;
  visibleText?: string;
  controls?: WaylandAtspiControl[];
}

export type WaylandInputCommand =
  | { kind: 'click'; x: number; y: number; button?: 'left' | 'right' | 'double' }
  | { kind: 'type_text'; text: string }
  | { kind: 'hotkey'; shortcut: string }
  | { kind: 'switcher'; steps: number; reverse?: boolean }
  | { kind: 'scroll'; direction: 'up' | 'down'; amount?: number };

export type WaylandPortalStatus = 'idle' | 'prompting' | 'ready' | 'declined' | 'unavailable';

interface HelperResponse {
  ready?: boolean;
  ok?: boolean;
  id?: string | number;
  error?: string;
  remoteInputEnabled?: boolean;
  windows?: WaylandAtspiWindow[];
  message?: string;
}

interface PendingCommand {
  resolve: (res: HelperResponse) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * Persistent Ubuntu GNOME Wayland desktop-agent client.
 *
 * Manages a single long-lived `/usr/bin/python3` helper speaking JSON lines over stdio:
 *  - AT-SPI (`LIST_WINDOWS` / `READ_ACTIVE`) for reading 3rd-party app windows, text, and controls with zero prompts.
 *  - Explicitly approved XDG RemoteDesktop input (`WARM_PORTAL`, `INPUT`).
 */
export class WaylandDesktopAgentClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private startPromise: Promise<boolean> | null = null;
  private portalWarmPromise: Promise<{ ok: boolean; remoteInputEnabled: boolean; error?: string }> | null = null;
  private commandQueue: Promise<unknown> = Promise.resolve();
  private portalStatus: WaylandPortalStatus = 'idle';
  private remoteInputEnabled = false;
  private portalError: string | null = null;
  private stdoutBuffer = '';
  private nextReqId = 1;
  private pending = new Map<string, PendingCommand>();
  private disposed = false;

  public isSupportedPlatform(): boolean {
    if (process.platform !== 'linux') return false;
    return Boolean(
      process.env.WAYLAND_DISPLAY ||
        (process.env.XDG_SESSION_TYPE || '').toLowerCase() === 'wayland'
    );
  }

  public hasRemoteInput(): boolean {
    return this.remoteInputEnabled;
  }

  private resolveHelperPath(): string {
    const candidates = [
      path.join(__dirname, 'wayland_desktop_agent.py'),
      path.resolve(__dirname, '..', 'desktop', 'wayland_desktop_agent.py'),
      path.resolve(__dirname, '..', '..', 'desktop', 'wayland_desktop_agent.py'),
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
    return candidates[0];
  }

  private resolvePythonBinary(): string {
    if (fs.existsSync('/usr/bin/python3')) return '/usr/bin/python3';
    return 'python3';
  }

  private rejectAllPending(reason: string): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      this.pending.delete(id);
    }
  }

  private handleStdoutLine(line: string): void {
    const clean = line.trim();
    if (!clean) return;
    let parsed: HelperResponse;
    try {
      parsed = JSON.parse(clean) as HelperResponse;
    } catch {
      return;
    }
    if (parsed.ready) {
      return;
    }
    const idKey = parsed.id !== undefined && parsed.id !== null ? String(parsed.id) : '';
    if (idKey && this.pending.has(idKey)) {
      const entry = this.pending.get(idKey)!;
      this.pending.delete(idKey);
      clearTimeout(entry.timer);
      entry.resolve(parsed);
      return;
    }
    // Fallback for un-keyed responses: resolve oldest pending entry
    const firstKey = this.pending.keys().next().value;
    if (firstKey) {
      const entry = this.pending.get(firstKey)!;
      this.pending.delete(firstKey);
      clearTimeout(entry.timer);
      entry.resolve(parsed);
    }
  }

  public async ensureStarted(): Promise<boolean> {
    if (this.disposed || !this.isSupportedPlatform()) return false;
    if (this.child && !this.child.killed) return true;
    if (this.startPromise) return this.startPromise;

    const helperPath = this.resolveHelperPath();
    if (!fs.existsSync(helperPath)) {
      this.portalStatus = 'unavailable';
      return false;
    }

    this.startPromise = new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (ok: boolean) => {
        if (!settled) {
          settled = true;
          clearTimeout(readyTimer);
          resolve(ok);
        }
      };

      const child = spawn(this.resolvePythonBinary(), ['-u', helperPath], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env },
      });
      this.child = child;
      this.stdoutBuffer = '';

      // Prevent async EPIPE / broken pipe stream events on child shutdown from crashing Electron main process
      child.stdin.on('error', () => {});
      child.stdout.on('error', () => {});
      child.stderr.on('error', () => {});

      const readyTimer = setTimeout(() => {
        finish(Boolean(this.child && !this.child.killed));
      }, 4000);

      child.stdout.on('data', (chunk: Buffer) => {
        this.stdoutBuffer += chunk.toString('utf8');
        let newlineIdx = this.stdoutBuffer.indexOf('\n');
        while (newlineIdx !== -1) {
          const line = this.stdoutBuffer.slice(0, newlineIdx);
          this.stdoutBuffer = this.stdoutBuffer.slice(newlineIdx + 1);
          if (!settled) {
            try {
              const maybeReady = JSON.parse(line.trim()) as HelperResponse;
              if (maybeReady.ready) {
                finish(true);
                newlineIdx = this.stdoutBuffer.indexOf('\n');
                continue;
              }
            } catch {
              // ignore noise before ready
            }
          }
          this.handleStdoutLine(line);
          newlineIdx = this.stdoutBuffer.indexOf('\n');
        }
      });

      child.on('error', () => {
        this.child = null;
        this.startPromise = null;
        this.rejectAllPending('Wayland helper process failed to start');
        finish(false);
      });

      child.on('exit', () => {
        this.child = null;
        this.startPromise = null;
        if (this.portalStatus === 'prompting') {
          this.portalStatus = 'declined';
        }
        this.rejectAllPending('Wayland helper process exited');
        finish(false);
      });
    });

    return this.startPromise;
  }

  private sendCommand(
    payload: Record<string, unknown>,
    timeoutMs = 6000,
    serializePortal = true
  ): Promise<HelperResponse> {
    const run = async (): Promise<HelperResponse> => {
      const started = await this.ensureStarted();
      if (!started || !this.child || this.child.killed || !this.child.stdin.writable) {
        throw new Error('Wayland helper unavailable');
      }

      const reqId = `w${this.nextReqId++}`;
      const body = JSON.stringify({ ...payload, id: reqId }) + '\n';

      return new Promise<HelperResponse>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(reqId);
          reject(new Error(`Wayland command timed out: ${String(payload.cmd || 'unknown')}`));
        }, timeoutMs);

        this.pending.set(reqId, { resolve, reject, timer });
        this.child!.stdin.write(body, (err) => {
          if (err) {
            clearTimeout(timer);
            this.pending.delete(reqId);
            reject(err);
          }
        });
      });
    };

    if (!serializePortal) {
      return run();
    }
    const next = this.commandQueue.then(run, run);
    this.commandQueue = next.catch(() => undefined);
    return next;
  }

  /**
   * Initialize the user-approved RemoteDesktop input session at most once.
   * Subsequent calls reuse its restore token without requesting frame access.
   */
  public async warmPortal(forceRetry = false): Promise<{
    ok: boolean;
    remoteInputEnabled: boolean;
    error?: string;
  }> {
    if (!this.isSupportedPlatform()) {
      this.portalError = 'Wayland RemoteDesktop input is not supported on this platform.';
      return { ok: false, remoteInputEnabled: false, error: this.portalError };
    }
    if (!forceRetry && this.portalStatus === 'ready') {
      return { ok: true, remoteInputEnabled: this.remoteInputEnabled };
    }
    if (!forceRetry && this.portalStatus === 'declined') {
      return {
        ok: false,
        remoteInputEnabled: false,
        error: this.portalError || 'Portal permission was declined earlier in this session.',
      };
    }
    if (this.portalWarmPromise) {
      return this.portalWarmPromise;
    }

    this.portalStatus = 'prompting';
    this.portalError = null;
    this.portalWarmPromise = (async () => {
      try {
        const res = await this.sendCommand(
          { cmd: 'WARM_PORTAL', force: forceRetry, requireRemoteInput: forceRetry },
          125_000
        );
        if (res.ok) {
          this.portalStatus = 'ready';
          this.remoteInputEnabled = Boolean(res.remoteInputEnabled);
          this.portalError = null;
          return { ok: true, remoteInputEnabled: this.remoteInputEnabled };
        }
        this.portalStatus = 'declined';
        this.remoteInputEnabled = false;
        this.portalError = res.error || 'Wayland RemoteDesktop input permission was not granted.';
        return {
          ok: false,
          remoteInputEnabled: false,
          error: this.portalError,
        };
      } catch (err) {
        this.portalStatus = 'declined';
        this.remoteInputEnabled = false;
        this.portalError = err instanceof Error ? err.message : 'Wayland portal warmup failed.';
        return {
          ok: false,
          remoteInputEnabled: false,
          error: this.portalError,
        };
      } finally {
        this.portalWarmPromise = null;
      }
    })();

    return this.portalWarmPromise;
  }

  public async listWindows(
    query?: string,
    includeTree = false
  ): Promise<WaylandAtspiWindow[]> {
    if (this.disposed || !this.isSupportedPlatform()) return [];
    try {
      const res = await this.sendCommand(
        {
          cmd: includeTree ? 'READ_ACTIVE' : 'LIST_WINDOWS',
          query: query || undefined,
          includeTree,
        },
        4500,
        false
      );
      return Array.isArray(res.windows) ? res.windows : [];
    } catch {
      return [];
    }
  }

  public async readActiveApp(query?: string): Promise<WaylandAtspiWindow | null> {
    const windows = await this.listWindows(query, true);
    if (windows.length === 0) return null;
    return windows[0] ?? null;
  }

  public async performInput(
    step: WaylandInputCommand
  ): Promise<{ ok: boolean; message?: string; error?: string }> {
    if (this.disposed || !this.isSupportedPlatform()) {
      return { ok: false, error: 'Wayland RemoteDesktop input unavailable on this platform.' };
    }
    if (this.portalStatus === 'idle' || !this.remoteInputEnabled) {
      const warm = await this.warmPortal();
      if (!warm.ok) {
        return { ok: false, error: warm.error || 'RemoteDesktop portal approval required.' };
      }
    }
    if (this.portalStatus !== 'ready' || !this.remoteInputEnabled) {
      return {
        ok: false,
        error:
          'Wayland RemoteDesktop input permission is not active. Accept RemoteDesktop control once on the Share prompt.',
      };
    }

    try {
      const dynamicTimeoutMs =
        step.kind === 'type_text'
          ? Math.min(60_000, Math.max(12_000, String(step.text || '').length * 10 + 5_000))
          : 10_000;
      const res = await this.sendCommand({ cmd: 'INPUT', ...step }, dynamicTimeoutMs);
      return {
        ok: Boolean(res.ok),
        message: res.message,
        error: res.error,
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Wayland input execution failed.',
      };
    }
  }

  public stop(): void {
    this.dispose();
  }

  public dispose(): void {
    this.disposed = true;
    const child = this.child;
    this.child = null;
    this.rejectAllPending('Wayland helper disposed');
    if (child && !child.killed) {
      try {
        if (!child.stdin.destroyed && child.stdin.writable) {
          child.stdin.write('QUIT\n', () => {});
        }
      } catch {
        // ignore write errors during shutdown
      }
      setTimeout(() => {
        if (!child.killed) {
          child.kill('SIGTERM');
        }
      }, 200);
    }
  }
}

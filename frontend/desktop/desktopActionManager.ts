/**
 * Central desktop action manager.
 *
 * All high-level desktop operations are funnelled through a single serial
 * queue so two requests can never drive the same window, file or terminal at
 * the same time. This is the coordination point that prevents conflicting
 * independent actions across applications.
 */

export interface DesktopActionManagerStatus {
  busy: boolean;
  currentTask: string | null;
  currentTaskId: string | null;
  queued: number;
  stopped: boolean;
}

interface QueuedTask {
  id: string;
  description: string;
  run: () => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
}

export class DesktopActionManager {
  private queue: QueuedTask[] = [];
  private active: { id: string; description: string } | null = null;
  private stopped = false;
  private sequence = 0;

  public enqueue<T>(description: string, run: () => Promise<T>): Promise<T> {
    if (this.stopped) {
      return Promise.reject(
        new Error('Desktop actions are stopped. Resume the action manager before continuing.')
      );
    }
    return new Promise<T>((resolve, reject) => {
      this.queue.push({
        id: `task_${Date.now().toString(36)}_${++this.sequence}`,
        description: description.trim().slice(0, 200) || 'Desktop action',
        run: run as () => Promise<unknown>,
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      void this.drain();
    });
  }

  private async drain(): Promise<void> {
    if (this.active || this.queue.length === 0) return;
    const task = this.queue.shift()!;
    this.active = { id: task.id, description: task.description };
    try {
      const result = await task.run();
      task.resolve(result);
    } catch (error) {
      task.reject(error);
    } finally {
      this.active = null;
      if (this.queue.length > 0) void this.drain();
    }
  }

  /**
   * Halt queued work immediately. The currently executing task is signalled
   * through the lower-level emergency-stop path; the UI can call resume().
   */
  public emergencyStop(): { cancelled: number; activeTaskId: string | null } {
    this.stopped = true;
    const cancelled = this.queue.length;
    const pending = this.queue.splice(0, this.queue.length);
    for (const task of pending) {
      task.reject(new Error('Desktop action cancelled by emergency stop.'));
    }
    return { cancelled, activeTaskId: this.active?.id ?? null };
  }

  public resume(): void {
    this.stopped = false;
    if (this.queue.length > 0) void this.drain();
  }

  public getStatus(): DesktopActionManagerStatus {
    return {
      busy: Boolean(this.active),
      currentTask: this.active?.description ?? null,
      currentTaskId: this.active?.id ?? null,
      queued: this.queue.length,
      stopped: this.stopped,
    };
  }
}

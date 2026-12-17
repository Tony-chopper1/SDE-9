import type { ApplicationContextState } from '../applicationContext';
import type { DesktopApplication } from '../applicationRegistry';
import type { UniversalFileSystemEngine, UniversalFileOperation } from '../universalFileSystem';
import type { WaylandAtspiWindow } from '../waylandDesktopAgent';

/**
 * Shared contract for modular application adapters.
 *
 * Adapters describe intent as a small plan of generic steps. The central
 * desktop engine executes those steps so adapters never bypass permissions,
 * verification, input arbitration or audit logging.
 */

export interface CommandResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  exitCode?: number;
  error?: string;
}

export interface AdapterState {
  application: DesktopApplication;
  window?: WaylandAtspiWindow;
  context: ApplicationContextState;
}

export interface AdapterActionRequest {
  action: string;
  params?: Record<string, unknown>;
}

export type AdapterPlanStep =
  | { type: 'focus'; appQuery?: string }
  | { type: 'launch'; appQuery?: string; filePath?: string }
  | { type: 'open_url'; url: string; appQuery?: string }
  | { type: 'click_control'; label: string; appQuery?: string }
  | { type: 'click'; x: number; y: number; button?: 'left' | 'right' | 'double' }
  | { type: 'type_text'; text: string }
  | { type: 'hotkey'; shortcut: string }
  | { type: 'scroll'; direction: 'up' | 'down'; amount?: number }
  | { type: 'wait'; ms: number }
  | { type: 'file'; operation: UniversalFileOperation }
  | {
      type: 'run_command';
      command: string;
      args?: string[];
      cwd?: string;
      timeoutMs?: number;
    }
  | { type: 'verify_window_title'; contains: string; timeoutMs?: number }
  | { type: 'set_context'; patch: Partial<ApplicationContextState> };

export interface AdapterPlan {
  steps: AdapterPlanStep[];
  expectedResult?: string;
}

export interface AdapterServices {
  files: UniversalFileSystemEngine;
  runCommand: (
    command: string,
    args?: string[],
    options?: { cwd?: string; timeoutMs?: number }
  ) => Promise<CommandResult>;
}

export interface ApplicationAdapter {
  readonly id: string;
  readonly capabilities: string[];
  readonly priority?: number;
  supports(application: DesktopApplication): boolean;
  planAction?(
    request: AdapterActionRequest,
    state: AdapterState,
    services: AdapterServices
  ): Promise<AdapterPlan> | AdapterPlan;
  extractContext?(
    state: AdapterState,
    services: AdapterServices
  ): Partial<ApplicationContextState>;
}

export function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value.trim() : fallback;
}

export function asNumber(value: unknown, fallback = 0): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function asBoolean(value: unknown, fallback = false): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

export function planError(message: string): AdapterPlan {
  return {
    steps: [],
    expectedResult: `ERROR: ${message}`,
  };
}

import type { ApplicationAdapter, AdapterActionRequest, AdapterPlan, AdapterState } from './types';
import { asString } from './types';

/**
 * Terminal adapter. Layer 1 CLI execution is used for reliable command results,
 * while the application window remains available for interactive work.
 *
 * The command itself is executed by the central action manager, which applies
 * dangerous-command permission checks and records the result in the audit log.
 */
export function createTerminalAdapter(): ApplicationAdapter {
  return {
    id: 'terminal',
    priority: 25,
    capabilities: ['terminal_interaction', 'read_accessible_content', 'approved_ui_input'],
    supports: (application) => application.categories.includes('TerminalEmulator'),
    extractContext(state) {
      const title = state.window?.windowTitle || '';
      if (!title) return {};
      const patch: { activeWindowTitle?: string } = { activeWindowTitle: title };
      return patch;
    },
    planAction(request: AdapterActionRequest, state: AdapterState): AdapterPlan {
      const params = request.params || {};
      switch (request.action) {
        case 'open_terminal':
        case 'focus':
          return {
            steps: [{ type: 'focus' }],
            expectedResult: `${state.application.displayName} focused.`,
          };
        case 'run_command':
        case 'execute': {
          const command = asString(params.command) || asString(params.text);
          if (!command) throw new Error('A command is required.');
          const cwd =
            asString(params.cwd) ||
            state.context.terminalCwd ||
            state.context.workspacePath ||
            undefined;
          return {
            steps: [
              {
                type: 'run_command',
                command: 'bash',
                args: ['-lc', command],
                cwd,
                timeoutMs: Number(params.timeoutMs) || 120_000,
              },
              ...(cwd
                ? ([{ type: 'set_context', patch: { terminalCwd: cwd } }] as AdapterPlan['steps'])
                : []),
            ],
            expectedResult: `Command executed in ${cwd || 'the default directory'}.`,
          };
        }
        case 'set_cwd': {
          const cwd = asString(params.cwd) || asString(params.path);
          if (!cwd) throw new Error('A working directory is required.');
          return {
            steps: [{ type: 'set_context', patch: { terminalCwd: cwd } }],
            expectedResult: `Terminal context set to ${cwd}.`,
          };
        }
        case 'read_output':
        case 'inspect_state':
          return { steps: [], expectedResult: 'Visible terminal output from the accessibility tree.' };
        default:
          throw new Error(`Unsupported terminal action '${request.action}'.`);
      }
    },
  };
}

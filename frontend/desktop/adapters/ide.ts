import * as path from 'path';

import type { ApplicationAdapter, AdapterActionRequest, AdapterPlan, AdapterServices, AdapterState } from './types';
import { asString } from './types';

/**
 * IDE / code-editor adapter.
 *
 * It is intentionally not tied to a product name. Any application that
 * advertises a development/IDE category receives workspace, file and terminal
 * support, including Antigravity and VS Code.
 */

function workspaceCandidates(state: AdapterState): string[] {
  const title = state.window?.windowTitle || '';
  const segments = title
    .split(/\s+[—–-]\s+|\s+\|\s+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 1 && !/^(?:untitled|welcome|new file)$/i.test(part));
  return [
    state.context.workspacePath,
    state.context.activeFilePath ? path.dirname(state.context.activeFilePath) : undefined,
    ...segments.reverse(),
  ].filter((value): value is string => Boolean(value));
}

function resolveWorkspace(
  request: AdapterActionRequest,
  state: AdapterState,
  services: AdapterServices
): string | null {
  const params = request.params || {};
  const explicit = asString(params.projectPath) || asString(params.project) || asString(params.path);
  if (explicit) {
    return services.files.resolveExisting(explicit) ?? null;
  }
  for (const candidate of workspaceCandidates(state)) {
    const resolved = services.files.resolveExisting(candidate);
    if (resolved) return resolved;
  }
  return null;
}

export function createIdeAdapter(): ApplicationAdapter {
  return {
    id: 'ide',
    priority: 30,
    capabilities: ['edit_documents', 'terminal_interaction', 'manage_files'],
    supports: (application) =>
      application.categories.includes('IDE') ||
      application.categories.includes('Development'),
    extractContext(state) {
      const patch: Record<string, string> = {};
      const title = state.window?.windowTitle;
      if (title) {
        const parts = title.split(/\s+[—–-]\s+|\s+\|\s+/).map((part) => part.trim());
        const filePart = parts.find((part) => /\.[a-z0-9]{1,8}$/i.test(part));
        if (filePart) patch.activeFilePath = filePart;
      }
      return patch;
    },
    planAction(request, state, services): AdapterPlan {
      const params = request.params || {};
      switch (request.action) {
        case 'open_project':
        case 'open_workspace': {
          const workspace = resolveWorkspace(request, state, services);
          if (!workspace) {
            throw new Error(
              'Could not resolve the project folder. Provide an absolute path or name an existing project folder.'
            );
          }
          return {
            steps: [
              { type: 'launch', appQuery: state.application.displayName, filePath: workspace },
              { type: 'wait', ms: 700 },
              { type: 'verify_window_title', contains: path.basename(workspace) },
              { type: 'set_context', patch: { workspacePath: workspace } },
            ],
            expectedResult: `Project ${path.basename(workspace)} opened in ${state.application.displayName}.`,
          };
        }

        case 'open_file': {
          const query = asString(params.path) || asString(params.file) || asString(params.pathQuery);
          const file = services.files.resolveExisting(query);
          if (!file) {
            throw new Error(`Could not resolve file '${query}'.`);
          }
          return {
            steps: [
              { type: 'launch', appQuery: state.application.displayName, filePath: file },
              { type: 'wait', ms: 500 },
              { type: 'verify_window_title', contains: path.basename(file) },
              { type: 'set_context', patch: { activeFilePath: file } },
            ],
            expectedResult: `${path.basename(file)} opened.`,
          };
        }

        case 'create_file': {
          const filePath = asString(params.path) || asString(params.filename) || asString(params.pathQuery);
          if (!filePath) throw new Error('A file path is required.');
          const resolved = services.files.resolveDestination(filePath, asString(params.parentDir) || null);
          if (!resolved) throw new Error(`Refused to create '${filePath}' outside the workspace.`);
          return {
            steps: [
              {
                type: 'file',
                operation: {
                  type: 'create_file',
                  pathQuery: resolved,
                  content: asString(params.content),
                  overwrite: Boolean(params.overwrite),
                },
              },
              { type: 'launch', appQuery: state.application.displayName, filePath: resolved },
              { type: 'set_context', patch: { activeFilePath: resolved } },
            ],
            expectedResult: `${path.basename(resolved)} created and opened.`,
          };
        }

        case 'edit_file':
        case 'write_file': {
          const query =
            asString(params.path) ||
            asString(params.pathQuery) ||
            state.context.activeFilePath ||
            '';
          const resolved = services.files.resolveExisting(query);
          if (!resolved) throw new Error(`Could not resolve file '${query}'.`);
          return {
            steps: [
              {
                type: 'file',
                operation: {
                  type: 'edit_file',
                  pathQuery: resolved,
                  content: asString(params.content),
                  append: Boolean(params.append),
                },
              },
              { type: 'launch', appQuery: state.application.displayName, filePath: resolved },
              { type: 'set_context', patch: { activeFilePath: resolved } },
            ],
            expectedResult: `${path.basename(resolved)} saved.`,
          };
        }

        case 'run_command':
        case 'run_in_terminal': {
          const command = asString(params.command) || asString(params.text);
          if (!command) throw new Error('A command is required.');
          const cwd =
            asString(params.cwd) ||
            state.context.workspacePath ||
            (state.context.activeFilePath ? path.dirname(state.context.activeFilePath) : undefined);
          return {
            steps: [
              {
                type: 'run_command',
                command: 'bash',
                args: ['-lc', command],
                cwd,
                timeoutMs: Number(params.timeoutMs) || 120_000,
              },
            ],
            expectedResult: `Command executed in ${cwd || 'the default working directory'}.`,
          };
        }

        case 'search_in_project': {
          const query = asString(params.query);
          if (!query) throw new Error('A search query is required.');
          const root = resolveWorkspace(request, state, services) || undefined;
          return {
            steps: [
              {
                type: 'file',
                operation: {
                  type: 'search_files',
                  pathQuery: root,
                  query,
                  maxDepth: 6,
                  maxResults: 80,
                },
              },
            ],
            expectedResult: `Search results for '${query}'.`,
          };
        }

        case 'inspect_state':
        case 'read_state':
          return { steps: [], expectedResult: 'Current IDE state.' };

        default:
          throw new Error(`Unsupported IDE action '${request.action}'.`);
      }
    },
  };
}

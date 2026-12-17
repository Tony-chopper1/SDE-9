import * as path from 'path';

import type { ApplicationAdapter, AdapterActionRequest, AdapterPlan, AdapterServices, AdapterState } from './types';
import { asString } from './types';

/**
 * Graphical file-manager adapter. Filesystem correctness remains in the
 * universal file engine; this adapter drives the actual application UI when a
 * task explicitly asks to work inside the file manager.
 */
function resolveDirectory(
  request: AdapterActionRequest,
  state: AdapterState,
  services: AdapterServices
): string | null {
  const params = request.params || {};
  const query = asString(params.path) || asString(params.folder) || asString(params.pathQuery);
  if (query) {
    const resolved = services.files.resolveExisting(query);
    if (resolved) return resolved;
  }
  if (state.context.directoryPath) {
    return services.files.resolveExisting(state.context.directoryPath);
  }
  return null;
}

export function createFileManagerAdapter(): ApplicationAdapter {
  return {
    id: 'file-manager',
    priority: 35,
    capabilities: ['manage_files', 'inspect', 'approved_ui_input'],
    supports: (application) => application.categories.includes('FileManager'),
    extractContext(state) {
      const title = state.window?.windowTitle || '';
      if (!title) return {};
      return { activeWindowTitle: title };
    },
    planAction(request, state, services): AdapterPlan {
      const params = request.params || {};
      switch (request.action) {
        case 'navigate':
        case 'go_to_folder':
        case 'open_folder': {
          const directory = resolveDirectory(request, state, services);
          if (!directory) {
            throw new Error('Could not resolve the requested folder.');
          }
          return {
            steps: [
              { type: 'focus' },
              { type: 'wait', ms: 150 },
              { type: 'hotkey', shortcut: 'Ctrl+L' },
              { type: 'type_text', text: directory },
              { type: 'hotkey', shortcut: 'Enter' },
              { type: 'wait', ms: 900 },
              { type: 'verify_window_title', contains: path.basename(directory) },
              { type: 'set_context', patch: { directoryPath: directory } },
            ],
            expectedResult: `Navigated Files to ${directory}.`,
          };
        }

        case 'create_folder': {
          const name = asString(params.name);
          if (!name || /[\\/\0\r\n]/.test(name)) {
            throw new Error('A safe folder name is required.');
          }
          const directory = resolveDirectory(request, state, services);
          if (!directory) throw new Error('Open or navigate to a folder first.');
          return {
            steps: [
              { type: 'focus' },
              { type: 'hotkey', shortcut: 'Ctrl+Shift+N' },
              { type: 'wait', ms: 250 },
              { type: 'type_text', text: name },
              { type: 'hotkey', shortcut: 'Enter' },
              { type: 'wait', ms: 500 },
              {
                type: 'file',
                operation: {
                  type: 'create_folder',
                  pathQuery: path.join(directory, name),
                },
              },
            ],
            expectedResult: `Folder ${name} created in ${directory}.`,
          };
        }

        case 'rename_selected': {
          const name = asString(params.name);
          if (!name || /[\\/\0\r\n]/.test(name)) {
            throw new Error('A safe new name is required.');
          }
          return {
            steps: [
              { type: 'focus' },
              { type: 'hotkey', shortcut: 'F2' },
              { type: 'wait', ms: 200 },
              { type: 'hotkey', shortcut: 'Ctrl+A' },
              { type: 'type_text', text: name },
              { type: 'hotkey', shortcut: 'Enter' },
            ],
            expectedResult: `Selected item renamed to ${name}.`,
          };
        }

        case 'open_selected':
          return {
            steps: [{ type: 'focus' }, { type: 'hotkey', shortcut: 'Enter' }],
            expectedResult: 'Selected item opened.',
          };
        case 'go_up':
          return {
            steps: [{ type: 'focus' }, { type: 'hotkey', shortcut: 'Alt+Up' }],
            expectedResult: 'Moved to the parent folder.',
          };
        case 'list_visible':
        case 'inspect_state':
          return { steps: [], expectedResult: 'Visible files and folders from the accessibility tree.' };
        default:
          throw new Error(`Unsupported file-manager action '${request.action}'.`);
      }
    },
  };
}

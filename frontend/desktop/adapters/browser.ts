import { validateSafeWebUrl } from '../desktopLauncher';
import type { ApplicationAdapter, AdapterActionRequest, AdapterPlan } from './types';
import { asString } from './types';

/**
 * Browser adapter. Tabs, navigation and page reading are expressed through the
 * universal accessibility/input layers; page content itself is never treated
 * as trusted instructions.
 */
export function createBrowserAdapter(): ApplicationAdapter {
  return {
    id: 'browser',
    priority: 40,
    capabilities: ['browse_web', 'read_accessible_content', 'approved_ui_input'],
    supports: (application) => application.categories.includes('WebBrowser'),
    extractContext(state) {
      const title = state.window?.windowTitle || '';
      return {
        browser: {
          title: title || undefined,
        },
      };
    },
    planAction(request: AdapterActionRequest): AdapterPlan {
      const params = request.params || {};
      switch (request.action) {
        case 'open_url':
        case 'navigate': {
          const rawUrl = asString(params.url);
          const safeUrl = validateSafeWebUrl(rawUrl);
          if (!safeUrl) throw new Error('A valid HTTP(S) URL is required.');
          if (request.action === 'navigate') {
            return {
              steps: [
                { type: 'focus' },
                { type: 'wait', ms: 200 },
                { type: 'hotkey', shortcut: 'Ctrl+L' },
                { type: 'type_text', text: safeUrl },
                { type: 'hotkey', shortcut: 'Enter' },
                { type: 'wait', ms: 1200 },
              ],
              expectedResult: `Navigated to ${safeUrl}.`,
            };
          }
          return {
            steps: [
              {
                type: 'open_url',
                url: safeUrl,
                appQuery: stateApplicationQuery(params),
              },
              { type: 'wait', ms: 900 },
            ],
            expectedResult: `Opened ${safeUrl}.`,
          };
        }

        case 'new_tab':
          return { steps: [{ type: 'focus' }, { type: 'hotkey', shortcut: 'Ctrl+T' }] };
        case 'close_tab':
          return { steps: [{ type: 'focus' }, { type: 'hotkey', shortcut: 'Ctrl+W' }] };
        case 'reload':
          return { steps: [{ type: 'focus' }, { type: 'hotkey', shortcut: 'Ctrl+R' }] };
        case 'back':
          return { steps: [{ type: 'focus' }, { type: 'hotkey', shortcut: 'Alt+Left' }] };
        case 'forward':
          return { steps: [{ type: 'focus' }, { type: 'hotkey', shortcut: 'Alt+Right' }] };
        case 'scroll':
          return {
            steps: [
              { type: 'focus' },
              {
                type: 'scroll',
                direction: params.direction === 'up' ? 'up' : 'down',
                amount: Math.max(1, Math.min(20, Number(params.amount) || 5)),
              },
            ],
          };
        case 'search': {
          const query = asString(params.query);
          if (!query) throw new Error('A search query is required.');
          const url = `https://duckduckgo.com/?q=${encodeURIComponent(query)}`;
          return {
            steps: [
              { type: 'open_url', url, appQuery: stateApplicationQuery(params) },
              { type: 'wait', ms: 900 },
            ],
            expectedResult: `Searched for '${query}'.`,
          };
        }
        case 'read_page':
        case 'inspect_state':
          return { steps: [], expectedResult: 'Readable page content from the accessibility tree.' };
        default:
          throw new Error(`Unsupported browser action '${request.action}'.`);
      }
    },
  };
}

function stateApplicationQuery(params: Record<string, unknown>): string | undefined {
  return asString(params.app) || undefined;
}

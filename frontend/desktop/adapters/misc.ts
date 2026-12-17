import * as path from 'path';

import type { ApplicationAdapter, AdapterPlan } from './types';
import { asString } from './types';

/* -------------------------------------------------------------------------- */
/* Office documents                                                           */
/* -------------------------------------------------------------------------- */

export function createOfficeAdapter(): ApplicationAdapter {
  return {
    id: 'office',
    priority: 20,
    capabilities: ['edit_documents', 'inspect', 'approved_ui_input'],
    supports: (application) =>
      application.categories.includes('Office') ||
      application.categories.includes('WordProcessor') ||
      application.categories.includes('Spreadsheet'),
    planAction(request, state, services): AdapterPlan {
      const params = request.params || {};
      switch (request.action) {
        case 'open_document': {
          const query = asString(params.path) || asString(params.document);
          const file = services.files.resolveExisting(query);
          if (!file) throw new Error(`Could not resolve document '${query}'.`);
          return {
            steps: [
              { type: 'launch', appQuery: state.application.displayName, filePath: file },
              { type: 'wait', ms: 900 },
              { type: 'verify_window_title', contains: path.basename(file) },
            ],
            expectedResult: `${path.basename(file)} opened.`,
          };
        }
        case 'create_document': {
          const query = asString(params.path) || asString(params.filename);
          if (!query) throw new Error('A document path is required.');
          const file = services.files.resolveDestination(query, asString(params.parentDir) || null);
          if (!file) throw new Error('Document path is outside the allowed workspace.');
          return {
            steps: [
              {
                type: 'file',
                operation: {
                  type: 'create_file',
                  pathQuery: file,
                  content: asString(params.content),
                  overwrite: Boolean(params.overwrite),
                },
              },
              { type: 'launch', appQuery: state.application.displayName, filePath: file },
              { type: 'wait', ms: 900 },
            ],
            expectedResult: `${path.basename(file)} created.`,
          };
        }
        case 'extract_text': {
          const query = asString(params.path) || asString(params.document);
          const file = services.files.resolveExisting(query);
          if (!file) throw new Error(`Could not resolve document '${query}'.`);
          return {
            steps: [{ type: 'file', operation: { type: 'extract_text', pathQuery: file } }],
            expectedResult: 'Document text extracted.',
          };
        }
        case 'insert_text':
          return {
            steps: [
              { type: 'focus' },
              { type: 'type_text', text: asString(params.text) },
            ],
            expectedResult: 'Text inserted into the document.',
          };
        case 'inspect_state':
          return { steps: [], expectedResult: 'Document content from the accessibility tree.' };
        default:
          throw new Error(`Unsupported office action '${request.action}'.`);
      }
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Media players (MPRIS / D-Bus, Layer 1)                                     */
/* -------------------------------------------------------------------------- */

const MPRIS_METHODS: Record<string, string> = {
  play_pause: 'PlayPause',
  play: 'Play',
  pause: 'Pause',
  stop: 'Stop',
  next: 'Next',
  previous: 'Previous',
};

function mprisScript(method: string, extraArg?: string): string {
  return [
    'set -e',
    'NAME=$(dbus-send --session --dest=org.freedesktop.DBus --type=method_call --print-reply /org/freedesktop/DBus org.freedesktop.DBus.ListNames 2>/dev/null | grep -o \'org\\.mpris\\.MediaPlayer2\\.[^"]*\' | head -n 1 || true)',
    'if [ -z "$NAME" ]; then echo "no_mpris_player" >&2; exit 3; fi',
    `gdbus call --session --dest "$NAME" --object-path /org/mpris/MediaPlayer2 --method org.mpris.MediaPlayer2.Player.${method}${
      extraArg ? ` ${extraArg}` : ''
    }`,
  ].join('\n');
}

export function createMediaAdapter(): ApplicationAdapter {
  return {
    id: 'media',
    priority: 20,
    capabilities: ['media_control', 'inspect'],
    supports: (application) =>
      application.categories.includes('AudioVideo') ||
      application.categories.includes('Audio') ||
      application.categories.includes('Video') ||
      application.categories.includes('Player'),
    planAction(request): AdapterPlan {
      const params = request.params || {};
      const action = request.action === 'media_control' ? asString(params.command) : request.action;
      if (action === 'seek') {
        const offsetSeconds = Number(params.offsetSeconds);
        if (!Number.isFinite(offsetSeconds)) throw new Error('A numeric seek offset is required.');
        return {
          steps: [
            {
              type: 'run_command',
              command: 'bash',
              args: ['-lc', mprisScript('Seek', String(Math.round(offsetSeconds * 1_000_000)))],
              timeoutMs: 10_000,
            },
          ],
          expectedResult: `Seeked by ${offsetSeconds}s.`,
        };
      }
      const method = MPRIS_METHODS[action];
      if (!method) {
        throw new Error(`Unsupported media action '${action}'.`);
      }
      return {
        steps: [
          {
            type: 'run_command',
            command: 'bash',
            args: ['-lc', mprisScript(method)],
            timeoutMs: 10_000,
          },
        ],
        expectedResult: `Media ${action.replace('_', ' ')} sent through MPRIS.`,
      };
    },
  };
}

/* -------------------------------------------------------------------------- */
/* System settings                                                            */
/* -------------------------------------------------------------------------- */

export function createSettingsAdapter(): ApplicationAdapter {
  return {
    id: 'settings',
    priority: 20,
    capabilities: ['system_settings', 'inspect', 'approved_ui_input'],
    supports: (application) => application.categories.includes('Settings'),
    planAction(request): AdapterPlan {
      const params = request.params || {};
      switch (request.action) {
        case 'open_panel': {
          const panel = asString(params.panel) || asString(params.label);
          if (!panel) throw new Error('A settings panel label is required.');
          return {
            steps: [
              { type: 'focus' },
              { type: 'wait', ms: 200 },
              { type: 'hotkey', shortcut: 'Ctrl+F' },
              { type: 'type_text', text: panel },
              { type: 'wait', ms: 400 },
              { type: 'hotkey', shortcut: 'Enter' },
              { type: 'wait', ms: 700 },
            ],
            expectedResult: `Opened the '${panel}' settings panel.`,
          };
        }
        case 'search_setting':
          return {
            steps: [
              { type: 'focus' },
              { type: 'hotkey', shortcut: 'Ctrl+F' },
              { type: 'type_text', text: asString(params.query) },
            ],
            expectedResult: 'Settings search populated.',
          };
        case 'toggle_setting': {
          const label = asString(params.label);
          if (!label) throw new Error('A setting label is required.');
          return {
            steps: [
              { type: 'focus' },
              { type: 'click_control', label },
            ],
            expectedResult: `Toggled '${label}'.`,
          };
        }
        case 'inspect_state':
          return { steps: [], expectedResult: 'Visible settings from the accessibility tree.' };
        default:
          throw new Error(`Unsupported settings action '${request.action}'.`);
      }
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Calculator                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Small, dependency-free arithmetic evaluator. It accepts numbers, + - * / % ^
 * and parentheses only, so it cannot execute code.
 */
export function evaluateArithmetic(expression: string): number {
  const tokens = expression
    .replace(/\s+/g, '')
    .replace(/[×x]/gi, '*')
    .replace(/÷/g, '/')
    .replace(/,/g, '')
    .match(/\d*\.?\d+|[()+\-*/%^]/g);
  if (!tokens || tokens.length === 0) throw new Error('Empty expression.');
  let index = 0;

  const peek = (): string | undefined => tokens[index];
  const consume = (): string => {
    const token = tokens[index];
    index += 1;
    return token;
  };

  const parsePrimary = (): number => {
    const token = peek();
    if (token === '(') {
      consume();
      const value = parseExpression();
      if (peek() !== ')') throw new Error('Missing closing parenthesis.');
      consume();
      return value;
    }
    if (token === '-' || token === '+') {
      consume();
      const value = parsePrimary();
      return token === '-' ? -value : value;
    }
    if (!token || !/^\d*\.?\d+$/.test(token)) {
      throw new Error(`Unexpected token '${token ?? 'end'}' in expression.`);
    }
    consume();
    return Number(token);
  };

  const parsePower = (): number => {
    const base = parsePrimary();
    if (peek() === '^') {
      consume();
      return base ** parsePower();
    }
    return base;
  };

  const parseTerm = (): number => {
    let value = parsePower();
    while (peek() === '*' || peek() === '/' || peek() === '%') {
      const operator = consume();
      const right = parsePower();
      if ((operator === '/' || operator === '%') && right === 0) {
        throw new Error('Division by zero.');
      }
      value =
        operator === '*' ? value * right : operator === '/' ? value / right : value % right;
    }
    return value;
  };

  const parseExpression = (): number => {
    let value = parseTerm();
    while (peek() === '+' || peek() === '-') {
      const operator = consume();
      const right = parseTerm();
      value = operator === '+' ? value + right : value - right;
    }
    return value;
  };

  const result = parseExpression();
  if (index !== tokens.length) throw new Error('Unexpected trailing input.');
  if (!Number.isFinite(result)) throw new Error('Result is not a finite number.');
  return result;
}

export function createCalculatorAdapter(): ApplicationAdapter {
  return {
    id: 'calculator',
    priority: 20,
    capabilities: ['calculate', 'inspect', 'approved_ui_input'],
    supports: (application) => application.categories.includes('Calculator'),
    planAction(request): AdapterPlan {
      if (request.action !== 'calculate' && request.action !== 'evaluate') {
        throw new Error(`Unsupported calculator action '${request.action}'.`);
      }
      const params = request.params || {};
      const expression = asString(params.expression) || asString(params.text);
      if (!expression) throw new Error('An expression is required.');
      const result = evaluateArithmetic(expression);
      return {
        steps: [
          { type: 'focus' },
          { type: 'wait', ms: 150 },
          { type: 'hotkey', shortcut: 'Ctrl+A' },
          { type: 'type_text', text: expression },
          { type: 'hotkey', shortcut: 'Enter' },
          { type: 'wait', ms: 300 },
        ],
        expectedResult: `Calculator evaluated ${expression} = ${result}.`,
      };
    },
  };
}

import type { ApplicationAdapter, AdapterActionRequest, AdapterPlan } from './types';
import { asNumber, asString } from './types';

/**
 * Generic adapter used when no application-specific adapter claims the app.
 * It still exposes the universal interaction primitives, so an unknown
 * application is handled gracefully instead of failing outright.
 */
export function createGenericAdapter(): ApplicationAdapter {
  return {
    id: 'desktop-generic',
    priority: -100,
    capabilities: [
      'launch',
      'focus',
      'inspect',
      'read_accessible_content',
      'approved_ui_input',
    ],
    supports: () => true,
    planAction(request: AdapterActionRequest): AdapterPlan {
      const params = request.params || {};
      switch (request.action) {
        case 'focus':
          return { steps: [{ type: 'focus', appQuery: asString(params.app) || undefined }] };
        case 'launch':
          return {
            steps: [
              {
                type: 'launch',
                appQuery: asString(params.app) || undefined,
                filePath: asString(params.filePath) || undefined,
              },
            ],
          };
        case 'click':
          return {
            steps: [
              {
                type: 'click',
                x: asNumber(params.x),
                y: asNumber(params.y),
                button:
                  params.button === 'right' || params.button === 'double'
                    ? params.button
                    : 'left',
              },
            ],
          };
        case 'click_control':
          return {
            steps: [
              {
                type: 'click_control',
                label: asString(params.label),
                appQuery: asString(params.app) || undefined,
              },
            ],
          };
        case 'type_text':
          return { steps: [{ type: 'type_text', text: asString(params.text) }] };
        case 'hotkey':
          return { steps: [{ type: 'hotkey', shortcut: asString(params.shortcut) }] };
        case 'scroll':
          return {
            steps: [
              {
                type: 'scroll',
                direction: params.direction === 'up' ? 'up' : 'down',
                amount: Math.max(1, Math.min(20, asNumber(params.amount, 3))),
              },
            ],
          };
        default:
          throw new Error(`Action '${request.action}' is not supported by the generic adapter.`);
      }
    },
  };
}

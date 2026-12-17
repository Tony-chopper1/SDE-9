import { ApplicationAdapterRegistry } from '../applicationRegistry';
import { createBrowserAdapter } from './browser';
import { createFileManagerAdapter } from './fileManager';
import { createGenericAdapter } from './generic';
import { createIdeAdapter } from './ide';
import {
  createCalculatorAdapter,
  createMediaAdapter,
  createOfficeAdapter,
  createSettingsAdapter,
  evaluateArithmetic,
} from './misc';
import { createTerminalAdapter } from './terminal';

/**
 * Built-in modular adapter set.
 *
 * New adapters can be registered by calling `register()` on the registry at
 * runtime (or by extending this list) without touching the Master Agent, the
 * central action manager or the universal desktop engine.
 */
export function createDefaultAdapterRegistry(): ApplicationAdapterRegistry {
  const registry = new ApplicationAdapterRegistry();
  registry.register(createBrowserAdapter());
  registry.register(createIdeAdapter());
  registry.register(createFileManagerAdapter());
  registry.register(createTerminalAdapter());
  registry.register(createOfficeAdapter());
  registry.register(createMediaAdapter());
  registry.register(createSettingsAdapter());
  registry.register(createCalculatorAdapter());
  registry.register(createGenericAdapter());
  return registry;
}

export * from './types';
export {
  createBrowserAdapter,
  createFileManagerAdapter,
  createGenericAdapter,
  createIdeAdapter,
  createTerminalAdapter,
  createOfficeAdapter,
  createMediaAdapter,
  createSettingsAdapter,
  createCalculatorAdapter,
  evaluateArithmetic,
};

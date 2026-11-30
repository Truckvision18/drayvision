import type { AppConfig } from '../../../config/index.js';
import { mockTolls } from './mock.js';
import { TollsmartTolls } from './tollsmart.js';
import type { TollProvider } from './types.js';

export type TollProviderFactory = (env: NodeJS.ProcessEnv, config: AppConfig) => TollProvider;

/**
 * Toll provider registry: config `providers.tolls` → adapter. A second vendor (if Tollsmart's
 * commercial terms don't work) is one adapter file passing test/toll-provider.contract.ts, one
 * `registerTollProvider` line here, and a config value — route code is untouched.
 */
const TOLL_PROVIDERS = new Map<string, TollProviderFactory>([
  ['mock', () => mockTolls],
  ['tollsmart', (env) => new TollsmartTolls(env)],
]);

export function registerTollProvider(name: string, factory: TollProviderFactory): void {
  TOLL_PROVIDERS.set(name, factory);
}

export function knownTollProviders(): string[] {
  return [...TOLL_PROVIDERS.keys()];
}

export function createTollProvider(name: string, env: NodeJS.ProcessEnv, config: AppConfig): TollProvider {
  const factory = TOLL_PROVIDERS.get(name);
  if (!factory) throw new Error(`providers.tolls = "${name}" is not a registered toll provider (known: ${knownTollProviders().join(', ')})`);
  return factory(env, config);
}

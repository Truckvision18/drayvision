import type { AppConfig } from '../../config/index.js';
import { GoogleImagery, Ny511Cameras, Ny511Traffic } from './live-stubs.js';
import { mockCameras, mockImagery, mockRouting, mockTraffic } from './mock.js';
import { createTollProvider } from './tolls/registry.js';
import type { Providers, RoutingProvider } from './types.js';
import { ValhallaRouting } from './valhalla.js';

export * from './types.js';
export { mockProviders } from './mock.js';
export { createTollProvider, knownTollProviders, registerTollProvider } from './tolls/registry.js';

export class RoutingEngineNotBuiltError extends Error {}

/**
 * Routing-engine registry: config `providers.routing` → adapter. Adding GraphHopper means
 * writing an adapter that passes test/routing-engine.contract.ts and adding it here.
 */
const ROUTING_ENGINES: Record<AppConfig['providers']['routing'], (config: AppConfig, env: NodeJS.ProcessEnv, opts: RoutingOpts) => RoutingProvider> = {
  mock: () => mockRouting,
  valhalla: (config, env, opts) =>
    new ValhallaRouting({
      baseUrl: env.VALHALLA_URL || config.routing.defaultValhallaUrl,
      timeoutMs: config.routing.timeoutMs,
      maxAlternates: config.routing.engineMaxAlternates,
      truckCosting: config.routing.truckCosting,
      graphVersion: opts.routingGraphVersion ?? 'not-built',
      engineVersion: opts.routingEngineVersion ?? null,
    }),
  graphhopper: () => {
    throw new RoutingEngineNotBuiltError(
      'providers.routing = graphhopper: the GraphHopper adapter is the documented fallback and is not built yet. ' +
        'See services/routing/README.md ("Swapping to GraphHopper"); until then use valhalla.',
    );
  },
};

interface RoutingOpts {
  routingGraphVersion?: string;
  routingEngineVersion?: string | null;
}

/** Build providers from config. Missing keys for a selected live provider throw here, at boot. */
export function createProviders(
  config: AppConfig,
  env: NodeJS.ProcessEnv = process.env,
  opts: RoutingOpts = {},
): Providers {
  const p = config.providers;
  return {
    routing: ROUTING_ENGINES[p.routing](config, env, opts),
    tolls: createTollProvider(p.tolls, env, config),
    traffic: p.traffic === 'ny511' ? new Ny511Traffic(env) : mockTraffic,
    cameras: p.cameras === 'ny511' ? new Ny511Cameras(env) : mockCameras,
    imagery: p.imagery === 'google' ? new GoogleImagery(env) : mockImagery,
  };
}

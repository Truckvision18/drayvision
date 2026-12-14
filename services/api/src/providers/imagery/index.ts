import type { AppConfig } from '../../../config/index.js';
import { GoogleStreetViewImagery } from './google-streetview.js';
import { MapillaryImagery } from './mapillary.js';
import { MockImagery } from './mock.js';
import { nodeHttpGet, type HttpGet, type ImageryProviders } from './types.js';

export * from './types.js';
export { MapillaryImagery } from './mapillary.js';
export { GoogleStreetViewImagery, GOOGLE_MAPS_ATTRIBUTION } from './google-streetview.js';
export { MockImagery, mockStreetImage } from './mock.js';
export { StreetLevelImagery, STREET_LEVEL_MESSAGES } from './service.js';

function requireKey(name: string, value: string | undefined): string {
  if (!value) throw new Error(`${name} is required for this imagery provider`);
  return value;
}

/** Build the imagery adapters from config. A selected live adapter without its key fails at boot. */
export function createImagery(config: AppConfig, env: NodeJS.ProcessEnv, http: HttpGet = nodeHttpGet): ImageryProviders {
  const i = config.imagery;
  const common = { timeoutMs: i.timeoutMs, maxImageBytes: i.maxImageBytes };
  const primary =
    config.providers.imagery === 'mapillary'
      ? new MapillaryImagery(requireKey('MAPILLARY_ACCESS_TOKEN', env.MAPILLARY_ACCESS_TOKEN), http, { ...common, baseUrl: i.mapillary.baseUrl, limit: i.mapillary.limit })
      : new MockImagery();
  const env_ = config.environment;
  let fallback = null;
  switch (config.providers.imageryFallback) {
    case 'google':
      if ((env_ === 'pilot' || env_ === 'prod') && !i.google.proxyApprovalRef) {
        throw new Error(
          'providers.imageryFallback = google needs imagery.google.proxyApprovalRef (Google’s written confirmation that serving Street View images through our API is allowed). Leave the fallback at "none" until then.',
        );
      }
      fallback = new GoogleStreetViewImagery(requireKey('GOOGLE_MAPS_API_KEY', env.GOOGLE_MAPS_API_KEY), http, {
        ...common,
        baseUrl: i.google.baseUrl,
        size: i.google.size,
        fovDeg: i.google.fovDeg,
      });
      break;
    case 'mock':
      fallback = new MockImagery('google', undefined, { searchMeter: 'imagery_metadata', imageMeter: 'imagery' });
      break;
    case 'none':
      fallback = null;
      break;
  }
  return { primary, fallback };
}

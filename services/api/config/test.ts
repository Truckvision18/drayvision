import type { AppConfig, DeepPartial } from './types.js';

/** Unit tests: no live keys, no network, no Docker. Every provider is mocked. */
export const test: DeepPartial<AppConfig> = {
  providers: {
    routing: 'mock',
    tolls: 'mock',
    cameras: 'mock',
    imagery: 'mock',
  },
  requiredEnv: [],
  cache: { backend: 'memory' },
  tiles: { source: 'mock' },
  // One deterministic mock feed; tests drive the poller by hand (no timers, no network).
  traffic: {
    pollInProcess: false,
    feeds: [
      {
        id: 'mock',
        adapter: 'mock',
        name: 'Mock traffic feed',
        attribution: 'Mock data',
        enabled: true,
        pollSeconds: 60,
        rateLimit: { calls: 10, perSeconds: 60 },
        rightsId: 'osm',
        options: {},
      },
    ],
  },
};

import type { AppConfig, DeepPartial } from './types.js';

/** Unit tests: no live keys, no network, no Docker. Every provider is mocked. */
export const test: DeepPartial<AppConfig> = {
  // Phase 14: the existing suites run with every feature on; the rollout suites switch it back.
  rollout: { stage: 'NATIONAL', requireCoverage: false, requireCameraAudit: false },
  providers: {
    routing: 'mock',
    tolls: 'mock',
    imagery: 'mock',
  },
  requiredEnv: [],
  cache: { backend: 'memory' },
  tiles: { source: 'mock' },
  // Tests inject the face / plate regions; photos are kept in memory; fixture no-photo zones.
  contributions: {
    redaction: { detector: 'fixture' },
    storage: { backend: 'memory' },
    noPhotoZoneFiles: ['services/api/test/fixtures/no-photo-zones.json'],
  },
  // Phase 12: fixture organic service places (fuel, parking incl. a safety-relevant one, repair, tires, yards).
  sponsored: { directory: { placeFiles: ['services/api/test/fixtures/services/places.json'] } },
  // Fixture terminal directory and a deterministic mock terminal status feed.
  ports: { directoryFiles: ['services/api/test/fixtures/ports/terminals.json'], statusProvider: 'mock' },
  // Fixture cameras of every rights status; fast peer polling (no real waits in tests).
  cameras: { registryFiles: ['services/api/test/fixtures/cameras/registry.json'], peerWaitMs: 200, peerPollMs: 5 },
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

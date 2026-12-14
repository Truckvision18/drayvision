import type { AppConfig, DeepPartial } from './types.js';

export const dev: DeepPartial<AppConfig> = {
  // Tile keys are required according to tiles.source / tiles.delivery (see missingRequiredEnv).
  requiredEnv: ['DATABASE_URL', 'REDIS_URL'],
  // The real registry plus clearly-labelled mock cameras (generated images) so the app has something to show.
  cameras: { registryFiles: ['data/cameras/registry.json', 'data/cameras/registry.dev.json'] },
  budgets: {
    // Developer sandbox ceiling — keeps accidental loops from running up a bill.
    monthlyUsd: { total: 50 },
  },
  // Phase 13: the startup sequence runs in dev too, and no route is planned or validated until it
  // passes; but the map, profiles and directories stay usable before a routing graph is built.
  ops: { readiness: { holdAllUntilReady: false } },
  // Phase 14: dev keeps every feature on (turn-by-turn everywhere, unaudited embeds of the dev
  // registry, sponsored content) so the whole app can be worked on. Pilot / prod refuse this.
  rollout: { stage: 'NATIONAL', requireCoverage: false, requireCameraAudit: false },
};

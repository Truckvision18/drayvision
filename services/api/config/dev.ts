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
};

import type { AppConfig, DeepPartial } from './types.js';
import { pilot } from './pilot.js';

/**
 * Production starts as pilot, with its OWN keys (DRAYVISION_KEYS_ENV=prod) and its OWN budget:
 * `budgets.monthlyUsd.total` is deliberately null, and prod refuses to start until it is set from
 * the pilot's metered actuals (Phase 13 weekly cost reports). It never inherits the pilot budget.
 */
export const prod: DeepPartial<AppConfig> = {
  ...pilot,
  budgets: {
    monthlyUsd: { total: null },
  },
  rateLimits: { windowSeconds: 60 },
};

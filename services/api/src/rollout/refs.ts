import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AppConfig } from '../../config/index.js';
import type { DataBundle } from '../data.js';
import type { RaiseInput } from '../ops/alerts.js';
import { fromRoot } from '../paths.js';
import { GoldenCorpusSchema } from '../safety/golden.js';
import type { RolloutRefs } from './service.js';

/** The golden-route corpus (data/test-routes/corpus.json). */
export const goldenCorpusPath = (config: AppConfig): string => fromRoot(join(config.paths.dataDir, 'test-routes', 'corpus.json'));

/** What data/rollout may refer to: golden cases, the served restriction sources, enabled feeds. */
export function rolloutRefs(config: AppConfig, data: Pick<DataBundle, 'restrictions'>): RolloutRefs {
  const corpus = GoldenCorpusSchema.parse(JSON.parse(readFileSync(goldenCorpusPath(config), 'utf8')));
  return {
    goldenCaseIds: new Set(corpus.cases.map((c) => c.id)),
    restrictionSourceIds: new Set(data.restrictions.current.sources.map((s) => s.source_id)),
    feedIds: new Set(config.traffic.feeds.filter((f) => f.enabled).map((f) => f.id)),
  };
}

/** A rollout file turned unreadable / invalid while running: every route is planning-only meanwhile. */
export const rolloutAlert = (problem: string): RaiseInput => ({
  kind: 'ROLLOUT_DATA_INVALID',
  key: problem.slice(0, 200),
  summary: `Rollout data is invalid — turn-by-turn is paused on every route until it is fixed: ${problem}`,
  details: { problem },
});

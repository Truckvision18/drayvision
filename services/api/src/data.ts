import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FacilitySchema, type Facility } from '@drayvision/shared';
import { z } from 'zod';
import type { AppConfig } from '../config/index.js';
import { fromRoot } from './paths.js';
import { loadRestrictionDatasets, type RestrictionDatasets } from './safety/dataset.js';

const readJson = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'));

function readManifest(dir: string): string {
  const p = join(dir, 'manifest.json');
  return existsSync(p) ? z.object({ datasetVersion: z.string() }).parse(readJson(p)).datasetVersion : 'missing';
}

/**
 * Load every `*.json` record file (excluding manifest / schema files) and validate each record
 * against the shared schema. Invalid safety data fails the boot loudly — it is never skipped.
 */
function loadRecords<S extends z.ZodTypeAny>(dir: string, schema: S): Array<z.output<S>> {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json') && f !== 'manifest.json' && !f.endsWith('.schema.json'))
    .sort()
    .flatMap((f) => {
      const parsed = z.object({ records: z.array(schema) }).safeParse(readJson(join(dir, f)));
      if (!parsed.success) {
        const issues = parsed.error.issues.slice(0, 10).map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
        throw new Error(`Invalid data file ${join(dir, f)}:\n${issues}`);
      }
      return parsed.data.records;
    });
}

export interface DataBundle {
  /** Verified restriction data: the served version + older versions for replay (data/restrictions). */
  restrictions: RestrictionDatasets;
  facilities: Facility[];
  facilitiesVersion: string;
  routingGraphVersion: string;
  /** Region the graph covers, e.g. "nynj-metro" (from the tile build manifest). */
  routingRegion: string;
  /** Engine version the tiles were built for, e.g. "3.9.1". */
  routingEngineVersion: string | null;
  /**
   * Phase 13: sha256 of data-version.json as loaded at startup (null = none). Readiness fails if
   * the file changes under a running process: the engine may now serve a graph it didn't record.
   */
  routingDataVersionSha256: string | null;
}

export function loadData(config: AppConfig): DataBundle {
  const dataDir = fromRoot(config.paths.dataDir);
  const rvFile = fromRoot(config.paths.routingDataVersionFile);
  const rv = existsSync(rvFile)
    ? z.object({ osmExtractDate: z.string(), region: z.string().default('unknown'), valhallaVersion: z.string().optional() }).parse(readJson(rvFile))
    : null;
  return {
    restrictions: loadRestrictionDatasets(join(dataDir, 'restrictions'), config.safety),
    facilities: loadRecords(join(dataDir, 'facilities'), FacilitySchema),
    facilitiesVersion: readManifest(join(dataDir, 'facilities')),
    routingGraphVersion: rv?.osmExtractDate ?? 'not-built',
    routingRegion: rv?.region ?? 'not-built',
    routingEngineVersion: rv?.valhallaVersion ?? null,
    routingDataVersionSha256: existsSync(rvFile) ? createHash('sha256').update(readFileSync(rvFile)).digest('hex') : null,
  };
}

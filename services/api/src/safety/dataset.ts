import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  COVERAGE_NOTICE,
  RestrictionDatasetSchema,
  RestrictionManifestSchema,
  type DatasetSource,
  type Hazard,
  type RestrictionDataset,
} from '@drayvision/shared';
import { RestrictionIndex, type MatchConfig } from './match.js';

/** One restriction dataset version, indexed for matching. */
export interface ActiveDataset {
  version: string;
  region: string;
  sources: DatasetSource[];
  known_gaps: string[];
  records: Hazard[];
  index: RestrictionIndex;
}

export const EMPTY_DATASET_GAP = 'No restriction data is loaded: routes are not checked against any verified restriction.';

export function activate(ds: Pick<RestrictionDataset, 'version' | 'region' | 'sources' | 'known_gaps' | 'records'>, cfg: MatchConfig): ActiveDataset {
  const ids = new Set<string>();
  for (const r of ds.records) {
    if (ids.has(r.id)) throw new Error(`Restriction dataset ${ds.version}: duplicate record id ${r.id}`);
    ids.add(r.id);
  }
  return { version: ds.version, region: ds.region, sources: ds.sources, known_gaps: ds.known_gaps, records: ds.records, index: new RestrictionIndex(ds.records, cfg) };
}

/** Build an in-memory dataset (tests, fixtures). */
export function datasetOf(records: Hazard[], version: string, cfg: MatchConfig, region = 'test'): ActiveDataset {
  return activate({ version, region, sources: [], known_gaps: [COVERAGE_NOTICE], records }, cfg);
}

export const sha256 = (s: string | Buffer): string => createHash('sha256').update(s).digest('hex');

/**
 * The current dataset plus every older version on disk, so a logged validation can be replayed
 * against the exact data that judged it. Older versions are loaded lazily and cached.
 */
export class RestrictionDatasets {
  private readonly cache = new Map<string, ActiveDataset>();

  constructor(
    readonly current: ActiveDataset,
    private readonly loadVersion: (version: string) => ActiveDataset | null = () => null,
  ) {
    this.cache.set(current.version, current);
  }

  get(version: string): ActiveDataset | null {
    const hit = this.cache.get(version);
    if (hit) return hit;
    const loaded = this.loadVersion(version);
    if (loaded) this.cache.set(version, loaded);
    return loaded;
  }

  static of(current: ActiveDataset, others: ActiveDataset[] = []): RestrictionDatasets {
    const byVersion = new Map(others.map((d) => [d.version, d]));
    return new RestrictionDatasets(current, (v) => byVersion.get(v) ?? null);
  }
}

/**
 * Load data/restrictions: manifest.json names the served version; versions/<version>.json holds
 * it. Every file is schema-validated (a record without provenance fails the boot — it is never
 * skipped) and checked against the sha256 the manifest recorded.
 */
export function loadRestrictionDatasets(dir: string, cfg: MatchConfig): RestrictionDatasets {
  const manifestPath = join(dir, 'manifest.json');
  if (!existsSync(manifestPath)) {
    return new RestrictionDatasets(activate({ version: 'missing', region: 'none', sources: [], known_gaps: [EMPTY_DATASET_GAP], records: [] }, cfg));
  }
  const manifest = RestrictionManifestSchema.parse(JSON.parse(readFileSync(manifestPath, 'utf8')));
  const load = (version: string): ActiveDataset | null => {
    const entry = manifest.versions.find((v) => v.version === version);
    if (!entry) return null;
    const raw = readFileSync(join(dir, entry.file));
    if (sha256(raw) !== entry.sha256) throw new Error(`Restriction dataset ${version}: ${entry.file} does not match the sha256 in manifest.json`);
    const parsed = RestrictionDatasetSchema.safeParse(JSON.parse(raw.toString('utf8')));
    if (!parsed.success) {
      const issues = parsed.error.issues.slice(0, 10).map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
      throw new Error(`Invalid restriction dataset ${entry.file}:\n${issues}`);
    }
    if (parsed.data.version !== version) throw new Error(`Restriction dataset ${entry.file} says version ${parsed.data.version}, manifest says ${version}`);
    return activate(parsed.data, cfg);
  };
  const current =
    load(manifest.datasetVersion) ??
    activate({ version: manifest.datasetVersion, region: 'none', sources: [], known_gaps: [EMPTY_DATASET_GAP], records: [] }, cfg);
  return new RestrictionDatasets(current, load);
}

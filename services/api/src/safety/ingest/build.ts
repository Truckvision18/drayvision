import { COVERAGE_NOTICE, RestrictionDatasetSchema, type Hazard, type RestrictionDataset } from '@drayvision/shared';
import { createHash } from 'node:crypto';
import { getRights } from '../../rights/registry.js';
import type { AdapterResult, BBox } from './types.js';

/** Source priority (Phase 5): state DOT first, then municipal lists, reviewed reports, OSM last. */
const PRIORITY = { STATE_DOT: 0, MUNICIPAL: 1, REVIEWED_DRIVER_REPORT: 2, OSM: 3 } as const;

export const DATASET_KNOWN_GAPS = [
  COVERAGE_NOTICE,
  'OpenStreetMap bridge-clearance and truck-restriction coverage is incomplete; OSM tags are the lowest-confidence source and can never clear a route on their own.',
  'Official inventories list the structures their owners report. Structures without coordinates, private structures and temporary works may be missing.',
  'Point records (NBI, NYC DOT) have no road geometry: they match any route within the structure length of the point, in any direction — this over-rejects (e.g. a truck on the bridge deck) until structures are conflated with road geometry.',
];

/** Canonical JSON: object keys sorted, so the same content always hashes and serialises the same way. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v as object)
      .sort()
      .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}

export interface BuildInput {
  region: string;
  bbox: BBox;
  /** Build date (YYYY-MM-DD) — part of the version id; never "now", so builds are reproducible. */
  date: string;
  sources: AdapterResult[];
}

/**
 * Assemble one immutable dataset version. Same inputs + same date ⇒ byte-identical output and
 * the same version id (`<date>.<sha256 prefix of the content>`).
 *
 * Refuses (throws) on: a record without valid provenance (schema), a duplicate id, a rights id
 * missing from the rights registry, or a record whose provenance names another source.
 */
export function buildDataset(input: BuildInput): { dataset: RestrictionDataset; json: string } {
  const sources = [...input.sources].sort((a, b) => PRIORITY[a.meta.source_kind] - PRIORITY[b.meta.source_kind] || a.meta.source_id.localeCompare(b.meta.source_id));
  const records: Hazard[] = [];
  const ids = new Set<string>();
  for (const s of sources) {
    if (!getRights(s.meta.rights_id)) throw new Error(`Source ${s.meta.source_id}: rights id "${s.meta.rights_id}" is not in the rights registry`);
    for (const r of s.records) {
      if (r.provenance.source_id !== s.meta.source_id) throw new Error(`Record ${r.id} claims source ${r.provenance.source_id} inside ${s.meta.source_id}`);
      if (!getRights(r.provenance.rights_id)) throw new Error(`Record ${r.id}: rights id "${r.provenance.rights_id}" is not in the rights registry`);
      if (ids.has(r.id)) throw new Error(`Duplicate restriction record id ${r.id}`);
      ids.add(r.id);
      records.push(r);
    }
  }
  records.sort((a, b) => a.id.localeCompare(b.id));
  const body = {
    region: input.region,
    bbox: input.bbox,
    sources: sources.map((s) => ({
      source_id: s.meta.source_id,
      source_name: s.meta.source_name,
      source_kind: s.meta.source_kind,
      dataset_version: s.meta.dataset_version,
      retrieved_at: s.meta.retrieved_at,
      url: s.meta.url,
      raw_sha256: s.raw.map((r) => r.sha256),
      records: s.records.length,
      notes: s.notes,
    })),
    known_gaps: DATASET_KNOWN_GAPS,
    records,
  };
  const version = `${input.date}.${createHash('sha256').update(canonical(body)).digest('hex').slice(0, 10)}`;
  const dataset = RestrictionDatasetSchema.parse({ version, created_at: `${input.date}T00:00:00.000Z`, ...body });
  // One record per line: reviewable diffs, deterministic bytes.
  const { records: _omit, ...head } = dataset;
  const lines = dataset.records.map((r) => canonical(r)).join(',\n');
  const json = `${canonical(head).slice(0, -1)},"records":[\n${lines}${lines ? '\n' : ''}]}\n`;
  return { dataset, json };
}

import type { Hazard, RestrictionSourceKind } from '@drayvision/shared';

/** Region the dataset covers: [west, south, east, north]. */
export type BBox = [number, number, number, number];

/** What the fetch step recorded about one raw input file. */
export interface RawFile {
  url: string;
  retrieved_at: string;
  sha256: string;
}

/** Identity of one source, shared by all of its records. */
export interface SourceMeta {
  source_id: string;
  source_name: string;
  source_kind: RestrictionSourceKind;
  dataset_version: string;
  url: string;
  retrieved_at: string;
  rights_id: string;
}

/** An adapter's output: normalized records (with provenance) plus what it could not use. */
export interface AdapterResult {
  meta: SourceMeta;
  raw: RawFile[];
  records: Hazard[];
  notes: string[];
}

export const inBBox = (b: BBox, lng: number, lat: number): boolean => lng >= b[0] && lng <= b[2] && lat >= b[1] && lat <= b[3];

/** Stable, readable record ids: lowercase, [a-z0-9-] only. */
export const slug = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);

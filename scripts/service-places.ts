/**
 * Organic service directory from OpenStreetMap (Phase 12).
 *
 *   npx tsx scripts/service-places.ts --osm <export.geojson|.geojsonseq> --osm-date YYYY-MM-DD [--out data/services/places.json]
 *
 * Reads a GeoJSON FeatureCollection or GeoJSON-seq export of an OSM extract (osmium export /
 * Overpass), keeps only truck-relevant places (see services/api/src/sponsored/osmPlaces.ts) and
 * writes the place file the API loads (sponsored.directory.placeFiles). The version is
 * <osm-date>.<n features>; same input + same date ⇒ byte-identical file.
 *
 * Before serving the result outside dev: the OSM rights entry must be verified and counsel must
 * answer the ODbL derived-database question recorded in docs/RIGHTS.md.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ServiceDirectoryFileSchema } from '@drayvision/shared';
import { osmServicePlaces, type OsmFeature } from '../services/api/src/sponsored/osmPlaces.js';

const ROOT = join(import.meta.dirname, '..');

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function readFeatures(path: string): OsmFeature[] {
  const text = readFileSync(path, 'utf8');
  const trimmed = text.trimStart();
  if (trimmed.startsWith('{') && /"FeatureCollection"/.test(trimmed.slice(0, 200))) return (JSON.parse(text) as { features: OsmFeature[] }).features;
  // GeoJSON-seq: one feature per line, optionally prefixed with the RS character.
  return text
    .split('\n')
    .map((l) => l.replace(/^\x1e/, '').trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l) as OsmFeature);
}

const osm = arg('osm');
const date = arg('osm-date');
if (!osm || !date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
  console.error('usage: npx tsx scripts/service-places.ts --osm <export.geojson|.geojsonseq> --osm-date YYYY-MM-DD [--out data/services/places.json]');
  process.exit(1);
}
const out = arg('out') ?? 'data/services/places.json';
const { places, skipped } = osmServicePlaces(readFeatures(osm), `${date}T00:00:00.000Z`);
const file = ServiceDirectoryFileSchema.parse({ version: `${date}.${places.length}`, records: places });
writeFileSync(join(ROOT, out), JSON.stringify(file, null, 2) + '\n');
console.log(`wrote ${out}: ${places.length} places (${skipped} features skipped as not truck-relevant), version ${file.version}`);

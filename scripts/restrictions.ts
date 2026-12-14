/**
 * Restriction data pipeline (Phase 5).
 *
 *   npx tsx scripts/restrictions.ts fetch [--date YYYY-MM-DD]
 *       Download the raw official sources (data/restrictions/sources.json) into
 *       data/raw/restrictions/<date>/ (git-ignored) with a raw manifest (url, retrieved_at, sha256).
 *
 *   npx tsx scripts/restrictions.ts build --raw data/raw/restrictions/<date> [--date YYYY-MM-DD]
 *       [--osm <restr.geojsonseq> --osm-date YYYY-MM-DD] [--reviewed <review-export.json>] [--publish]
 *       Normalize every source (state DOT → municipal → reviewed reports → OSM), attach provenance,
 *       and write an IMMUTABLE version data/restrictions/versions/<version>.json + its entry in
 *       manifest.json. --publish makes it the version the API serves. Same raw inputs + same
 *       --date ⇒ byte-identical file and the same version id.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RestrictionManifestSchema } from '@drayvision/shared';
import { z } from 'zod';
import { loadConfig } from '../services/api/config/index.js';
import { buildDataset } from '../services/api/src/safety/ingest/build.js';
import { nbiRecords } from '../services/api/src/safety/ingest/nbi.js';
import { nycLowBridgeRecords } from '../services/api/src/safety/ingest/nycLowBridges.js';
import { osmRecords } from '../services/api/src/safety/ingest/osm.js';
import { reviewedRecords } from '../services/api/src/safety/ingest/reviewed.js';
import type { AdapterResult, BBox, RawFile } from '../services/api/src/safety/ingest/types.js';

const ROOT = join(import.meta.dirname, '..');
const DIR = join(ROOT, 'data/restrictions');
const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const today = () => new Date().toISOString().slice(0, 10);

const SourcesSchema = z.object({
  region: z.string(),
  regionFile: z.string(),
  nbi: z.object({ releaseYear: z.number().int(), states: z.array(z.enum(['NY', 'NJ'])), url: z.string() }),
  nycLowBridges: z.object({ url: z.url() }),
});
const RawManifestSchema = z.object({ date: z.string(), files: z.record(z.string(), z.object({ url: z.string(), file: z.string(), retrieved_at: z.string(), sha256: z.string() })) });

function args(): { cmd: string; opts: Record<string, string | true> } {
  const [cmd = '', ...rest] = process.argv.slice(2);
  const opts: Record<string, string | true> = {};
  for (let i = 0; i < rest.length; i++) {
    const k = rest[i]!.replace(/^--/, '');
    const v = rest[i + 1];
    if (v === undefined || v.startsWith('--')) opts[k] = true;
    else {
      opts[k] = v;
      i++;
    }
  }
  return { cmd, opts };
}

function sources() {
  const s = SourcesSchema.parse(JSON.parse(readFileSync(join(DIR, 'sources.json'), 'utf8')));
  const region = z.object({ id: z.string(), bbox: z.object({ west: z.number(), south: z.number(), east: z.number(), north: z.number() }) }).parse(
    JSON.parse(readFileSync(join(ROOT, s.regionFile), 'utf8')),
  );
  const bbox: BBox = [region.bbox.west, region.bbox.south, region.bbox.east, region.bbox.north];
  return { ...s, bbox };
}

function fetchRaw(date: string): void {
  const s = sources();
  const out = join(ROOT, 'data/raw/restrictions', date);
  mkdirSync(out, { recursive: true });
  const yy = String(s.nbi.releaseYear).slice(-2);
  const targets: Record<string, string> = {};
  for (const st of s.nbi.states) targets[`nbi-${st.toLowerCase()}`] = s.nbi.url.replace('{year}', String(s.nbi.releaseYear)).replace('{state}', st).replace('{yy}', yy);
  targets['nycdot-low-bridges'] = s.nycLowBridges.url;
  const files: z.infer<typeof RawManifestSchema>['files'] = {};
  for (const [key, url] of Object.entries(targets)) {
    const file = `${key}${url.slice(url.lastIndexOf('.'))}`;
    const dest = join(out, file);
    // curl honours the environment's proxy settings; -f fails on HTTP errors.
    execFileSync('curl', ['-fsSL', '--retry', '3', '-A', 'drayvision-restrictions-pipeline/1.0', '-o', dest, url], { stdio: 'inherit' });
    const body = readFileSync(dest);
    files[key] = { url, file, retrieved_at: new Date().toISOString(), sha256: sha256(body) };
    console.log(`  ${key}: ${body.length} bytes  sha256 ${files[key].sha256.slice(0, 16)}…  ← ${url}`);
  }
  writeFileSync(join(out, 'raw-manifest.json'), `${JSON.stringify({ date, files }, null, 2)}\n`);
  console.log(`Raw sources → ${out}`);
}

function build(opts: Record<string, string | true>): void {
  const s = sources();
  const cfg = loadConfig('dev', {}, {}).safety;
  const rawDir = typeof opts.raw === 'string' ? opts.raw : null;
  if (!rawDir) throw new Error('--raw <data/raw/restrictions/DATE> is required');
  const rm = RawManifestSchema.parse(JSON.parse(readFileSync(join(rawDir, 'raw-manifest.json'), 'utf8')));
  const date = typeof opts.date === 'string' ? opts.date : rm.date;
  const read = (key: string): { text: string; raw: RawFile } => {
    const f = rm.files[key];
    if (!f) throw new Error(`raw manifest has no ${key}`);
    const body = readFileSync(join(rawDir, f.file));
    if (sha256(body) !== f.sha256) throw new Error(`${f.file} changed since it was fetched (sha256 mismatch)`);
    return { text: body.toString('latin1'), raw: { url: f.url, retrieved_at: f.retrieved_at, sha256: f.sha256 } };
  };
  const results: AdapterResult[] = [];
  for (const st of s.nbi.states) {
    const { text, raw } = read(`nbi-${st.toLowerCase()}`);
    results.push(nbiRecords(text, { state: st, releaseYear: s.nbi.releaseYear, bbox: s.bbox, raw, baseRadiusM: cfg.hazardMatchRadiusM }));
  }
  {
    const { text, raw } = read('nycdot-low-bridges');
    results.push(nycLowBridgeRecords(text, { bbox: s.bbox, raw, baseRadiusM: cfg.hazardMatchRadiusM }));
  }
  if (typeof opts.osm === 'string') {
    if (typeof opts['osm-date'] !== 'string') throw new Error('--osm needs --osm-date YYYY-MM-DD (the extract date)');
    const body = readFileSync(opts.osm);
    results.push(
      osmRecords(body.toString('utf8'), {
        bbox: s.bbox,
        region: s.region,
        extractDate: opts['osm-date'],
        // The extract's own URL (fetch-extract.sh manifest) when given; else OSM's site.
        raw: { url: typeof opts['osm-url'] === 'string' ? opts['osm-url'] : 'https://www.openstreetmap.org/', retrieved_at: `${opts['osm-date']}T00:00:00.000Z`, sha256: sha256(body) },
      }),
    );
  }
  if (typeof opts.reviewed === 'string') {
    const body = readFileSync(opts.reviewed);
    const exportedAt = z.object({ exported_at: z.string() }).parse(JSON.parse(body.toString('utf8'))).exported_at;
    results.push(reviewedRecords(body.toString('utf8'), { raw: { url: 'https://drayvision.invalid/review/hazard-reports/export', retrieved_at: exportedAt, sha256: sha256(body) } }));
  }

  const { dataset, json } = buildDataset({ region: s.region, bbox: s.bbox, date, sources: results });
  mkdirSync(join(DIR, 'versions'), { recursive: true });
  const file = `versions/${dataset.version}.json`;
  const path = join(DIR, file);
  if (existsSync(path) && readFileSync(path, 'utf8') !== json) throw new Error(`${file} exists with different content — versions are immutable`);
  writeFileSync(path, json);

  const manifestPath = join(DIR, 'manifest.json');
  const manifest = RestrictionManifestSchema.parse(JSON.parse(readFileSync(manifestPath, 'utf8')));
  const entry = { version: dataset.version, file, created_at: dataset.created_at, sha256: sha256(json), records: dataset.records.length };
  const versions = [...manifest.versions.filter((v) => v.version !== dataset.version), entry].sort((a, b) => a.version.localeCompare(b.version));
  const next = { ...manifest, datasetVersion: opts.publish ? dataset.version : manifest.datasetVersion, versions };
  writeFileSync(manifestPath, `${JSON.stringify(next, null, 2)}\n`);

  for (const src of dataset.sources) console.log(`  ${src.source_kind.padEnd(22)} ${src.source_id.padEnd(30)} ${String(src.records).padStart(5)} records  (${src.dataset_version})`);
  const byType = new Map<string, number>();
  for (const r of dataset.records) byType.set(r.type, (byType.get(r.type) ?? 0) + 1);
  console.log(`  by type: ${[...byType].map(([t, n]) => `${t} ${n}`).join(', ')}`);
  console.log(`Dataset ${dataset.version}: ${dataset.records.length} records → data/restrictions/${file}${opts.publish ? ' (published)' : ''}`);
}

const { cmd, opts } = args();
if (cmd === 'fetch') fetchRaw(typeof opts.date === 'string' ? opts.date : today());
else if (cmd === 'build') build(opts);
else {
  console.error('usage: restrictions.ts fetch [--date D] | build --raw DIR [--date D] [--osm F --osm-date D] [--reviewed F] [--publish]');
  process.exit(2);
}

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RestrictionDatasetSchema } from '@drayvision/shared';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../config/index.js';
import { fromRoot } from '../src/paths.js';
import { loadRestrictionDatasets } from '../src/safety/dataset.js';
import { buildDataset, canonical } from '../src/safety/ingest/build.js';
import { parseDelimited } from '../src/safety/ingest/csv.js';
import { nbiCoord, nbiInspectionDate, nbiRecords } from '../src/safety/ingest/nbi.js';
import { nycLowBridgeRecords } from '../src/safety/ingest/nycLowBridges.js';
import { osmLength, osmRecords, osmWeight } from '../src/safety/ingest/osm.js';
import type { BBox } from '../src/safety/ingest/types.js';

const fixtures = join(import.meta.dirname, 'fixtures');
const read = (f: string) => readFileSync(join(fixtures, f), 'latin1');
const bbox: BBox = [-74.6, 40.4, -73.6, 41.1];
const raw = (url: string) => ({ url, retrieved_at: '2026-11-30T21:21:52.517Z', sha256: 'f'.repeat(64) });
const safety = loadConfig('test', {}, {}).safety;

describe('NBI adapter (state DOT, priority 1) on real NJ25 rows', () => {
  const nbi = nbiRecords(read('nbi-nj25-sample.txt'), {
    state: 'NJ',
    releaseYear: 2025,
    bbox,
    raw: raw('https://www.fhwa.dot.gov/bridge/nbi/2025/delimited/NJ25.txt'),
    baseRadiusM: safety.hazardMatchRadiusM,
  });
  const byId = new Map(nbi.records.map((r) => [r.id, r]));

  it('decodes DDMMSSss coordinates and MMYY inspection dates', () => {
    expect(nbiCoord('40503268', false)).toEqual({ deg: expect.closeTo(40 + 50 / 60 + 32.68 / 3600, 9), minutePrecisionOnly: false });
    expect(nbiCoord('073593998', true)!.deg).toBeCloseTo(-(73 + 59 / 60 + 39.98 / 3600), 9);
    expect(nbiCoord('00000000', false)).toBeNull();
    expect(nbiCoord('40500000', false)!.minutePrecisionOnly).toBe(true);
    expect(nbiInspectionDate('524', 2025)).toBe('2024-05-01');
    expect(nbiInspectionDate('1024', 2025)).toBe('2024-10-01');
    expect(nbiInspectionDate('1399', 2025)).toBeNull();
  });

  it('item 54 underclearance → LOW_CLEARANCE applying UNDER, HIGH confidence, full provenance', () => {
    expect(byId.get('nbi-nj-0202150-under')).toMatchObject({
      type: 'LOW_CLEARANCE',
      value: 4.24,
      applies: 'UNDER',
      confidence: 'HIGH',
      structure: { id: '0202150', carried: 'US 1 & 9 US 46', crossed: 'EAST HOMESTEAD AVENUE' },
      provenance: {
        source_id: 'fhwa-nbi-nj',
        source_kind: 'STATE_DOT',
        source_date: '2024-02-01',
        dataset_version: 'NBI 2025 delimited (NJ25.txt)',
        source_record_id: '0202150',
        rights_id: 'fhwa-nbi',
      },
    });
  });

  it('widens the match radius by the structure length (the point may be the start of the bridge)', () => {
    const r = byId.get('nbi-nj-0202150-under')!;
    expect(r.match_radius_m).toBe(Math.round(safety.hazardMatchRadiusM + 17.4)); // item 49 = 17.4 m
  });

  it('inconsistent coding (42B highway under, 54A = N) is UNKNOWN_CLEARANCE, and says why', () => {
    expect(byId.get('nbi-nj-1603184-under')).toMatchObject({ type: 'UNKNOWN_CLEARANCE', value: null });
    expect(byId.get('nbi-nj-1603184-under')!.description).toMatch(/coding conflict/);
  });

  it('item 41: P → UNKNOWN_WEIGHT_LIMIT, K → CLOSED; item 53 → clearance ON the deck', () => {
    expect(byId.get('nbi-nj-020015a-posting')).toMatchObject({ type: 'UNKNOWN_WEIGHT_LIMIT', applies: 'ON' });
    expect(byId.get('nbi-nj-0954163-status')).toMatchObject({ type: 'TRUCK_RESTRICTION', restriction: 'CLOSED' });
    expect(byId.get('nbi-nj-020004a-over')).toMatchObject({ type: 'LOW_CLEARANCE', value: 4.8, applies: 'ON' });
  });

  it('ignores item 10 (it codes the greatest of the minimum clearances) and ≥ 30 m clearances', () => {
    // 0202150's item 10 is 99.99 and 53 is 99.99: no "over" record.
    expect(byId.has('nbi-nj-0202150-over')).toBe(false);
  });

  it('states what it could not use', () => {
    expect(nbi.notes.join(' ')).toMatch(/posted limit/);
  });
});

describe('NYC DOT low bridges (municipal, priority 2) on real KML placemarks', () => {
  const nyc = nycLowBridgeRecords(read('nyc-low-bridges-sample.kml'), {
    bbox,
    raw: raw('https://www.nyc.gov/html/dot/downloads/misc/lowbridges_citywide_data_71309.kml'),
    baseRadiusM: safety.hazardMatchRadiusM,
  });

  it('takes the LOWEST of the overall and per-direction clearances, MEDIUM confidence, dated 2009-07-13', () => {
    const fl = nyc.records.find((r) => r.structure?.name === 'FRANCIS LEWIS BVD' && r.structure.crossed === 'LAURELTON (BELT) PARKWAY')!;
    expect(fl).toMatchObject({ type: 'LOW_CLEARANCE', confidence: 'MEDIUM', applies: 'UNDER', provenance: { source_kind: 'MUNICIPAL', source_date: '2009-07-13' } });
    expect(fl.value).toBeCloseTo((9 * 12 + 6) * 0.0254, 3);
    // 130th Street: overall 10′8″, eastbound 10′10″, westbound 10′8″ → 10′8″.
    const s130 = nyc.records.find((r) => r.structure?.name === '130TH STREET')!;
    expect(s130.value).toBeCloseTo((10 * 12 + 8) * 0.0254, 3);
    // Francis Lewis over the Cross Island: overall 11′0″, eastbound 12′0″, westbound 11′0″ → 11′0″ (never the higher one).
    const ci = nyc.records.find((r) => r.structure?.crossed === 'CROSS ISLAND PARKWAY')!;
    expect(ci.value).toBeCloseTo(11 * 12 * 0.0254, 3);
  });

  it('ids are stable (derived from the source content)', () => {
    const again = nycLowBridgeRecords(read('nyc-low-bridges-sample.kml'), { bbox, raw: raw('https://x.invalid/a.kml'), baseRadiusM: 25 });
    expect(again.records.map((r) => r.id)).toEqual(nyc.records.map((r) => r.id));
  });
});

describe('OSM tags (lowest confidence, priority 3)', () => {
  const osm = osmRecords(read('osm-restrictions-sample.geojsonseq'), { bbox, raw: raw('https://download.geofabrik.de/'), region: 'nynj-metro', extractDate: '2026-11-01' });
  const byId = new Map(osm.records.map((r) => [r.id, r]));

  it('parses OSM units', () => {
    expect(osmLength('4.2')).toBe(4.2);
    expect(osmLength('4.2 m')).toBe(4.2);
    expect(osmLength(`12'6"`)).toBeCloseTo(3.81, 2);
    expect(osmLength('13 ft 6 in')).toBeCloseTo(4.115, 2);
    expect(osmLength('low')).toBeNull();
    expect(osmWeight('10')).toBe(10_000);
    expect(osmWeight('10 st')).toBeCloseTo(9071.85, 1);
    expect(osmWeight('20000 lbs')).toBeCloseTo(9071.85, 1);
  });

  it('keeps the way geometry (route must travel ALONG it) at LOW confidence', () => {
    expect(byId.get('osm-w101-maxheight')).toMatchObject({ type: 'LOW_CLEARANCE', confidence: 'LOW', applies: 'ALONG', provenance: { source_kind: 'OSM', source_record_id: 'way/101', source_date: '2026-11-01' } });
    expect(byId.get('osm-w101-maxheight')!.geometry).toHaveLength(3);
  });

  it('hgv=no → NO_TRUCKS; hgv=destination → advisory; maxweight; hazmat=no; tunnel without clearance → UNKNOWN', () => {
    expect(byId.get('osm-w102-hgv')).toMatchObject({ type: 'TRUCK_RESTRICTION', restriction: 'NO_TRUCKS' });
    expect(byId.get('osm-w102-maxweight')!.value).toBe(9072);
    expect(byId.get('osm-w103-tunnel')).toMatchObject({ type: 'UNKNOWN_CLEARANCE' });
    expect(byId.get('osm-w103-hazmat')).toMatchObject({ type: 'HAZMAT_RESTRICTION', hazmat_classes: [] });
    expect(byId.get('osm-w106-hgv')).toMatchObject({ type: 'ADVISORY' });
  });

  it('an unreadable value is UNKNOWN (reject), never ignored; non-roads and maxheight=none are skipped', () => {
    expect(byId.get('osm-w104-maxheight')).toMatchObject({ type: 'UNKNOWN_CLEARANCE' });
    expect([...byId.keys()].some((k) => k.startsWith('osm-w105'))).toBe(false); // footway
    expect(byId.has('osm-w106-maxheight')).toBe(false);
  });
});

describe('dataset build: provenance enforced, versions reproducible', () => {
  const sources = () => [
    nbiRecords(read('nbi-nj25-sample.txt'), { state: 'NJ', releaseYear: 2025, bbox, raw: raw('https://www.fhwa.dot.gov/bridge/nbi/2025/delimited/NJ25.txt'), baseRadiusM: 25 }),
    osmRecords(read('osm-restrictions-sample.geojsonseq'), { bbox, raw: raw('https://download.geofabrik.de/'), region: 'nynj-metro', extractDate: '2026-11-01' }),
  ];

  it('same inputs + same date → byte-identical file and the same version id', () => {
    const a = buildDataset({ region: 'nynj-metro', bbox, date: '2026-11-30', sources: sources() });
    const b = buildDataset({ region: 'nynj-metro', bbox, date: '2026-11-30', sources: sources().reverse() });
    expect(b.json).toBe(a.json);
    expect(b.dataset.version).toBe(a.dataset.version);
    expect(a.dataset.version).toMatch(/^2026-11-30\.[0-9a-f]{10}$/);
    expect(RestrictionDatasetSchema.parse(JSON.parse(a.json)).records).toHaveLength(a.dataset.records.length);
  });

  it('any content change → a different version', () => {
    const a = buildDataset({ region: 'nynj-metro', bbox, date: '2026-11-30', sources: sources() });
    const s = sources();
    s[0]!.records = s[0]!.records.slice(1);
    expect(buildDataset({ region: 'nynj-metro', bbox, date: '2026-11-30', sources: s }).dataset.version).not.toBe(a.dataset.version);
  });

  it('sources are ordered by priority: state DOT before OSM', () => {
    const { dataset } = buildDataset({ region: 'nynj-metro', bbox, date: '2026-11-30', sources: sources().reverse() });
    expect(dataset.sources.map((s) => s.source_kind)).toEqual(['STATE_DOT', 'OSM']);
  });

  it('refuses duplicate ids and unknown rights ids', () => {
    const s = sources();
    s[1]!.records.push(s[0]!.records[0]!);
    expect(() => buildDataset({ region: 'r', bbox, date: '2026-11-30', sources: s })).toThrow(/claims source|Duplicate/);
    const t = sources();
    t[0]!.meta.rights_id = 'nobody-checked';
    expect(() => buildDataset({ region: 'r', bbox, date: '2026-11-30', sources: t })).toThrow(/rights registry/);
  });

  it('canonical JSON is key-order independent', () => {
    expect(canonical({ b: 1, a: [{ d: 2, c: 3 }] })).toBe(canonical({ a: [{ c: 3, d: 2 }], b: 1 }));
  });

  it('the delimited parser handles the NBI single-quote qualifier', () => {
    expect(parseDelimited("1,'A, B',''\n2,'it''s','x'\n", ',', "'")).toEqual([
      ['1', 'A, B', ''],
      ['2', "it's", 'x'],
    ]);
  });
});

describe('the published dataset (data/restrictions)', () => {
  const ds = loadRestrictionDatasets(fromRoot('data/restrictions'), safety).current;

  it('is the NY/NJ pilot region, built from state DOT and municipal sources', () => {
    expect(ds.region).toBe('nynj-metro');
    expect(ds.sources.map((s) => s.source_id)).toEqual(['fhwa-nbi-nj', 'fhwa-nbi-ny', 'nycdot-low-bridges']);
    expect(ds.records.length).toBeGreaterThan(3000);
    expect(ds.known_gaps.join(' ')).toMatch(/OpenStreetMap .* incomplete/);
  });

  it('every record has provenance (source, source date, dataset version) and a confidence level', () => {
    for (const r of ds.records) {
      expect(r.provenance.source_name, r.id).toBeTruthy();
      expect(r.provenance.source_date, r.id).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(r.provenance.dataset_version, r.id).toBeTruthy();
      expect(['HIGH', 'MEDIUM', 'LOW']).toContain(r.confidence);
    }
  });

  it('a tampered dataset file fails the boot', () => {
    expect(() => loadRestrictionDatasets(join(fixtures, 'tampered-restrictions'), safety)).toThrow(/sha256/);
  });
});

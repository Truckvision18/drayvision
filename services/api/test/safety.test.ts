import { COVERAGE_NOTICE, SafetyResultSchema, type Hazard, type LineCoordinates } from '@drayvision/shared';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../config/index.js';
import { datasetOf } from '../src/safety/dataset.js';
import { matchBruteForce, RestrictionIndex } from '../src/safety/match.js';
import { validateRoute } from '../src/safety/validate.js';
import { hazard, provenance, rig } from './helpers.js';

const safety = loadConfig('test', {}, {}).safety;
const NOW = new Date('2026-11-30T12:00:00Z');
const geometry: LineCoordinates = [
  [-74, 40.7],
  [-74, 40.71],
];
const onRoute = { lng: -74, lat: 40.705 };
const offRoute = { lng: -73.99, lat: 40.705 }; // ~840 m east

const validate = (records: Hazard[], truck = rig, g = geometry, cfg = safety) =>
  SafetyResultSchema.parse(validateRoute(g, truck, datasetOf(records, 'v-test', cfg), cfg, NOW, 'val-1'));
const run = (...hs: Parameters<typeof hazard>[0][]) => validate(hs.map(hazard));

describe('validate(route, truck_profile) — exactly three outcomes', () => {
  it('PASS on a route no record affects — and still states the coverage gap', () => {
    const r = run();
    expect(r.status).toBe('PASS');
    expect(r.notice).toBe(COVERAGE_NOTICE);
    expect(r.notice).toMatch(/absence of a restriction record is not evidence/i);
    expect(r.restrictions_version).toBe('v-test');
  });

  it('LOW_CLEARANCE: REJECT below height + margin, PASS_WITH_WARNINGS inside the band, PASS above', () => {
    const at = (value: number) => run({ id: 'b', type: 'LOW_CLEARANCE', value, location: onRoute });
    const below = at(rig.height_m + safety.clearanceMarginM - 0.01);
    expect(below.status).toBe('REJECT');
    expect(below.violations[0]).toMatchObject({ hazard_id: 'b', type: 'LOW_CLEARANCE', source: { source_id: provenance.source_id, source_name: provenance.source_name } });
    expect(below.violations[0]!.reason).toMatch(/too low for your 13′5″/);
    expect(at(rig.height_m + safety.clearanceMarginM + 0.1).status).toBe('PASS_WITH_WARNINGS');
    const clear = at(rig.height_m + safety.clearanceMarginM + safety.clearanceWarnBandM + 0.5);
    expect(clear.status).toBe('PASS');
    expect(clear.hazards[0]).toMatchObject({ hazard: { id: 'b' }, verdict: 'CLEAR', distance_along_route_m: expect.any(Number) });
  });

  it('a structure with UNKNOWN clearance is REJECT, never PASS', () => {
    const r = run({ id: 'u', type: 'UNKNOWN_CLEARANCE', location: onRoute });
    expect(r.status).toBe('REJECT');
    expect(r.violations[0]!.reason).toMatch(/unknown clearance/i);
    // …for every truck, however short.
    expect(validate([hazard({ id: 'u', type: 'UNKNOWN_CLEARANCE', location: onRoute })], { ...rig, height_m: 2.5 }).status).toBe('REJECT');
  });

  it('a load-posted structure whose limit we do not know is REJECT', () => {
    expect(run({ id: 'p', type: 'UNKNOWN_WEIGHT_LIMIT', location: onRoute }).status).toBe('REJECT');
  });

  it('confidence below safety.minConfidenceToClear can REJECT but never clear (→ warning)', () => {
    expect(safety.minConfidenceToClear).toBe('MEDIUM');
    expect(run({ id: 'b', type: 'LOW_CLEARANCE', value: rig.height_m + 2, location: onRoute, confidence: 'LOW' }).status).toBe('PASS_WITH_WARNINGS');
    expect(run({ id: 'b', type: 'LOW_CLEARANCE', value: 3.0, location: onRoute, confidence: 'LOW' }).status).toBe('REJECT');
    expect(run({ id: 'b', type: 'LOW_CLEARANCE', value: rig.height_m + 2, location: onRoute, confidence: 'MEDIUM' }).status).toBe('PASS');
  });

  it('a "fits" verdict resting on stale source data is a warning (re-verify)', () => {
    const old = { ...provenance, source_date: '2009-07-13' };
    const r = run({ id: 'b', type: 'LOW_CLEARANCE', value: rig.height_m + 2, location: onRoute, provenance: old });
    expect(r.status).toBe('PASS_WITH_WARNINGS');
    expect(r.warnings[0]!.reason).toMatch(/source data from 2009-07-13/);
    // Stale data still rejects.
    expect(run({ id: 'b', type: 'LOW_CLEARANCE', value: 3, location: onRoute, provenance: old }).status).toBe('REJECT');
  });

  it('WEIGHT_LIMIT compares gross weight (kg)', () => {
    expect(run({ id: 'w', type: 'WEIGHT_LIMIT', value: 20_000, location: onRoute }).status).toBe('REJECT');
    expect(run({ id: 'w', type: 'WEIGHT_LIMIT', value: 40_000, location: onRoute }).status).toBe('PASS');
  });

  it('TRUCK_RESTRICTION: no trucks / parkway / closed always REJECT; dimension limits compare the profile', () => {
    for (const restriction of ['NO_TRUCKS', 'PARKWAY', 'CLOSED'] as const) {
      expect(run({ id: 't', type: 'TRUCK_RESTRICTION', restriction, location: onRoute }).status).toBe('REJECT');
    }
    expect(run({ id: 'l', type: 'TRUCK_RESTRICTION', restriction: 'MAX_LENGTH', value: 15, location: onRoute }).status).toBe('REJECT');
    expect(run({ id: 'x', type: 'TRUCK_RESTRICTION', restriction: 'MAX_AXLES', value: 6, location: onRoute }).status).toBe('PASS');
  });

  it('HAZMAT_RESTRICTION only affects trucks carrying a banned class', () => {
    const tunnel = hazard({ id: 'tn', type: 'HAZMAT_RESTRICTION', hazmat_classes: [1, 2, 3], location: onRoute });
    expect(validate([tunnel]).status).toBe('PASS');
    expect(validate([tunnel], { ...rig, hazmat: { carrying: true, classes: [3] } }).status).toBe('REJECT');
    expect(validate([tunnel], { ...rig, hazmat: { carrying: true, classes: [8] } }).status).toBe('PASS');
    const all = hazard({ id: 'all', type: 'HAZMAT_RESTRICTION', hazmat_classes: [], location: onRoute });
    expect(validate([all], { ...rig, hazmat: { carrying: true, classes: [9] } }).status).toBe('REJECT');
  });

  it('ADVISORY is a non-critical warning listed for the driver', () => {
    const r = run({ id: 'a', type: 'ADVISORY', location: onRoute, description: 'temporary structure' });
    expect(r.status).toBe('PASS_WITH_WARNINGS');
    expect(r.warnings).toEqual([expect.objectContaining({ hazard_id: 'a', reason: 'temporary structure' })]);
  });

  it('ignores records outside their match radius, and retired records', () => {
    expect(run({ id: 'b', type: 'LOW_CLEARANCE', value: 3, location: offRoute }).status).toBe('PASS');
    expect(run({ id: 'b', type: 'LOW_CLEARANCE', value: 3, location: onRoute, retired: true }).status).toBe('PASS');
    // A record's own (wider) radius applies: NBI widens it by the structure length.
    expect(run({ id: 'b', type: 'LOW_CLEARANCE', value: 3, location: offRoute, match_radius_m: 900 }).status).toBe('REJECT');
  });

  it('honours config margins', () => {
    const strict = { ...safety, clearanceMarginM: 1 };
    expect(validate([hazard({ id: 'b', type: 'LOW_CLEARANCE', value: rig.height_m + 0.5, location: onRoute })], rig, geometry, strict).status).toBe('REJECT');
  });

  it('every finding names its source, source date and dataset version (for the log and the driver)', () => {
    const r = run({ id: 'b', type: 'LOW_CLEARANCE', value: 3, location: onRoute });
    expect(r.violations[0]!.source).toEqual({
      source_id: provenance.source_id,
      source_name: provenance.source_name,
      source_date: provenance.source_date,
      dataset_version: provenance.dataset_version,
      source_record_id: 'b',
    });
  });
});

describe('matching: line records need the route to travel ALONG them', () => {
  // A restricted way running north–south along our route, and one crossing it east–west.
  const along = hazard({ id: 'along', type: 'LOW_CLEARANCE', value: 3, location: onRoute, geometry: [[-74, 40.703], [-74, 40.707]] });
  const crossing = hazard({ id: 'cross', type: 'LOW_CLEARANCE', value: 3, location: onRoute, geometry: [[-74.002, 40.705], [-73.998, 40.705]] });

  it('a route following the restricted way is affected', () => {
    expect(validate([along]).status).toBe('REJECT');
  });

  it('a route crossing it (intersection, or a bridge over the low underpass) is not', () => {
    expect(validate([crossing]).status).toBe('PASS');
  });

  it('a point record is direction-agnostic: it matches crossing routes too (conservative)', () => {
    expect(run({ id: 'pt', type: 'LOW_CLEARANCE', value: 3, location: onRoute }).status).toBe('REJECT');
  });

  it('the grid index finds exactly what brute force finds', () => {
    const recs = [along, crossing, hazard({ id: 'pt', type: 'LOW_CLEARANCE', value: 3, location: onRoute }), hazard({ id: 'far', type: 'LOW_CLEARANCE', value: 3, location: offRoute })];
    const idx = new RestrictionIndex(recs, safety).match(geometry).map((m) => m.hazard.id);
    expect(idx).toEqual(matchBruteForce(geometry, recs, safety).map((m) => m.hazard.id));
    expect(idx.sort()).toEqual(['along', 'pt']);
  });
});

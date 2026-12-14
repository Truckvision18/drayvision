import { cumulativeDistances, haversineM, projectOntoLine, type Hazard, type LineCoordinates, type LngLat } from '@drayvision/shared';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../config/index.js';
import { fromRoot } from '../src/paths.js';
import { datasetOf, loadRestrictionDatasets, type ActiveDataset } from '../src/safety/dataset.js';
import type { TruckDims } from '../src/safety/judge.js';
import { validateRoute } from '../src/safety/validate.js';
import { hazard } from './helpers.js';

/**
 * Fuzz: over random truck profiles and random routes, NO route the safety layer lets through
 * (PASS or PASS_WITH_WARNINGS) may violate any verified restriction in the dataset.
 *
 * "Violates" is decided by an independent oracle written here from the rules — its own
 * distance code (shared projectOntoLine, not the grid index) and its own limit comparisons —
 * so a bug in the index, the matcher or the judge shows up as a disagreement.
 */
const safety = loadConfig('test', {}, {}).safety;
const NOW = new Date('2026-11-30T12:00:00Z');

/** Deterministic PRNG (mulberry32) — failures are reproducible from the seed. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomProfile(r: () => number): TruckDims {
  const carrying = r() < 0.3;
  return {
    height_m: 2.4 + r() * 2.2,
    weight_kg: 4_000 + r() * 40_000,
    length_m: 6 + r() * 18,
    width_m: 2.1 + r() * 0.6,
    axle_count: 2 + Math.floor(r() * 5),
    hazmat: { carrying, classes: carrying ? [1 + Math.floor(r() * 9)] : [] },
  };
}

/** A random walk starting near `near` (so routes actually meet restrictions). */
function randomRoute(r: () => number, near: LngLat): LineCoordinates {
  const pts: Array<[number, number]> = [];
  let lng = near.lng + (r() - 0.5) * 0.008;
  let lat = near.lat + (r() - 0.5) * 0.008;
  let heading = r() * 2 * Math.PI;
  const n = 2 + Math.floor(r() * 25);
  for (let i = 0; i < n; i++) {
    pts.push([lng, lat]);
    heading += (r() - 0.5) * 1.2;
    const step = 20 + r() * 400;
    lat += (Math.cos(heading) * step) / 111_320;
    lng += (Math.sin(heading) * step) / (111_320 * Math.cos((lat * Math.PI) / 180));
  }
  return pts;
}

// ---- the oracle ----------------------------------------------------------------------------------
/** Cheap reject: a record whose (radius-expanded) bounding box misses the route's can't match. */
function boxesMiss(h: Hazard, route: LineCoordinates): boolean {
  const pts = h.geometry ?? [[h.location.lng, h.location.lat]];
  const pad = (Math.max(h.match_radius_m ?? 0, safety.hazardMatchRadiusM, safety.lineMatch.radiusM) + 10) / 111_320 / Math.cos((h.location.lat * Math.PI) / 180);
  const xs = (l: ReadonlyArray<readonly [number, number]>) => l.map((p) => p[0]);
  const ys = (l: ReadonlyArray<readonly [number, number]>) => l.map((p) => p[1]);
  return (
    Math.min(...xs(pts)) - pad > Math.max(...xs(route)) ||
    Math.max(...xs(pts)) + pad < Math.min(...xs(route)) ||
    Math.min(...ys(pts)) - pad > Math.max(...ys(route)) ||
    Math.max(...ys(pts)) + pad < Math.min(...ys(route))
  );
}

function oracleMatches(h: Hazard, route: LineCoordinates): boolean {
  if (h.retired || boxesMiss(h, route)) return false;
  const cum = cumulativeDistances(route);
  const dist = (p: LngLat) => projectOntoLine(p, route, { cumulative: cum }).distanceM;
  if (!h.geometry) return dist(h.location) <= Math.max(h.match_radius_m ?? 0, safety.hazardMatchRadiusM);
  // Line record: does the route follow the restricted line for long enough?
  const lm = safety.lineMatch;
  const len = cumulativeDistances(h.geometry).at(-1) ?? 0;
  const needed = Math.min(lm.minCoverageM, lm.minCoverageFraction * len);
  let best = 0;
  let run = 0;
  let prev: LngLat | null = null;
  let anyClose = false;
  for (let i = 0; i < h.geometry.length - 1; i++) {
    const [ax, ay] = h.geometry[i]!;
    const [bx, by] = h.geometry[i + 1]!;
    const segLen = haversineM({ lng: ax, lat: ay }, { lng: bx, lat: by });
    const k = Math.max(1, Math.ceil(segLen / lm.sampleStepM));
    for (let j = i === 0 ? 0 : 1; j <= k; j++) {
      const p = { lng: ax + ((bx - ax) * j) / k, lat: ay + ((by - ay) * j) / k };
      if (dist(p) <= lm.radiusM) {
        anyClose = true;
        run += prev ? haversineM(prev, p) : 0;
        best = Math.max(best, run);
        prev = p;
      } else {
        run = 0;
        prev = null;
      }
    }
  }
  return anyClose && best >= needed;
}

function oracleViolates(h: Hazard, p: TruckDims): boolean {
  switch (h.type) {
    case 'LOW_CLEARANCE':
      return h.value! < p.height_m + safety.clearanceMarginM;
    case 'UNKNOWN_CLEARANCE':
    case 'UNKNOWN_WEIGHT_LIMIT':
      return true;
    case 'WEIGHT_LIMIT':
      return h.value! < p.weight_kg + safety.weightMarginKg;
    case 'TRUCK_RESTRICTION':
      if (h.restriction === 'MAX_LENGTH') return h.value! < p.length_m;
      if (h.restriction === 'MAX_WIDTH') return h.value! < p.width_m;
      if (h.restriction === 'MAX_AXLES') return h.value! < p.axle_count;
      return true; // NO_TRUCKS, PARKWAY, CLOSED
    case 'HAZMAT_RESTRICTION':
      return p.hazmat.carrying && (h.hazmat_classes.length === 0 || p.hazmat.classes.some((c) => (h.hazmat_classes as readonly number[]).includes(c)));
    case 'ADVISORY':
      return false;
  }
}

function fuzz(dataset: ActiveDataset, seed: number, iterations: number) {
  const r = rng(seed);
  const active = dataset.records.filter((h) => !h.retired);
  let passes = 0;
  let rejects = 0;
  for (let i = 0; i < iterations; i++) {
    const profile = randomProfile(r);
    const near = active[Math.floor(r() * active.length)]!.location;
    const route = randomRoute(r, near);
    const result = validateRoute(route, profile, dataset, safety, NOW, `fuzz-${seed}-${i}`);
    const violated = active.filter((h) => oracleViolates(h, profile) && oracleMatches(h, route));
    if (result.status === 'REJECT') rejects++;
    else passes++;
    if (result.status !== 'REJECT' && violated.length > 0) {
      throw new Error(`seed ${seed} #${i}: ${result.status} but violates ${violated.map((h) => h.id).join(', ')}\nprofile ${JSON.stringify(profile)}\nroute ${JSON.stringify(route)}`);
    }
    // And the converse: every REJECT is explained by a violated record.
    if (result.status === 'REJECT') expect(violated.map((h) => h.id).sort()).toEqual(result.violations.map((v) => v.hazard_id).sort());
  }
  return { passes, rejects };
}

describe('fuzz: no PASS route violates a verified restriction', () => {
  it('the real NY/NJ dataset — 1,500 random profiles × routes', () => {
    const dataset = loadRestrictionDatasets(fromRoot('data/restrictions'), safety).current;
    expect(dataset.records.length).toBeGreaterThan(1000);
    const { passes, rejects } = fuzz(dataset, 20261130, 1_500);
    // The fuzz must exercise both sides, or it proves nothing.
    expect(passes).toBeGreaterThan(50);
    expect(rejects).toBeGreaterThan(50);
  }, 120_000);

  it('a synthetic dataset of LINE records (OSM-style ways) of every type', () => {
    const r = rng(7);
    const types = [
      { type: 'LOW_CLEARANCE', value: () => 2.6 + r() * 2.2 },
      { type: 'WEIGHT_LIMIT', value: () => 5_000 + r() * 40_000 },
      { type: 'UNKNOWN_CLEARANCE', value: () => null },
      { type: 'UNKNOWN_WEIGHT_LIMIT', value: () => null },
      { type: 'TRUCK_RESTRICTION', restriction: 'NO_TRUCKS', value: () => null },
      { type: 'TRUCK_RESTRICTION', restriction: 'MAX_LENGTH', value: () => 8 + r() * 15 },
      { type: 'TRUCK_RESTRICTION', restriction: 'MAX_AXLES', value: () => 2 + Math.floor(r() * 4) },
      { type: 'HAZMAT_RESTRICTION', value: () => null },
      { type: 'ADVISORY', value: () => null },
    ] as const;
    const records: Hazard[] = [];
    for (let i = 0; i < 400; i++) {
      const t = types[i % types.length]!;
      const start = { lng: -74.2 + r() * 0.2, lat: 40.6 + r() * 0.2 };
      const geometry = randomRoute(r, start).slice(0, 2 + Math.floor(r() * 4)) as Array<[number, number]>;
      const mid = geometry[Math.floor(geometry.length / 2)]!;
      records.push(
        hazard({
          id: `syn-${i}`,
          type: t.type,
          value: t.value(),
          restriction: 'restriction' in t ? t.restriction : null,
          hazmat_classes: t.type === 'HAZMAT_RESTRICTION' && r() < 0.5 ? [3] : [],
          location: { lng: mid[0], lat: mid[1] },
          geometry,
          confidence: r() < 0.5 ? 'LOW' : 'HIGH',
          retired: r() < 0.05,
        }),
      );
    }
    const { passes, rejects } = fuzz(datasetOf(records, 'syn-1', safety), 42, 1_500);
    expect(passes).toBeGreaterThan(50);
    expect(rejects).toBeGreaterThan(50);
  }, 120_000);
});

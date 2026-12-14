import { cumulativeDistances, haversineM, type Hazard, type LineCoordinates, type LngLat } from '@drayvision/shared';
import type { AppConfig } from '../../config/index.js';

/**
 * Which restriction records does a route actually encounter?
 *
 *  - LINE records (a restricted stretch of road, e.g. an OSM way tagged maxheight): the route
 *    must travel ALONG the line — follow it for min(minCoverageM, minCoverageFraction × length).
 *    Crossing the line at an intersection, or passing over it on a bridge, is not a match.
 *  - POINT records (a structure location without road geometry, e.g. an NBI bridge): any route
 *    passing within the record's match radius is affected, in either direction. This is
 *    deliberately conservative: it can over-reject (a truck on the bridge deck is matched to the
 *    clearance under it) but it never misses a route that goes under the structure.
 *
 * Matching uses a grid index (records are static per dataset version; the route is bucketed per
 * call) so a long route against thousands of records stays fast. `matchBruteForce` is the
 * reference implementation the fuzz test checks the index against.
 */

const EARTH_R = 6_371_008.8;
const M_PER_DEG = (Math.PI / 180) * EARTH_R;
const toRad = (d: number) => (d * Math.PI) / 180;

export type MatchConfig = Pick<AppConfig['safety'], 'hazardMatchRadiusM' | 'lineMatch'>;

export interface Match {
  hazard: Hazard;
  /** Distance along the route where the record first applies (metres). */
  alongM: number;
}

type BBox = [number, number, number, number]; // w, s, e, n

function expand(b: BBox, metres: number): BBox {
  const dLat = metres / M_PER_DEG;
  const dLng = metres / (M_PER_DEG * Math.max(0.01, Math.cos(toRad((b[1] + b[3]) / 2))));
  return [b[0] - dLng, b[1] - dLat, b[2] + dLng, b[3] + dLat];
}

function lineBBox(line: LineCoordinates): BBox {
  let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
  for (const [x, y] of line) {
    if (x < w) w = x;
    if (x > e) e = x;
    if (y < s) s = y;
    if (y > n) n = y;
  }
  return [w, s, e, n];
}

const pointRadius = (h: Hazard, cfg: MatchConfig): number => Math.max(h.match_radius_m ?? 0, cfg.hazardMatchRadiusM);

export function recordBBox(h: Hazard, cfg: MatchConfig): BBox {
  return h.geometry
    ? expand(lineBBox(h.geometry), cfg.lineMatch.radiusM)
    : expand([h.location.lng, h.location.lat, h.location.lng, h.location.lat], pointRadius(h, cfg));
}

/** Distance from p to segments `segs` of `line` (local equirectangular projection around p). */
function nearest(p: LngLat, line: LineCoordinates, cum: number[], segs: Iterable<number>): { distanceM: number; alongM: number } {
  const cosLat = Math.cos(toRad(p.lat));
  let best = { distanceM: Infinity, alongM: 0 };
  for (const i of segs) {
    const a = line[i]!;
    const b = line[i + 1]!;
    const ax = toRad(a[0] - p.lng) * cosLat * EARTH_R;
    const ay = toRad(a[1] - p.lat) * EARTH_R;
    const bx = toRad(b[0] - p.lng) * cosLat * EARTH_R;
    const by = toRad(b[1] - p.lat) * EARTH_R;
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2));
    const d = Math.hypot(ax + t * dx, ay + t * dy);
    if (d < best.distanceM) best = { distanceM: d, alongM: cum[i]! + t * (cum[i + 1]! - cum[i]!) };
  }
  return best;
}

/** Points every `step` metres along a line (always including both ends). */
export function sampleLine(line: LineCoordinates, step: number): LngLat[] {
  const out: LngLat[] = [{ lng: line[0]![0], lat: line[0]![1] }];
  for (let i = 0; i < line.length - 1; i++) {
    const a = { lng: line[i]![0], lat: line[i]![1] };
    const b = { lng: line[i + 1]![0], lat: line[i + 1]![1] };
    const len = haversineM(a, b);
    const n = Math.max(1, Math.ceil(len / step));
    for (let k = 1; k <= n; k++) out.push({ lng: a.lng + ((b.lng - a.lng) * k) / n, lat: a.lat + ((b.lat - a.lat) * k) / n });
  }
  return out;
}

/** Shared decision for one record against a route, given a "nearest route point" function. */
function decide(h: Hazard, cfg: MatchConfig, near: (p: LngLat) => { distanceM: number; alongM: number }): number | null {
  if (!h.geometry) {
    const r = near(h.location);
    return r.distanceM <= pointRadius(h, cfg) ? r.alongM : null;
  }
  const lm = cfg.lineMatch;
  const samples = sampleLine(h.geometry, lm.sampleStepM);
  const lineLen = cumulativeDistances(h.geometry).at(-1) ?? 0;
  const needed = Math.min(lm.minCoverageM, lm.minCoverageFraction * lineLen);
  // Longest run of consecutive samples the route stays close to.
  let run = 0;
  let runStart: number | null = null;
  let bestRun = 0;
  let bestAlong: number | null = null;
  for (let k = 0; k < samples.length; k++) {
    const r = near(samples[k]!);
    if (r.distanceM <= lm.radiusM) {
      // Coverage only grows between two consecutive samples that are both close to the route.
      if (runStart === null) runStart = r.alongM;
      else run += haversineM(samples[k - 1]!, samples[k]!);
      if (run >= bestRun) {
        bestRun = run;
        bestAlong = runStart;
      }
    } else {
      run = 0;
      runStart = null;
    }
  }
  return bestAlong !== null && bestRun >= needed ? bestAlong : null;
}

/** Reference implementation: every record against every route segment. O(records × segments). */
export function matchBruteForce(geometry: LineCoordinates, records: readonly Hazard[], cfg: MatchConfig): Match[] {
  const cum = cumulativeDistances(geometry);
  const all = Array.from({ length: Math.max(0, geometry.length - 1) }, (_, i) => i);
  const out: Match[] = [];
  for (const h of records) {
    if (h.retired) continue;
    const along = decide(h, cfg, (p) => nearest(p, geometry, cum, all));
    if (along !== null) out.push({ hazard: h, alongM: along });
  }
  return out.sort((a, b) => a.alongM - b.alongM || a.hazard.id.localeCompare(b.hazard.id));
}

/** Grid index over one dataset version's active records. Build once, query per route. */
export class RestrictionIndex {
  private readonly cells = new Map<string, Hazard[]>();
  readonly size: number;

  constructor(
    records: readonly Hazard[],
    private readonly cfg: MatchConfig,
    private readonly cellDeg = 0.005,
  ) {
    let n = 0;
    for (const h of records) {
      if (h.retired) continue;
      n++;
      for (const key of this.cellsOf(recordBBox(h, cfg))) {
        const list = this.cells.get(key);
        if (list) list.push(h);
        else this.cells.set(key, [h]);
      }
    }
    this.size = n;
  }

  private *cellsOf(b: BBox): Generator<string> {
    const c = this.cellDeg;
    for (let x = Math.floor(b[0] / c); x <= Math.floor(b[2] / c); x++) for (let y = Math.floor(b[1] / c); y <= Math.floor(b[3] / c); y++) yield `${x}:${y}`;
  }

  /** Records the route encounters, in route order. */
  match(geometry: LineCoordinates): Match[] {
    if (geometry.length < 2) return [];
    const cum = cumulativeDistances(geometry);
    // Bucket route segments by cell; collect candidate records from the same cells.
    const segsByCell = new Map<string, number[]>();
    const candidates = new Set<Hazard>();
    for (let i = 0; i < geometry.length - 1; i++) {
      const a = geometry[i]!;
      const b = geometry[i + 1]!;
      for (const key of this.cellsOf([Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])])) {
        const list = segsByCell.get(key);
        if (list) list.push(i);
        else segsByCell.set(key, [i]);
        for (const h of this.cells.get(key) ?? []) candidates.add(h);
      }
    }
    const out: Match[] = [];
    for (const h of candidates) {
      // Only the route segments sharing a cell with this record can be within its reach.
      const segs = new Set<number>();
      for (const key of this.cellsOf(recordBBox(h, this.cfg))) for (const i of segsByCell.get(key) ?? []) segs.add(i);
      const along = decide(h, this.cfg, (p) => nearest(p, geometry, cum, segs));
      if (along !== null) out.push({ hazard: h, alongM: along });
    }
    return out.sort((a, b) => a.alongM - b.alongM || a.hazard.id.localeCompare(b.hazard.id));
  }
}

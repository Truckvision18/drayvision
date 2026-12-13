import { cumulativeDistances, type LineCoordinates } from '@drayvision/shared';

/**
 * Planar geometry for the rollout checks, in metres on a local equirectangular projection (good to
 * well under a metre at corridor / state scale). Pull-back hits are EXACT (segment-to-segment), so
 * a route that crosses a pulled-back corridor between two of its vertices is still caught.
 */
type P = readonly [number, number];

const R = 6_371_008.8;
const RAD = Math.PI / 180;

interface Local {
  x: number;
  y: number;
}

const toLocal = (p: P, cosLat: number): Local => ({ x: p[0] * RAD * R * cosLat, y: p[1] * RAD * R });

function pointSegDist(p: Local, a: Local, b: Local): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

const cross = (o: Local, a: Local, b: Local): number => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);

function onSegment(p: Local, a: Local, b: Local): boolean {
  return Math.min(a.x, b.x) <= p.x && p.x <= Math.max(a.x, b.x) && Math.min(a.y, b.y) <= p.y && p.y <= Math.max(a.y, b.y);
}

function segmentsIntersect(a: Local, b: Local, c: Local, d: Local): boolean {
  const d1 = cross(c, d, a);
  const d2 = cross(c, d, b);
  const d3 = cross(a, b, c);
  const d4 = cross(a, b, d);
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) return true;
  return (d1 === 0 && onSegment(a, c, d)) || (d2 === 0 && onSegment(b, c, d)) || (d3 === 0 && onSegment(c, a, b)) || (d4 === 0 && onSegment(d, a, b));
}

/** Exact distance between segments ab and cd (m). */
export function segmentDistanceM(a: P, b: P, c: P, d: P): number {
  const cosLat = Math.cos(((a[1] + b[1] + c[1] + d[1]) / 4) * RAD);
  const [la, lb, lc, ld] = [a, b, c, d].map((p) => toLocal(p, cosLat)) as [Local, Local, Local, Local];
  if (segmentsIntersect(la, lb, lc, ld)) return 0;
  return Math.min(pointSegDist(la, lc, ld), pointSegDist(lb, lc, ld), pointSegDist(lc, la, lb), pointSegDist(ld, la, lb));
}

/** Distance from a point to a polyline (m). */
export function pointToLineM(p: P, line: LineCoordinates): number {
  if (line.length === 1) return segmentDistanceM(p, p, line[0]!, line[0]!);
  let best = Infinity;
  for (let i = 0; i + 1 < line.length; i++) best = Math.min(best, segmentDistanceM(p, p, line[i]!, line[i + 1]!));
  return best;
}

export interface BBox {
  minLng: number;
  minLat: number;
  maxLng: number;
  maxLat: number;
}

/** Bounding box of the points, grown by `padM` metres on every side. */
export function bboxOf(points: LineCoordinates, padM = 0): BBox {
  let minLng = Infinity;
  let minLat = Infinity;
  let maxLng = -Infinity;
  let maxLat = -Infinity;
  for (const [lng, lat] of points) {
    minLng = Math.min(minLng, lng);
    minLat = Math.min(minLat, lat);
    maxLng = Math.max(maxLng, lng);
    maxLat = Math.max(maxLat, lat);
  }
  const dLat = padM / (R * RAD);
  const cos = Math.max(0.01, Math.cos(Math.max(Math.abs(minLat), Math.abs(maxLat)) * RAD));
  const dLng = dLat / cos;
  return { minLng: minLng - dLng, minLat: minLat - dLat, maxLng: maxLng + dLng, maxLat: maxLat + dLat };
}

export const bboxesOverlap = (a: BBox, b: BBox): boolean => a.minLng <= b.maxLng && b.minLng <= a.maxLng && a.minLat <= b.maxLat && b.minLat <= a.maxLat;
export const inBBox = (p: P, b: BBox): boolean => p[0] >= b.minLng && p[0] <= b.maxLng && p[1] >= b.minLat && p[1] <= b.maxLat;

/** Exact: the shortest distance between two polylines (m), or Infinity past `stopBelowM` early-out. */
export function lineToLineM(a: LineCoordinates, b: LineCoordinates, stopBelowM = 0): number {
  let best = Infinity;
  const segsA = a.length === 1 ? [[a[0]!, a[0]!] as const] : a.slice(0, -1).map((p, i) => [p, a[i + 1]!] as const);
  const segsB = b.length === 1 ? [[b[0]!, b[0]!] as const] : b.slice(0, -1).map((p, i) => [p, b[i + 1]!] as const);
  for (const [p, q] of segsA) {
    for (const [r, s] of segsB) {
      best = Math.min(best, segmentDistanceM(p, q, r, s));
      if (best <= stopBelowM) return best;
    }
  }
  return best;
}

/** Ray casting; a point on an edge counts as inside. */
export function pointInRing(p: P, ring: LineCoordinates): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i]!;
    const [xj, yj] = ring[j]!;
    if (segmentDistanceM(p, p, ring[i]!, ring[j]!) < 0.01) return true;
    if (yi > p[1] !== yj > p[1] && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Exact: does the polyline enter the ring (a vertex inside, or an edge crossed)? */
export function lineTouchesRing(line: LineCoordinates, ring: LineCoordinates): boolean {
  if (line.some((p) => pointInRing(p, ring))) return true;
  return lineToLineM(line, ring) === 0;
}

/** Every vertex, plus points at most `spacingM` apart along each segment. */
export function samplesAlong(line: LineCoordinates, spacingM: number): P[] {
  const out: P[] = [];
  for (let i = 0; i < line.length; i++) {
    const a = line[i]!;
    out.push(a);
    const b = line[i + 1];
    if (!b) break;
    const len = segmentDistanceM(a, a, b, b);
    const n = Math.floor(len / spacingM);
    for (let k = 1; k <= n; k++) {
      const t = k / (n + 1);
      out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
    }
  }
  return out;
}

/**
 * The rest of the polyline from `alongM` metres along it (measured as the app's progress tracker
 * measures it: cumulativeDistances), starting at the interpolated point. At or past the end: the
 * last point.
 */
export function lineFrom(line: LineCoordinates, alongM: number): LineCoordinates {
  if (!(alongM > 0) || line.length < 2) return line;
  const cum = cumulativeDistances(line);
  for (let i = 0; i + 1 < line.length; i++) {
    if (cum[i + 1]! <= alongM) continue;
    const a = line[i]!;
    const b = line[i + 1]!;
    const seg = cum[i + 1]! - cum[i]!;
    const t = seg === 0 ? 0 : (alongM - cum[i]!) / seg;
    return [[a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], ...line.slice(i + 1)];
  }
  const last = line[line.length - 1]!;
  return [last, last];
}

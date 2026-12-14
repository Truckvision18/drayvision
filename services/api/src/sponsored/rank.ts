/**
 * Where sponsored results go in a directory search (Phase 12). Pure, so the rule is testable on
 * its own:
 *
 *   An ad is never ranked above an organic result that is safety-relevant (designated truck
 *   parking, a rest area) or clearly more relevant (score ≥ clearlyMoreRelevantRatio × the ad's).
 *
 * Organic and sponsored results are scored the same way (`relevance`); the ad is placed right
 * after the last organic result it may not outrank, and ads keep their own order. Every sponsored
 * item carries its "Sponsored" label inside it, so wherever it lands, the label goes with it.
 */

export interface Scored<T> {
  item: T;
  score: number;
  distance_m: number;
  /** Stable tie-break (an id). */
  key: string;
}

export interface OrganicScored<T> extends Scored<T> {
  safety_relevant: boolean;
}

export type Ranked<O, S> = { type: 'ORGANIC'; rank: number; entry: OrganicScored<O> } | { type: 'SPONSORED'; rank: number; entry: Scored<S> };

/** Relevance: halves every `halfKm` of distance; a free-text query that doesn't match scores 0 (filtered out). */
export function relevance(distanceM: number, halfKm: number): number {
  return 0.5 ** (distanceM / 1000 / halfKm);
}

/** Every query token appears in the text (case-insensitive). No query matches everything. */
export function matchesQuery(text: string, query: string | null): boolean {
  if (!query) return true;
  const hay = text.toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((t) => hay.includes(t));
}

export function byRelevance<T>(a: Scored<T>, b: Scored<T>): number {
  return b.score - a.score || a.distance_m - b.distance_m || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
}

/**
 * Interleave sorted organic results with sorted ads. `organic` and `ads` must already be sorted
 * by `byRelevance` and cut to what will be shown.
 */
export function interleave<O, S>(organic: readonly OrganicScored<O>[], ads: readonly Scored<S>[], clearlyMoreRelevantRatio: number): Ranked<O, S>[] {
  // positions[i] = how many organic results sit above ad i.
  const positions: number[] = [];
  let floor = 0;
  for (const ad of ads) {
    let lastProtected = -1;
    organic.forEach((o, idx) => {
      if (o.safety_relevant || o.score >= clearlyMoreRelevantRatio * ad.score) lastProtected = idx;
    });
    const pos = Math.max(floor, lastProtected + 1);
    positions.push(pos);
    floor = pos;
  }
  const out: Ranked<O, S>[] = [];
  let a = 0;
  for (let o = 0; o <= organic.length; o++) {
    while (a < ads.length && positions[a] === o) out.push({ type: 'SPONSORED', rank: 0, entry: ads[a++]! });
    if (o < organic.length) out.push({ type: 'ORGANIC', rank: 0, entry: organic[o]! });
  }
  return out.map((r, i) => ({ ...r, rank: i + 1 }));
}

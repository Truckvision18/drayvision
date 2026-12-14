import { navigationTarget, type DestinationMatch, type Facility } from '@drayvision/shared';

/**
 * Typed delivery address (or facility name) → facilities in OUR directory (Phase 9 step 2). There
 * is no external geocoder: an address outside the directory is not guessed at.
 */
const ABBREVIATIONS: Record<string, string> = {
  st: 'street',
  ave: 'avenue',
  av: 'avenue',
  rd: 'road',
  blvd: 'boulevard',
  dr: 'drive',
  hwy: 'highway',
  pkwy: 'parkway',
  ln: 'lane',
  ct: 'court',
  pl: 'place',
  tpke: 'turnpike',
  ste: 'suite',
  n: 'north',
  s: 'south',
  e: 'east',
  w: 'west',
  nj: 'new jersey',
  ny: 'new york',
};

export function addressTokens(s: string): string[] {
  return s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean)
    .flatMap((t) => (ABBREVIATIONS[t] ?? t).split(' '));
}

export const RESOLVE_MIN_QUERY = 3;
export const RESOLVE_MAX_MATCHES = 5;

export function resolveDestination(query: string, facilities: Facility[]): DestinationMatch[] {
  const q = addressTokens(query);
  if (q.join('').length < RESOLVE_MIN_QUERY) return [];
  const scored: Array<{ m: DestinationMatch; score: number }> = [];
  for (const f of facilities) {
    const addr = addressTokens(f.street_address);
    const addrSet = new Set(addr);
    const base = { facility_id: f.id, name: f.name, kind: f.kind, street_address: f.street_address, target_kind: navigationTarget(f).kind };
    // Address: every typed token appears in the facility's address (abbreviations expanded).
    if (q.every((t) => addrSet.has(t))) {
      const exact = q.length === addr.length;
      scored.push({ m: { ...base, matched_on: 'ADDRESS' }, score: 2 + (exact ? 1 : q.length / addr.length) });
      continue;
    }
    // Name: the typed words appear, in order, in the facility name.
    const name = addressTokens(f.name).join(' ');
    if (` ${name} `.includes(` ${q.join(' ')} `)) scored.push({ m: { ...base, matched_on: 'NAME' }, score: 1 + q.length / Math.max(1, name.split(' ').length) });
  }
  return scored
    .sort((a, b) => b.score - a.score || a.m.name.localeCompare(b.m.name))
    .slice(0, RESOLVE_MAX_MATCHES)
    .map((s) => s.m);
}

import { kgToPounds, METRES_PER_FOOT, metresToMiles, type Route, type RouteHazard, type TruckProfile } from '@drayvision/shared';
import { formatClock, formatDuration } from '../navigation/format';
import type { TollConsent } from '../tolls/TollConsentContext';

/**
 * Addendum v1.3 peek / half content as plain data: the fit strip, the one-line arrival summary,
 * the stats row and the plain-word route names. Every figure comes from the selected route the
 * API returned (the Phase 5 safety result, Phase 6 toll estimate) and the driver's own truck
 * profile — nothing here is sample data.
 */

/** Feet and inches. Clearances round DOWN and the truck rounds UP, so the margin is never overstated. */
export function feetInches(m: number, round: 'down' | 'up'): string {
  const inches = (m / METRES_PER_FOOT) * 12;
  const n = round === 'down' ? Math.floor(inches + 1e-9) : Math.ceil(inches - 1e-9);
  return `${Math.floor(n / 12)}′${n % 12}″`;
}

const lowClearances = (r: Route): RouteHazard[] => r.safety_result.hazards.filter((h) => h.hazard.type === 'LOW_CLEARANCE' && h.hazard.value !== null);

/** The lowest bridge on the route (metres), if our data has any. */
export function lowestBridgeM(r: Route): number | null {
  const v = lowClearances(r).map((h) => h.hazard.value!);
  return v.length ? Math.min(...v) : null;
}

/** Bridges button badge: how many low-clearance structures the selected route passes under. */
export const lowBridgeCount = (r: Route | null): number => (r ? lowClearances(r).length : 0);

/** A clearance the safety layer called tight for this truck (Phase 5 warn band). */
export const hasTightBridge = (r: Route): boolean => lowClearances(r).some((h) => h.verdict === 'WARNING');

export type FitTone = 'fits' | 'tight' | 'caution' | 'blocked' | 'neutral';
export interface FitStrip {
  tone: FitTone;
  /** e.g. "✅ Fits your truck — Lowest bridge 14′0″ · you: 13′6″ · weight & bans checked" */
  text: string;
}

/** The fit strip for the selected route. A REJECTed route never reaches the app (navState filters it). */
export function routeFit(r: Route, truckHeightM: number): FitStrip {
  const you = `you: ${feetInches(truckHeightM, 'up')}`;
  const lowest = lowestBridgeM(r);
  const bridge = lowest !== null ? `Lowest bridge ${feetInches(lowest, 'down')}` : 'No low bridges on file';
  switch (r.safety_result.status) {
    case 'PASS':
      return { tone: 'fits', text: `✅ Fits your truck — ${bridge} · ${you} · weight & bans checked` };
    case 'PASS_WITH_WARNINGS': {
      if (hasTightBridge(r)) return { tone: 'tight', text: `⚠️ TIGHT — ${bridge} · ${you} · check the posted clearance` };
      const n = r.safety_result.warnings.length;
      return { tone: 'caution', text: `⚠️ Fits, with ${n} caution${n === 1 ? '' : 's'} to check — ${bridge} · ${you}` };
    }
    case 'REJECT':
      return { tone: 'blocked', text: '⛔ Not safe for your truck' };
  }
}

/** Before there is a route: which truck every check will run for (the v1.1 "My Truck" chip). */
export function truckSummary(p: Pick<TruckProfile, 'height_m' | 'weight_kg' | 'axle_count'>): string {
  const parts = [
    p.height_m !== null ? feetInches(p.height_m, 'up') : null,
    p.weight_kg !== null ? `${Math.round(kgToPounds(p.weight_kg)).toLocaleString('en-US')} lb` : null,
    p.axle_count !== null ? `${p.axle_count} axles` : null,
  ].filter((x): x is string => x !== null);
  return parts.join(' · ');
}

/** When the driver gets there: the later of now and the requested departure, plus the drive. */
export function arrivalTime(r: Route, now: number): Date {
  return new Date(Math.max(now, Date.parse(r.departure_time)) + r.duration_s * 1000);
}

export const milesText = (m: number): string => `${metresToMiles(m).toFixed(1)} mi`;

/** Short toll words for the arrival line / stats row; null = say nothing (estimates never asked for). */
export function tollShort(r: Route, consent: TollConsent): { line: string; stat: string } | null {
  switch (r.toll.status) {
    case 'ESTIMATED':
      return { line: `Tolls $${r.toll.estimate.total.toFixed(2)} est.`, stat: `$${r.toll.estimate.total.toFixed(2)}` };
    case 'UNAVAILABLE':
      return { line: 'Toll estimate unavailable', stat: '—' };
    case 'NOT_REQUESTED':
      return consent === 'declined' ? { line: 'Toll estimates off', stat: 'Off' } : null;
  }
}

/** "10:58 AM · 26 min — Port Newark · 11.4 mi · Tolls $8.50 est." */
export function arrivalLine(r: Route, destination: string, consent: TollConsent, now: number): string {
  const toll = tollShort(r, consent);
  return [`${formatClock(arrivalTime(r, now))} · ${formatDuration(r.duration_s)} — ${destination}`, milesText(r.distance_m), ...(toll ? [toll.line] : [])].join(' · ');
}

export interface TripStat {
  key: 'arrive' | 'drive' | 'distance' | 'tolls';
  label: string;
  value: string;
}

/** The slim stats row: Arrive / Drive / Distance / Tolls est. — nothing else competes with these four. */
export function tripStats(r: Route, consent: TollConsent, now: number): TripStat[] {
  return [
    { key: 'arrive', label: 'Arrive', value: formatClock(arrivalTime(r, now)) },
    { key: 'drive', label: 'Drive', value: formatDuration(r.duration_s) },
    { key: 'distance', label: 'Distance', value: milesText(r.distance_m) },
    { key: 'tolls', label: 'Tolls est.', value: tollShort(r, consent)?.stat ?? '—' },
  ];
}

export interface RouteOptionName {
  name: string;
  reason: string;
}

/**
 * Plain-word names for the route options (v1.1: "Best for your truck" / "No tolls" / "Shorter,
 * but tight bridge"), each with its reason. Names are unique; the order is the API's.
 */
export function routeOptionNames(routes: Route[]): RouteOptionName[] {
  const fastest = argMin(routes, (r) => r.duration_s);
  const shortest = argMin(routes, (r) => r.distance_m);
  const clean = routes.map((r, i) => [r, i] as const).filter(([r]) => r.safety_result.status === 'PASS');
  const best = clean.length ? clean.reduce((a, b) => (b[0].duration_s < a[0].duration_s ? b : a))[1] : -1;
  const anyToll = routes.some((r) => r.has_toll);
  const taken = new Set<string>();
  const take = (name: string, reason: string): RouteOptionName | null => {
    if (taken.has(name)) return null;
    taken.add(name);
    return { name, reason };
  };
  return routes.map((r, i) => {
    const warnings = r.safety_result.warnings.length;
    const cautions = warnings > 0 ? `${warnings} caution${warnings === 1 ? '' : 's'} to check` : 'No cautions on this route';
    return (
      (i === best ? take('Best for your truck', i === fastest ? 'No cautions, and the quickest' : 'No cautions on this route') : null) ??
      (!r.has_toll && anyToll ? take('No tolls', `Avoids toll roads · ${cautions.toLowerCase()}`) : null) ??
      (i === shortest && hasTightBridge(r) ? take('Shorter, but tight bridge', 'Fewest miles, under a tight clearance — check the posted sign') : null) ??
      (i === shortest && routes.length > 1 ? take('Shortest', `Fewest miles · ${cautions.toLowerCase()}`) : null) ??
      (i === fastest && routes.length > 1 ? take('Fastest', `Quickest arrival · ${cautions.toLowerCase()}`) : null) ??
      (warnings > 0 ? take('With cautions', cautions) : null) ??
      take(`Option ${i + 1}`, cautions) ?? { name: `Option ${i + 1}`, reason: cautions }
    );
  });
}

function argMin<T>(xs: T[], f: (x: T) => number): number {
  let best = -1;
  xs.forEach((x, i) => {
    if (best < 0 || f(x) < f(xs[best]!)) best = i;
  });
  return best;
}

import { cumulativeDistances, type TollSegmentInput } from '@drayvision/shared';
import type { TollProvider } from './types.js';

/**
 * Deterministic MOCK toll provider for dev and tests — its prices are NOT real tolls.
 * A virtual "gantry" every 5 km of route; price scales with axle count, a transponder discount
 * applies when the truck carries E-ZPass, and weekday peak departures (13:00–16:00 and
 * 21:00–24:00 UTC ≈ NY/NJ rush hours) cost more — so tests can see every material input.
 */
export const MOCK_GANTRY_SPACING_M = 5_000;

export const mockTolls: TollProvider = {
  name: 'mock',
  rightsId: 'osm',
  displayName: 'Mock toll provider (not real tolls)',
  shares: ['route geometry', 'departure time', 'truck axles, weight, height, length, width', 'transponders carried'],
  privacyUrl: null,
  async estimate(geometry, profile, departureTime) {
    const cum = cumulativeDistances(geometry);
    const length = cum.at(-1) ?? 0;
    const ezpass = profile.transponders.some((t) => t.network === 'E_ZPASS');
    const hour = departureTime.getUTCHours();
    const day = departureTime.getUTCDay();
    const peak = day >= 1 && day <= 5 && ((hour >= 13 && hour < 16) || hour >= 21);
    const unit = Math.round(100 * (profile.axle_count - 1) * (ezpass ? 0.85 : 1) * (peak ? 1.25 : 1)) / 100;
    const per_segment: TollSegmentInput[] = [];
    for (let at = MOCK_GANTRY_SPACING_M, n = 1; at <= length; at += MOCK_GANTRY_SPACING_M, n++) {
      const i = Math.max(0, cum.findIndex((d) => d >= at) - 1);
      per_segment.push({
        facility: `Mock gantry ${n}`,
        amount: unit,
        payment: ezpass ? 'TRANSPONDER' : 'TOLL_BY_PLATE',
        begin_shape_index: i,
        end_shape_index: i + 1,
        location: { lng: geometry[i]![0], lat: geometry[i]![1] },
      });
    }
    const total = Math.round(per_segment.reduce((s, x) => s + x.amount, 0) * 100) / 100;
    return { total, per_segment, currency: 'USD', provider: 'mock', transponders_applied: [...new Set(profile.transponders.map((t) => t.network))] };
  },
};

import { sumsToTotal, TollSegmentSchema, type CompleteTruckProfile, type LineCoordinates } from '@drayvision/shared';
import { describe, expect, it } from 'vitest';
import type { TollProvider } from '../src/providers/tolls/types.js';

/**
 * The contract EVERY toll provider adapter must pass (mock, Tollsmart once its documentation is
 * in hand, or a second vendor): the abstraction promises these properties to route code.
 */
export function tollProviderContract(name: string, make: () => TollProvider, scenario: { geometry: LineCoordinates; profile: CompleteTruckProfile; departure: Date }): void {
  describe(`toll provider contract: ${name}`, () => {
    it('identifies itself and the rights entry that governs caching, plus what it is sent (disclosure)', () => {
      const p = make();
      expect(p.name).toMatch(/^[a-z0-9-]+$/);
      expect(p.rightsId.length).toBeGreaterThan(0);
      expect(p.displayName.length).toBeGreaterThan(0);
      expect(p.shares.length).toBeGreaterThan(0);
    });

    it('quotes USD, non-negative, with per-segment amounts that sum to the total', async () => {
      const q = await make().estimate(scenario.geometry, scenario.profile, scenario.departure);
      expect(q.currency).toBe('USD');
      expect(q.total).toBeGreaterThanOrEqual(0);
      const segments = q.per_segment.map((s) => TollSegmentSchema.parse(s));
      expect(sumsToTotal(segments, q.total)).toBe(true);
      for (const s of segments) {
        if (s.begin_shape_index !== null) expect(s.begin_shape_index).toBeLessThan(scenario.geometry.length);
        if (s.end_shape_index !== null) expect(s.end_shape_index).toBeLessThan(scenario.geometry.length);
      }
    });

    it('only applies transponders the truck actually carries', async () => {
      const q = await make().estimate(scenario.geometry, scenario.profile, scenario.departure);
      const carried = new Set(scenario.profile.transponders.map((t) => t.network));
      for (const t of q.transponders_applied) expect(carried.has(t)).toBe(true);
      const none = await make().estimate(scenario.geometry, { ...scenario.profile, transponders: [] }, scenario.departure);
      expect(none.transponders_applied).toEqual([]);
    });

    it('is deterministic for the same route, truck and departure (so a cached estimate equals a fresh one)', async () => {
      const a = await make().estimate(scenario.geometry, scenario.profile, scenario.departure);
      const b = await make().estimate(scenario.geometry, scenario.profile, scenario.departure);
      expect(b.total).toBe(a.total);
    });
  });
}

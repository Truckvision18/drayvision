/**
 * The routing-engine contract. Every adapter behind `providers.routing` must pass this — the
 * Valhalla adapter (integration tests, real engine) and any future GraphHopper adapter alike.
 * Swapping engines is then a config + adapter change: write the adapter, run this suite.
 */
import { EngineRouteSchema, type CompleteTruckProfile, type LngLat } from '@drayvision/shared';
import { describe, expect, it } from 'vitest';
import { ENGINE_PROFILE_FIELDS, type RoutingProvider } from '../src/providers/types.js';

export interface ContractScenario {
  /** A routable trip on the engine's graph. */
  origin: LngLat;
  destination: LngLat;
  profile: CompleteTruckProfile;
  /** A point with no road near it (expect a 422 NO_ROUTE), when the graph allows one. */
  offNetwork?: LngLat;
  /** Two profiles the engine MUST route differently on this trip (e.g. tall vs standard). */
  differentiated?: { tall: CompleteTruckProfile; standard: CompleteTruckProfile };
}

export function routingEngineContract(name: string, makeEngine: () => RoutingProvider, scenario: ContractScenario): void {
  describe(`routing engine contract: ${name}`, () => {
    const req = (alternates = 0, profile = scenario.profile) => ({ origin: scenario.origin, destination: scenario.destination, profile, alternates });

    it('maps every truck-profile dimension into engine constraints', () => {
      expect([...makeEngine().capabilities.profileFields].sort()).toEqual([...ENGINE_PROFILE_FIELDS].sort());
    });

    it('identifies itself for data_versions', () => {
      expect(makeEngine().engine).toMatch(/^\S+ \S+$/);
    });

    it('returns candidates in the shared engine-route schema', async () => {
      const routes = await makeEngine().route(req());
      expect(routes.length).toBeGreaterThan(0);
      for (const r of routes) expect(EngineRouteSchema.safeParse(r).success).toBe(true);
    });

    it('maneuvers start with depart, end with arrive, and tile the geometry without gaps', async () => {
      const [r] = await makeEngine().route(req());
      const ms = r!.maneuvers;
      expect(ms[0]!.type).toBe('depart');
      expect(ms.at(-1)!.type).toBe('arrive');
      expect(ms[0]!.begin_shape_index).toBe(0);
      expect(ms.at(-1)!.end_shape_index).toBe(r!.geometry.length - 1);
      for (let i = 1; i < ms.length; i++) expect(ms[i]!.begin_shape_index).toBe(ms[i - 1]!.end_shape_index);
      for (const m of ms) expect(typeof m.toll === 'boolean' && typeof m.ferry === 'boolean').toBe(true);
      expect(r!.has_toll).toBe(ms.some((m) => m.toll));
      expect(r!.has_ferry).toBe(ms.some((m) => m.ferry));
    });

    it('honours the alternates request and its cap', async () => {
      const engine = makeEngine();
      expect(await engine.route(req(0))).toHaveLength(1);
      const many = await engine.route(req(3));
      expect(many.length).toBeLessThanOrEqual(1 + Math.min(3, engine.capabilities.maxAlternates));
    });

    it('stamps the graph version it reports in status()', async () => {
      const engine = makeEngine();
      const [r] = await engine.route(req());
      const s = await engine.status();
      expect(s.up).toBe(true);
      expect(r!.graph_version).toBe(s.graphVersion);
    });

    if (scenario.offNetwork) {
      it('answers NO_ROUTE (422) for a point off the network', async () => {
        const err = await makeEngine()
          .route({ ...req(), origin: scenario.offNetwork! })
          .catch((e: unknown) => e);
        expect(err).toMatchObject({ statusCode: 422, code: 'NO_ROUTE' });
      });
    }

    if (scenario.differentiated) {
      it('routes a tall/heavy truck differently from a standard one where the network demands it', async () => {
        const engine = makeEngine();
        const [tall] = await engine.route(req(0, scenario.differentiated!.tall));
        const [std] = await engine.route(req(0, scenario.differentiated!.standard));
        expect(JSON.stringify(tall!.geometry)).not.toBe(JSON.stringify(std!.geometry));
      });
    }
  });
}

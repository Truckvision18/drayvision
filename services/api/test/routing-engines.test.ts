import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../config/index.js';
import { createProviders, RoutingEngineNotBuiltError } from '../src/providers/index.js';
import { mockRouting } from '../src/providers/mock.js';
import { ValhallaRouting } from '../src/providers/valhalla.js';
import { rig } from './helpers.js';
import { routingEngineContract } from './routing-engine.contract.js';

// The in-process mock must honour the same contract as real engines (it backs every unit test).
routingEngineContract('mock', () => mockRouting, { origin: { lng: -74, lat: 40.7 }, destination: { lng: -74, lat: 40.71 }, profile: rig });

describe('routing engine registry (config + adapter swap)', () => {
  it('selects the adapter from config', () => {
    expect(createProviders(loadConfig('test', {}, {}), {}).routing.name).toBe('mock');
    const v = createProviders(loadConfig('dev', {}, {}), {}, { routingGraphVersion: '2026-11-01', routingEngineVersion: '3.9.1' }).routing;
    expect(v).toBeInstanceOf(ValhallaRouting);
    expect(v.engine).toBe('valhalla 3.9.1');
    expect(v.capabilities.maxAlternates).toBe(3);
  });

  it('graphhopper is a known fallback that fails at boot until its adapter exists', () => {
    expect(() => createProviders(loadConfig('test', { providers: { routing: 'graphhopper' } }, {}), {})).toThrow(RoutingEngineNotBuiltError);
    expect(() => createProviders(loadConfig('test', { providers: { routing: 'graphhopper' } }, {}), {})).toThrow(/services\/routing\/README\.md/);
  });
});

describe('Valhalla adapter: segment flags and alternates', () => {
  const trip = (flags: { toll?: boolean; ferry?: boolean }) => ({
    summary: { length: 2, time: 200, has_toll: flags.toll ?? false, has_ferry: flags.ferry ?? false },
    legs: [
      {
        shape: '_p~iF~ps|U_ulLnnqC_mqNvxq`@',
        summary: { length: 2, time: 200 },
        maneuvers: [
          { instruction: 'Go', type: 1, length: 1, time: 100, begin_shape_index: 0, end_shape_index: 1 },
          { instruction: 'Take the ferry', type: 28, length: 1, time: 100, begin_shape_index: 1, end_shape_index: 2, ...(flags.toll ? { toll: true } : {}), ...(flags.ferry ? { ferry: true } : {}) },
          { instruction: 'Arrive', type: 4, length: 0, time: 0, begin_shape_index: 2, end_shape_index: 2 },
        ],
      },
    ],
  });
  const engine = (fetchImpl: unknown, maxAlternates = 3) =>
    new ValhallaRouting({ baseUrl: 'http://v', timeoutMs: 1000, maxAlternates, truckCosting: loadConfig('test', {}, {}).routing.truckCosting, graphVersion: 'g', engineVersion: '3.9.1', fetchImpl: fetchImpl as typeof fetch });
  const req = { origin: { lng: 0, lat: 0 }, destination: { lng: 1, lat: 1 }, profile: rig, alternates: 3 };

  it('carries per-segment toll and ferry flags and route-level summaries', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ trip: trip({ toll: true, ferry: true }) })));
    const [r] = await engine(f).route(req);
    expect(r!.maneuvers.map((m) => [m.toll, m.ferry])).toEqual([
      [false, false],
      [true, true],
      [false, false],
    ]);
    expect(r!.maneuvers[1]!.type).toBe('ferry');
    expect([r!.has_toll, r!.has_ferry]).toEqual([true, true]);
  });

  it('never asks for more alternates than the deployment allows', async () => {
    const f = vi.fn(async (_u: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { alternates?: number };
      expect(body.alternates).toBe(2);
      return new Response(JSON.stringify({ trip: trip({}) }));
    });
    await engine(f, 2).route(req);
    const none = vi.fn(async (_u: string, init?: RequestInit) => {
      expect(JSON.parse(String(init?.body))).not.toHaveProperty('alternates');
      return new Response(JSON.stringify({ trip: trip({}) }));
    });
    await engine(none).route({ ...req, alternates: 0 });
  });

  it('passes all six truck-profile dimensions to Valhalla truck costing', () => {
    const t = ValhallaRouting.costingOptions({ ...rig, hazmat: { carrying: true, classes: [3] } }, loadConfig('test', {}, {}).routing.truckCosting).truck as Record<string, unknown>;
    expect(t).toMatchObject({ height: rig.height_m, width: rig.width_m, length: rig.length_m, weight: rig.weight_kg / 1000, axle_count: rig.axle_count, hazmat: true });
  });
});

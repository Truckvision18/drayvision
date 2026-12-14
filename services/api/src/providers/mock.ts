import { haversineM } from '@drayvision/shared';
import { mockTolls } from './tolls/mock.js';
import { MockImagery } from './imagery/mock.js';
import type { Providers, RoutingProvider } from './types.js';

/**
 * Deterministic in-process providers. Used by unit tests and by any environment whose config
 * selects `mock`. They never touch the network and never require a key.
 */

const mockSource = { kind: 'OFFICIAL' as const, name: 'mock', dataset_version: 'mock', retrieved_at: '2026-01-01T00:00:00Z', rights_id: 'osm' };

export const mockRouting: RoutingProvider = {
  name: 'mock',
  engine: 'mock 0',
  capabilities: { maxAlternates: 0, profileFields: ['height_m', 'weight_kg', 'length_m', 'width_m', 'axle_count', 'hazmat'] },
  async route({ origin, destination }) {
    const distance_m = haversineM(origin, destination);
    // Straight line at a nominal 40 km/h purely so the shape is plausible in tests.
    const duration_s = distance_m / (40_000 / 3600);
    return [
      {
        geometry: [
          [origin.lng, origin.lat],
          [destination.lng, destination.lat],
        ],
        maneuvers: [
          { instruction: 'Depart', verbal_instruction: null, type: 'depart', distance_m, duration_s, location: origin, street_names: [], begin_shape_index: 0, end_shape_index: 1, toll: false, ferry: false },
          { instruction: 'Arrive', verbal_instruction: null, type: 'arrive', distance_m: 0, duration_s: 0, location: destination, street_names: [], begin_shape_index: 1, end_shape_index: 1, toll: false, ferry: false },
        ],
        distance_m,
        duration_s,
        has_toll: false,
        has_ferry: false,
        graph_version: 'mock',
      },
    ];
  },
  async status() {
    return { up: true, graphVersion: 'mock' };
  },
};

export { mockTolls } from './tolls/mock.js';

export const mockProviders: Providers = {
  routing: mockRouting,
  tolls: mockTolls,
  imagery: { primary: new MockImagery(), fallback: null },
};

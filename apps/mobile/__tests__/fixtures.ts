import {
  COVERAGE_NOTICE,
  RouteSchema,
  TruckProfileSchema,
  type Route,
  type RouteResponse,
  type SafetyStatus,
  type TruckProfile,
} from '@drayvision/shared';

/** A complete 40' container rig, as the server would return it. Validated against the shared schema. */
export function profile(over: Partial<TruckProfile> = {}): TruckProfile {
  return TruckProfileSchema.parse({
    id: 'truck-1',
    account_id: 'dev-device-account',
    version: 1,
    name: 'Volvo + 40ft chassis',
    height_m: 4.11,
    weight_kg: 36_287.39, // 80,000 lb
    length_m: 21.03,
    width_m: 2.59,
    axle_count: 5,
    hazmat: { carrying: false, classes: [] },
    transponders: [{ network: 'E_ZPASS', label: null }],
    home_terminal: null,
    is_default: true,
    created_at: '2026-11-06T12:00:00.000Z',
    updated_at: '2026-11-06T12:00:00.000Z',
    ...over,
  });
}

/**
 * L-shaped test route near Null Island: depart north ~1112 m, turn right, east ~1112 m, arrive.
 *   (0,0) ──north──▶ (0,0.01) ──east──▶ (0.01,0.01)
 * Computed for `truck` at `version` (defaults: truck-1 v1). Validated against the shared schema.
 */
export function lRoute(id = 'r1', status: SafetyStatus = 'PASS', truck: Pick<TruckProfile, 'id' | 'version'> = { id: 'truck-1', version: 1 }): Route {
  return RouteSchema.parse({
    route_id: id,
    origin: { lng: 0, lat: 0 },
    destination: { lng: 0.01, lat: 0.01 },
    destination_facility_id: null,
    geometry: [
      [0, 0],
      [0, 0.01],
      [0.01, 0.01],
    ],
    maneuvers: [
      { instruction: 'Drive north.', verbal_instruction: null, type: 'depart', distance_m: 1112, duration_s: 100, location: { lng: 0, lat: 0 }, street_names: [], begin_shape_index: 0, end_shape_index: 1, toll: false, ferry: false },
      {
        instruction: 'Turn right onto Port St.',
        verbal_instruction: 'Turn right onto Port Street.',
        type: 'right',
        distance_m: 1112,
        duration_s: 100,
        location: { lng: 0, lat: 0.01 },
        street_names: ['Port St'],
        begin_shape_index: 1,
        end_shape_index: 2,
        toll: true,
        ferry: false,
      },
      { instruction: 'Arrive.', verbal_instruction: null, type: 'arrive', distance_m: 0, duration_s: 0, location: { lng: 0.01, lat: 0.01 }, street_names: [], begin_shape_index: 2, end_shape_index: 2, toll: false, ferry: false },
    ],
    distance_m: 2224,
    duration_s: 200,
    has_toll: true,
    has_ferry: false,
    candidate_index: 0,
    departure_time: '2026-11-06T13:00:00.000Z',
    toll: { status: 'NOT_REQUESTED' },
    safety_result: {
      status,
      validation_id: `val-${id}`,
      hazards: [],
      violations: status === 'REJECT' ? [finding('h', 'Clearance 12′9″ (3.90 m) is too low for your truck')] : [],
      warnings: status === 'PASS_WITH_WARNINGS' ? [finding('w', 'Tight clearance: 13′10″ (4.22 m) for your 13′5″ (4.11 m) truck')] : [],
      restrictions_version: 'rv1',
      notice: COVERAGE_NOTICE,
      validated_at: '2026-11-06T13:00:00.000Z',
    },
    data_versions: { routing_graph: '2026-11-05', routing_region: 'nynj-metro', routing_engine: 'valhalla 3.9.1', restrictions: 'rv1', rights_registry: 'rr1', truck_profile_id: truck.id, truck_profile_version: truck.version },
    computed_at: '2026-11-06T13:00:00.000Z',
  });
}

const finding = (hazard_id: string, reason: string) => ({
  hazard_id,
  type: 'LOW_CLEARANCE' as const,
  reason,
  source: { source_id: 'fhwa-nbi-nj', source_name: 'FHWA National Bridge Inventory (NJDOT submission)', source_date: '2024-06-01', dataset_version: 'NBI 2025', source_record_id: '0206179' },
});

/** A toll estimate as the API returns it (per-segment amounts sum to the total). */
export const estimatedToll = (route_id: string, computed_at = '2026-11-06T13:00:00.000Z'): Route['toll'] => ({
  status: 'ESTIMATED',
  estimate: {
    toll_estimate_id: `toll-${route_id}`,
    route_id,
    currency: 'USD',
    total: 21.5,
    per_segment: [
      { facility: 'Goethals Bridge', amount: 17.25, payment: 'TRANSPONDER', begin_shape_index: null, end_shape_index: null, location: null },
      { facility: 'NJ Turnpike 13 to 14', amount: 4.25, payment: 'TRANSPONDER', begin_shape_index: null, end_shape_index: null, location: null },
    ],
    transponders_applied: ['E_ZPASS'],
    is_estimate: true,
    provider: 'mock',
    computed_at,
    departure_time: '2026-11-06T13:00:00.000Z',
    cache_key: `mock:${route_id}`,
    cached: false,
    truck_profile_id: 'truck-1',
    truck_profile_version: 1,
  },
});

export const response = (...routes: Route[]): RouteResponse => ({
  outcome: routes.length > 0 ? 'ROUTES' : 'NO_VERIFIED_SAFE_ROUTE',
  routes,
  rejected: [],
  primary_rejected: false,
  blocking_hazards: [],
  message: null,
  avoided_traffic: [],
});

/** The server's NO_VERIFIED_SAFE_ROUTE answer: nothing offered, the blocking hazards listed. */
export const refusal = (): RouteResponse => ({
  outcome: 'NO_VERIFIED_SAFE_ROUTE',
  routes: [],
  rejected: [{ route_id: 'rej-0', candidate_index: 0, safety_result: lRoute('rej-0', 'REJECT').safety_result }],
  primary_rejected: true,
  blocking_hazards: [
    {
      hazard_id: 'nbi-nj-0206179-under',
      type: 'LOW_CLEARANCE',
      description: 'NJ 4 over GRAND AVE. (NJ 93 CR501): clearance under the structure',
      reason: 'Clearance 13′10″ (4.22 m) is too low for your 13′5″ (4.11 m) truck (needs 13′11″ (4.26 m) with margin)',
      location: { lng: -73.981089, lat: 40.8789 },
      source_name: 'FHWA National Bridge Inventory (NJDOT submission)',
      source_date: '2024-06-01',
      candidate_indexes: [0],
    },
  ],
  message: 'No verified safe route found for your 13′5″ (4.11 m) truck. All 1 route the router proposed crosses a restriction listed below. DrayVision will not show a route it could not verify.',
  avoided_traffic: [],
});

/** Latitude offset for N metres north (≈ 111.2 km per degree). */
export const north = (m: number): number => m / 111_195;

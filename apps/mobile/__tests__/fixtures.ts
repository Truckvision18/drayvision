import {
  COVERAGE_NOTICE,
  CameraStillSchema,
  EmbedCameraSchema,
  LinkOnlyCameraSchema,
  RouteSchema,
  TruckProfileSchema,
  type CameraOnRoute,
  type CameraStill,
  type EmbedCamera,
  type LinkOnlyCamera,
  type Route,
  type RouteResponse,
  type SafetyStatus,
  type TruckProfile, type DestinationPreview, type Facility, type StreetImage, navigationTarget,
  type PortMovePreview, type PortSharingTerms, type TerminalDetail, type TerminalMove, type TerminalSummary, type WaitEstimate } from '@drayvision/shared';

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
    // Phase 14: the server cleared this route for turn-by-turn (see planningOnly() for one it didn't).
    guidance: { mode: 'TURN_BY_TURN' },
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

// ---- Phase 8 cameras: as the server returns them, validated against the shared schemas ------

const fixtureSource = { id: 'fixture-dot', name: 'Fixture DOT cameras', operator: 'Fixture DOT', attribution: 'Image: Fixture DOT' };

/** An AUTHORIZED_EMBED camera: its image comes from our API's still endpoint. */
export function embedCamera(id: string, over: Partial<EmbedCamera> = {}): EmbedCamera {
  return EmbedCameraSchema.parse({
    id,
    name: `Camera ${id}`,
    kind: 'BRIDGE',
    category: 'HIGHWAY_BRIDGE_TUNNEL',
    location: { lng: 0, lat: 0.004 },
    roadway: 'I-95',
    direction: 'Northbound',
    heading_deg: null,
    source: fixtureSource,
    condition: null,
    display: 'EMBED',
    still_url: `http://api.test/cameras/${encodeURIComponent(id)}/still`,
    refresh_interval_s: 30,
    official_page_url: null,
    ...over,
  });
}

/** A LINK_ONLY camera: name, location, conditions and the official page. Never an image. */
export function linkCamera(id: string, over: Partial<LinkOnlyCamera> = {}): LinkOnlyCamera {
  return LinkOnlyCameraSchema.parse({
    id,
    name: `Camera ${id}`,
    kind: 'TUNNEL',
    category: 'HIGHWAY_BRIDGE_TUNNEL',
    location: { lng: 0.002, lat: 0.01 },
    roadway: 'Holland Tunnel',
    direction: null,
    heading_deg: null,
    source: { ...fixtureSource, id: 'fixture-link', attribution: 'Source: Fixture Link DOT' },
    condition: null,
    display: 'LINK_ONLY',
    official_page_url: `https://cams.fixture.test/pages/${encodeURIComponent(id)}`,
    ...over,
  });
}

export const onRoute = (camera: EmbedCamera | LinkOnlyCamera, distance_along_route_m: number, offset_m = 20): CameraOnRoute => ({ camera, distance_along_route_m, offset_m });

/** A 1×1 PNG. */
export const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

/** An OK still: the image AND its timestamp, as GET /cameras/:id/still returns them. */
export function okStill(id: string, over: { timestamp?: string; timestamp_kind?: 'CAPTURED' | 'RETRIEVED'; next_refresh_at?: string; attribution?: string } = {}): CameraStill {
  const now = Date.now();
  return CameraStillSchema.parse({
    status: 'OK',
    camera_id: id,
    image: { content_type: 'image/png', data_base64: TINY_PNG_BASE64 },
    timestamp: over.timestamp ?? new Date(now - 20_000).toISOString(),
    timestamp_kind: over.timestamp_kind ?? 'CAPTURED',
    retrieved_at: new Date(now - 5_000).toISOString(),
    attribution: over.attribution ?? 'Image: Fixture DOT',
    next_refresh_at: over.next_refresh_at ?? new Date(now + 30_000).toISOString(),
  });
}

// ---- Phase 9: destination preview ---------------------------------------------------------------

/** The verified truck entrance of the preview fixture — NOT its street-address point. */
export const ENTRANCE = { lng: -74.15, lat: 40.68 };
export const ADDRESS_POINT = { lng: -74.155, lat: 40.682 };

export function previewFacility(over: Partial<Facility> = {}): Facility {
  return {
    id: 'fac-1',
    name: 'Port Fixture Terminal',
    kind: 'PORT_TERMINAL',
    street_address: '1 Fixture Way, Port Newark, NJ',
    address_location: ADDRESS_POINT,
    truck_entrances: [
      { id: 'g1', coords: ENTRANCE, street: 'Corbin St', is_primary: true, verified_by: 'ops', verified_at: '2026-01-01T00:00:00.000Z', source: 'OFFICIAL', notes: null, last_confirmed_at: null, review: null, contribution_id: null, decayed_at: null },
    ],
    receiving_office: { coords: null, description: 'Gate house, window 3' },
    staging_area: { coords: null, description: 'Lot C along Corbin St' },
    parking: { coords: null, description: 'No overnight parking' },
    docks: [{ id: 'd1', label: 'Dock 4', coords: null, notes: 'reefers' }],
    notes: [{ text: 'Use lane 2 for empties', source: 'DRIVER_VERIFIED', created_at: '2026-10-01T00:00:00.000Z' }],
    verification_state: 'VERIFIED',
    requires_twic: true,
    ...over,
  };
}

export function streetImage(over: Partial<StreetImage> = {}): StreetImage {
  return {
    id: 'mly-1',
    provider: 'mapillary',
    image_path: '/imagery/street/mapillary/mly-1?heading=93',
    location: { lng: ENTRANCE.lng, lat: ENTRANCE.lat + 0.00007 },
    distance_m: 8,
    heading_deg: 92.5,
    captured_at: '2026-05-02T14:30:00.000Z',
    captured_precision: 'DAY',
    age: 'RECENT',
    proximity: 'NEAR',
    attribution: { text: '© Mapillary · photo by portdriver', link_url: 'https://www.mapillary.com', creator: 'portdriver', license: 'CC BY-SA', license_url: 'https://www.mapillary.com/terms' },
    display: 'INLINE',
    ...over,
  };
}

export function destinationPreview(over: Partial<DestinationPreview> = {}): DestinationPreview {
  const facility = over.facility ?? previewFacility();
  return {
    facility,
    target: navigationTarget(facility),
    street_level: { status: 'OK', provider: 'mapillary', fallback_used: false, images: [streetImage()], message: null },
    aerial: { status: 'OK', center: ENTRANCE, zoom: 17, style_url: 'http://api.test/tiles/maptiler/proxy/maps/hybrid-v4/style.json', attribution: '© MapTiler © OpenStreetMap contributors', message: null },
    entrance_disputes: [],
    driver_photos: { status: 'NONE_YET', photos: [], message: 'No verified driver photos yet.' },
    conditions: {
      status: 'OK',
      reports: [{ id: 'w1', kind: 'WAIT', summary: 'About 35 min wait', reported_at: '2026-11-06T12:40:00.000Z', age_s: 1_200, validation: 'UNVALIDATED', source: 'Driver report', expires_at: null }],
      max_age_s: 21_600,
      message: null,
    },
    wait: null,
    port: null,
    generated_at: '2026-11-06T13:00:00.000Z',
    ...over,
  };
}

// ---- Phase 11: NY/NJ port terminals --------------------------------------------------------

export const TERMINAL_MOVES: TerminalMove[] = [
  {
    id: 'import-pickup',
    direction: 'PICKUP',
    load: 'LOADED',
    label: 'Import pickup (loaded)',
    entrance_id: null,
    process: 'Appointment required. Have the container number and pickup number ready at the gate.',
    appointment_required: true,
  },
  { id: 'empty-return', direction: 'DROPOFF', load: 'EMPTY', label: 'Empty return', entrance_id: null, process: null, appointment_required: false },
];

/** A wait estimate as the server builds it: never a number without its confidence and basis. */
export function waitEstimate(confidence: 'HIGH' | 'MEDIUM' | 'LOW' = 'LOW', over: Partial<Extract<WaitEstimate, { status: 'ESTIMATE' }>> = {}): WaitEstimate {
  const base: Extract<WaitEstimate, { status: 'ESTIMATE' }> = {
    status: 'ESTIMATE',
    facility_id: 'fac-1',
    minutes: confidence === 'HIGH' ? { typical: 35, low: 30, high: 45 } : { typical: 30, low: 30, high: 50 },
    confidence,
    basis: {
      gps_trips: confidence === 'HIGH' ? 12 : 0,
      driver_gate_times: 0,
      driver_reports: confidence === 'HIGH' ? 0 : 2,
      terminal_status: false,
      corrections: { moving_fast: 0, stopped: 0 },
      newest_at: '2026-11-06T11:15:00.000Z',
      oldest_at: '2026-11-06T10:40:00.000Z',
      window_minutes: 120,
      stale: false,
    },
    basis_text:
      confidence === 'HIGH'
        ? 'From 12 DrayVision trips in the last 2 h, newest 5 min ago.'
        : 'Only 2 driver reports in the last 2 h, newest 45 min ago — too few for a confident estimate, low confidence.',
    corrections_text: null,
    terminal_status: null,
    as_of: '2026-11-06T12:00:00.000Z',
  };
  return { ...base, ...over };
}

export const noWaitData: WaitEstimate = { status: 'NO_DATA', facility_id: 'fac-1', message: 'No data — we won’t guess.', corrections_text: null, terminal_status: null, as_of: '2026-11-06T12:00:00.000Z' };

export function terminalSummary(over: Partial<TerminalSummary> = {}): TerminalSummary {
  const f = previewFacility();
  return {
    facility_id: f.id,
    name: f.name,
    port_area: 'PORT_NEWARK',
    operator: 'Fixture Terminal Operator',
    street_address: f.street_address,
    target: navigationTarget(f),
    moves: TERMINAL_MOVES,
    freshness: {
      state: 'CURRENT',
      last_verified_at: '2026-11-01T00:00:00.000Z',
      source: 'Fixture terminal’s published gate page',
      source_url: 'https://status.fixture.test/fac-1/gates',
      message: 'Terminal info verified 2026-11-01 from Fixture terminal’s published gate page.',
    },
    wait: waitEstimate('LOW'),
    ...over,
  };
}

export const SHARING: PortSharingTerms = { enabled: true, zone_radius_m: 2000, max_session_hours: 8, raw_retention_days: 30, message: null };

export function terminalDetail(over: Partial<TerminalDetail> = {}): TerminalDetail {
  const s = terminalSummary();
  return {
    ...s,
    gate_hours: [
      { days: ['MON', 'TUE', 'WED', 'THU', 'FRI'], open: '06:00', close: '18:00', note: null },
      { days: ['SAT'], open: '07:00', close: '12:00', note: 'Empty returns only' },
    ],
    gate_info: 'TWIC card required at the in-gate.',
    status_link: { url: 'https://status.fixture.test/fac-1', label: 'Fixture terminal gate status' },
    cameras: [],
    move_targets: TERMINAL_MOVES.map((m) => ({ move_id: m.id, target: s.target, note: null })),
    sharing: SHARING,
    ...over,
  };
}

/** The port block of a Know Before You Go preview for a terminal + move (as the server builds it from the terminal's detail). */
export function portMovePreview(moveId: string | null, over: Partial<PortMovePreview> = {}, detail: TerminalDetail = terminalDetail()): PortMovePreview {
  const { cameras: _c, move_targets: _m, wait: _w, target: _t, sharing, ...terminal } = detail;
  return { terminal, sharing, move: detail.moves.find((m) => m.id === moveId) ?? null, target_note: null, ...over };
}

/** A warehouse whose only entrance is UNVERIFIED: navigation goes to its address point, said plainly. */
export const unverifiedFacility = previewFacility({
  id: 'fac-3',
  name: 'Harbor Logistics Warehouse',
  kind: 'WAREHOUSE',
  street_address: '200 Port St, Newark, NJ',
  address_location: { lng: -74.16, lat: 40.69 },
  truck_entrances: [{ id: 'u1', coords: { lng: -74.161, lat: 40.6905 }, street: 'Dock Rd', is_primary: true, verified_by: null, verified_at: null, source: 'UNVERIFIED', notes: null, last_confirmed_at: null, review: null, contribution_id: null, decayed_at: null }],
  receiving_office: null,
  staging_area: null,
  parking: null,
  docks: [],
  notes: [],
  verification_state: 'UNVERIFIED',
  requires_twic: false,
});

/** Phase 14: the same route as the server sends it outside verified coverage (closed beta). */
export const planningOnly = (r: Route, reason: 'OUTSIDE_COVERAGE' | 'SAFETY_PULLBACK' = 'OUTSIDE_COVERAGE'): Route => ({
  ...r,
  guidance: {
    mode: 'PLANNING_ONLY',
    reason,
    message:
      reason === 'OUTSIDE_COVERAGE'
        ? 'Turn-by-turn isn’t available on this route during the closed beta: it leaves the corridors we’ve verified. Use it to plan and preview, and follow the road signs.'
        : 'Turn-by-turn is paused on part of this route while a safety report is checked. Use it to plan and preview, and follow the road signs.',
    ref: reason === 'SAFETY_PULLBACK' ? 'pb-1' : null,
  },
});

import type { CompleteTruckProfile, Maneuver, ManeuverType } from '@drayvision/shared';
import type { AppConfig } from '../../config/index.js';
import { decodePolyline } from './polyline.js';
import { HttpError } from '../errors.js';
import { UpstreamError, type EngineRoute, type EngineRouteRequest, type RoutingProvider } from './types.js';

interface ValhallaManeuver {
  type: number;
  instruction: string;
  verbal_pre_transition_instruction?: string;
  length: number; // km (we always request units=kilometers)
  time: number; // s
  begin_shape_index: number;
  end_shape_index: number;
  street_names?: string[];
  /** Present (true) when the maneuver's segment uses a toll road / boards a ferry. */
  toll?: boolean;
  ferry?: boolean;
}
interface ValhallaLeg {
  shape: string;
  summary: { length: number; time: number };
  maneuvers: ValhallaManeuver[];
}
interface ValhallaTrip {
  legs: ValhallaLeg[];
  summary: { length: number; time: number; has_toll?: boolean; has_ferry?: boolean };
}
interface ValhallaError {
  error_code?: number;
  error?: string;
  status_code?: number;
}

/** Valhalla error codes that mean "no truck-legal route", not "the router is broken". */
const NO_ROUTE_CODES = new Set([
  154, // path distance exceeds the service limit
  170, // locations are in unconnected regions
  171, // no suitable edges near location
  442, // no path could be found for input
  443, // exact route match algorithm failed
]);

/** The request was valid but no truck-legal route exists (or a point is off the network). */
export class NoRouteError extends HttpError {
  constructor(
    readonly valhallaCode: number | undefined,
    detail: string,
  ) {
    super(422, 'NO_ROUTE', `No truck-legal route found: ${detail}`);
  }
}

// https://valhalla.github.io/valhalla/api/turn-by-turn/api-reference/#maneuver-types
const TYPE_MAP: Record<number, ManeuverType> = {
  1: 'depart',
  2: 'depart',
  3: 'depart',
  4: 'arrive',
  5: 'arrive',
  6: 'arrive',
  7: 'continue',
  8: 'continue',
  9: 'slight-right',
  10: 'right',
  11: 'sharp-right',
  12: 'uturn',
  13: 'uturn',
  14: 'sharp-left',
  15: 'left',
  16: 'slight-left',
  17: 'ramp',
  18: 'ramp',
  19: 'ramp',
  20: 'exit-right',
  21: 'exit-left',
  22: 'keep-straight',
  23: 'keep-right',
  24: 'keep-left',
  25: 'merge',
  26: 'roundabout-enter',
  27: 'roundabout-exit',
  28: 'ferry',
  29: 'ferry',
  37: 'merge',
  38: 'merge',
};

export const mapManeuverType = (code: number): ManeuverType => TYPE_MAP[code] ?? 'other';

export interface ValhallaOptions {
  baseUrl: string;
  timeoutMs: number;
  /** Deployment cap: service_limits.max_alternates in the served valhalla.json. */
  maxAlternates: number;
  truckCosting: AppConfig['routing']['truckCosting'];
  /** OSM extract date from build-tiles.sh (data-version.json); "not-built" if absent. */
  graphVersion: string;
  /** Valhalla version the tiles were built with (data-version.json), if known. */
  engineVersion?: string | null;
  fetchImpl?: typeof fetch;
}

/** Self-hosted Valhalla (Phase 4). No key and not metered, so it skips meteredCall. */
export class ValhallaRouting implements RoutingProvider {
  readonly name = 'valhalla' as const;
  readonly engine: string;
  readonly capabilities: RoutingProvider['capabilities'];
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: ValhallaOptions) {
    this.engine = `valhalla ${opts.engineVersion ?? 'unknown'}`;
    // Every TruckProfile dimension is passed to Valhalla truck costing (see costingOptions).
    this.capabilities = { maxAlternates: opts.maxAlternates, profileFields: ['height_m', 'weight_kg', 'length_m', 'width_m', 'axle_count', 'hazmat'] };
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  /** Map our TruckProfile + configured preferences onto Valhalla truck costing (metres / tonnes). */
  static costingOptions(p: CompleteTruckProfile, prefs: AppConfig['routing']['truckCosting']): Record<string, unknown> {
    return {
      truck: {
        height: p.height_m,
        width: p.width_m,
        length: p.length_m,
        weight: p.weight_kg / 1000,
        axle_count: p.axle_count,
        hazmat: p.hazmat.carrying,
        use_highways: prefs.useHighways,
        use_tolls: prefs.useTolls,
        use_living_streets: prefs.useLivingStreets,
        use_tracks: prefs.useTracks,
        ...(prefs.topSpeedKph !== null ? { top_speed: prefs.topSpeedKph } : {}),
      },
    };
  }

  async route(req: EngineRouteRequest): Promise<EngineRoute[]> {
    const body = {
      locations: [
        { lat: req.origin.lat, lon: req.origin.lng },
        { lat: req.destination.lat, lon: req.destination.lng },
      ],
      costing: 'truck',
      costing_options: ValhallaRouting.costingOptions(req.profile, this.opts.truckCosting),
      units: 'kilometers',
      language: 'en-US',
      ...(Math.min(req.alternates, this.opts.maxAlternates) > 0 ? { alternates: Math.min(req.alternates, this.opts.maxAlternates) } : {}),
      // Valhalla `exclude_locations`: edges at these points are avoided (verified on 3.9.1 by the routing-it suite).
      ...(req.exclude && req.exclude.length > 0 ? { exclude_locations: req.exclude.map((p) => ({ lat: p.lat, lon: p.lng })) } : {}),
    };

    let res: Response;
    try {
      res = await this.fetchImpl(`${this.opts.baseUrl}/route`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.opts.timeoutMs),
      });
    } catch (err) {
      throw new UpstreamError('routing engine', 502, err instanceof Error ? err.message : String(err));
    }

    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as ValhallaError;
      if (res.status === 400 && err.error_code !== undefined && NO_ROUTE_CODES.has(err.error_code)) {
        throw new NoRouteError(err.error_code, err.error ?? 'unknown');
      }
      throw new UpstreamError('routing engine', 502, `HTTP ${res.status} ${err.error ?? ''}`.trim());
    }

    const json = (await res.json()) as { trip: ValhallaTrip; alternates?: Array<{ trip: ValhallaTrip }> };
    const trips = [json.trip, ...(json.alternates ?? []).map((a) => a.trip)];
    return trips.map((trip) => this.toRoute(trip, req));
  }

  private toRoute(trip: ValhallaTrip, req: EngineRouteRequest): EngineRoute {
    const geometry: Array<[number, number]> = [];
    const maneuvers: Maneuver[] = [];
    for (const leg of trip.legs) {
      const shape = decodePolyline(leg.shape, 6);
      // Shape indices are per leg; offset them into the concatenated route geometry.
      const offset = geometry.length;
      geometry.push(...shape);
      for (const m of leg.maneuvers) {
        const pt = shape[m.begin_shape_index] ?? shape[0] ?? [req.origin.lng, req.origin.lat];
        maneuvers.push({
          instruction: m.instruction,
          verbal_instruction: m.verbal_pre_transition_instruction ?? null,
          type: mapManeuverType(m.type),
          distance_m: m.length * 1000,
          duration_s: m.time,
          location: { lng: pt[0], lat: pt[1] },
          street_names: m.street_names ?? [],
          toll: m.toll === true,
          ferry: m.ferry === true,
          begin_shape_index: offset + m.begin_shape_index,
          end_shape_index: offset + m.end_shape_index,
        });
      }
    }
    return {
      geometry,
      maneuvers,
      distance_m: trip.summary.length * 1000,
      duration_s: trip.summary.time,
      has_toll: trip.summary.has_toll === true || maneuvers.some((m) => m.toll),
      has_ferry: trip.summary.has_ferry === true || maneuvers.some((m) => m.ferry),
      graph_version: this.opts.graphVersion,
    };
  }

  /**
   * GET /status. Valhalla's docs (docs/docs/api/status.md, read 2026-12-07): by default it answers
   * HTTP 200 with `version` and `tileset_last_modified` ("the time the tile_extract or tile_dir were
   * last modified as UNIX timestamp"), and can be used as a health endpoint.
   */
  async status(): Promise<{ up: boolean; graphVersion: string | null; engineVersion: string | null; tilesetLastModified: number | null }> {
    try {
      const res = await this.fetchImpl(`${this.opts.baseUrl}/status`, { signal: AbortSignal.timeout(this.opts.timeoutMs) });
      if (!res.ok) return { up: false, graphVersion: null, engineVersion: null, tilesetLastModified: null };
      const json = (await res.json()) as { version?: unknown; tileset_last_modified?: unknown };
      const engineVersion = typeof json.version === 'string' ? json.version : null;
      const tilesetLastModified = typeof json.tileset_last_modified === 'number' ? json.tileset_last_modified : null;
      // Prefer the dated extract recorded by build-tiles.sh; fall back to the tileset mtime.
      if (this.opts.graphVersion !== 'not-built') return { up: true, graphVersion: this.opts.graphVersion, engineVersion, tilesetLastModified };
      const gv = tilesetLastModified ? new Date(tilesetLastModified * 1000).toISOString() : null;
      return { up: true, graphVersion: gv, engineVersion, tilesetLastModified };
    } catch {
      return { up: false, graphVersion: null, engineVersion: null, tilesetLastModified: null };
    }
  }
}

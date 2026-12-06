import { randomUUID } from 'node:crypto';
import {
  cameraCategory,
  cumulativeDistances,
  haversineM,
  projectOntoLine,
  type Camera,
  type CameraCondition,
  type CameraOnRoute,
  type CameraStill,
  type LineCoordinates,
  type LngLat,
  type TrafficItem,
} from '@drayvision/shared';
import type { AppConfig } from '../../../config/index.js';
import type { Cache } from '../../cache/cache.js';
import type { Meter } from '../../cache/meter.js';
import { HttpError } from '../../errors.js';
import {
  decideCamera,
  servableCameras,
  type AuthorizedEmbedCamera,
  type CameraDecision,
  type CameraRegistry,
  type CameraRegistryEntry,
  type CameraSourceEntry,
} from '../../rights/cameras.js';
import type { TrafficService } from '../traffic/service.js';
import { cameraImageAdapters } from './registry.js';
import type { CameraImageAdapter, CameraImageType, ImageFetcher } from './types.js';

export type BBox = readonly [number, number, number, number];

/** What the cache holds for one still (shared by every API instance). */
interface StoredStill {
  content_type: CameraImageType;
  data_base64: string;
  /** The source's time for the image (Last-Modified), when it gave one. */
  captured_at: string | null;
  /** When our server fetched it. */
  retrieved_at: string;
}

export class CameraNotRegisteredError extends HttpError {
  constructor(reason: string) {
    super(404, 'CAMERA_NOT_REGISTERED', reason);
  }
}

export class CameraLinkOnlyError extends HttpError {
  constructor(cameraId: string) {
    super(451, 'CAMERA_LINK_ONLY', `Camera "${cameraId}" may be linked to, not embedded: open its official camera page.`);
  }
}

export class CameraRightsDeniedError extends HttpError {
  constructor(reason: string) {
    super(451, 'RIGHTS_DENIED', reason);
  }
}

const SEVERITY_RANK = { UNKNOWN: -1, MINOR: 0, MODERATE: 1, MAJOR: 2 } as const;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const inBox = (b: BBox, p: { lng: number; lat: number }) => p.lng >= b[0] && p.lng <= b[2] && p.lat >= b[1] && p.lat <= b[3];

export interface CameraServiceDeps {
  config: AppConfig;
  registry: CameraRegistry;
  cache: Cache;
  meter: Meter;
  /** Last-known conditions come from the traffic worker's (rights-cleared, fresh) snapshots. */
  traffic: Pick<TrafficService, 'current'>;
  fetchImage: ImageFetcher;
  now: () => Date;
  adapters?: ReadonlyMap<string, CameraImageAdapter>;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

/**
 * Traffic cameras (Phase 8). Everything comes from the camera rights registry through
 * `decideCamera` — a camera it doesn't know is never listed and its image never fetched.
 *
 * Stills are proxied and cached server-side, per camera, for the camera's registered refresh
 * interval. However many devices ask, a source sees at most ONE fetch per camera per interval:
 *  - in-process single-flight (concurrent requests share one fetch);
 *  - across API instances, a per-camera lease in the shared cache held for the refresh interval
 *    (whoever holds it fetches; the others wait for its image, or serve the last good one);
 *  - a source's published request limit (registry `rate_limit`), as N leases of W seconds;
 *  - every upstream fetch is metered (`cameras`) and logged (`fetchLog`).
 * Devices never see an upstream URL: they get our JSON still (image + its timestamp).
 */
export class CameraService {
  private readonly owner = randomUUID();
  private readonly inflight = new Map<string, Promise<StoredStill | null>>();
  private readonly adapters: ReadonlyMap<string, CameraImageAdapter>;
  /** Every upstream image fetch this instance made (camera id, epoch ms) — tests / ops. */
  readonly fetchLog: Array<{ camera: string; at: number }> = [];

  constructor(private readonly deps: CameraServiceDeps) {
    this.adapters = deps.adapters ?? cameraImageAdapters();
    for (const c of deps.registry.entries) {
      if (c.rights_status === 'AUTHORIZED_EMBED' && c.image && !this.adapters.has(c.image.adapter)) {
        throw new Error(`camera "${c.camera_id}": unknown image adapter "${c.image.adapter}"`);
      }
    }
  }

  private get cfg() {
    return this.deps.config.cameras;
  }

  private get policy() {
    return { disabledSources: this.cfg.disabledSources };
  }

  get registryVersion(): string {
    return this.deps.registry.version;
  }

  /** Ops view of the registry (evidence included). */
  entries(): readonly CameraRegistryEntry[] {
    return this.deps.registry.entries;
  }

  sources(): CameraSourceEntry[] {
    return [...this.deps.registry.sources.values()];
  }

  /** The decision for one camera — the same gate every endpoint uses. */
  decide(cameraId: string): CameraDecision {
    return decideCamera(this.deps.registry, cameraId, this.policy);
  }

  // ---- listing ----------------------------------------------------------------------------

  async list(bbox: BBox, baseUrl: string): Promise<Camera[]> {
    const items = await this.trafficItems();
    return servableCameras(this.deps.registry, this.policy)
      .filter((d) => inBox(bbox, d.entry.location))
      .map((d) => this.toView(d, baseUrl, items))
      .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  }

  /** Cameras within `corridorBufferM` of the route, ahead of `fromAlongM`, nearest-first. */
  async corridor(geometry: LineCoordinates, fromAlongM: number, baseUrl: string): Promise<CameraOnRoute[]> {
    const buffer = this.cfg.corridorBufferM;
    // Cheap prefilter: the route's bounding box grown by the buffer (~1° lat ≈ 111 km).
    const lats = geometry.map((p) => p[1]);
    const lngs = geometry.map((p) => p[0]);
    const padLat = buffer / 111_000;
    const padLng = buffer / (111_000 * Math.max(0.2, Math.cos((((Math.min(...lats) + Math.max(...lats)) / 2) * Math.PI) / 180)));
    const box: BBox = [Math.min(...lngs) - padLng, Math.min(...lats) - padLat, Math.max(...lngs) + padLng, Math.max(...lats) + padLat];
    const cum = cumulativeDistances(geometry);
    const hits: Array<{ d: Extract<CameraDecision, { kind: 'LINK_ONLY' | 'EMBED' }>; along: number; offset: number }> = [];
    for (const d of servableCameras(this.deps.registry, this.policy)) {
      if (!inBox(box, d.entry.location)) continue;
      const p = projectOntoLine(d.entry.location, geometry, { cumulative: cum });
      if (p.distanceM > buffer || p.alongM < fromAlongM) continue;
      hits.push({ d, along: p.alongM, offset: p.distanceM });
    }
    hits.sort((a, b) => a.along - b.along || a.offset - b.offset);
    const items = hits.length > 0 ? await this.trafficItems() : [];
    return hits.slice(0, this.cfg.maxCorridorResults).map((h) => ({
      camera: this.toView(h.d, baseUrl, items),
      distance_along_route_m: Math.round(h.along),
      offset_m: Math.round(h.offset),
    }));
  }

  /** Cameras within `radiusM` of a point (Phase 11: a terminal's gate / port approach), nearest first. */
  async near(point: LngLat, radiusM: number, baseUrl: string): Promise<Array<{ camera: Camera; distance_m: number }>> {
    const hits = servableCameras(this.deps.registry, this.policy)
      .map((d) => ({ d, dist: haversineM(point, d.entry.location) }))
      .filter((h) => h.dist <= radiusM)
      .sort((a, b) => a.dist - b.dist || a.d.entry.camera_id.localeCompare(b.d.entry.camera_id));
    if (hits.length === 0) return [];
    const items = await this.trafficItems();
    return hits.slice(0, this.cfg.maxCorridorResults).map((h) => ({ camera: this.toView(h.d, baseUrl, items), distance_m: Math.round(h.dist) }));
  }

  private async trafficItems(): Promise<TrafficItem[]> {
    try {
      return (await this.deps.traffic.current()).items;
    } catch {
      return []; // conditions are a nicety; never fail a camera list over them
    }
  }

  private toView(d: Extract<CameraDecision, { kind: 'LINK_ONLY' | 'EMBED' }>, baseUrl: string, items: TrafficItem[]): Camera {
    const c = d.entry;
    const base = {
      id: c.camera_id,
      name: c.name,
      kind: c.kind,
      category: cameraCategory(c.kind),
      location: c.location,
      roadway: c.roadway,
      direction: c.direction,
      heading_deg: c.heading_deg,
      source: { id: d.source.id, name: d.source.name, operator: c.operator ?? d.source.operator, attribution: c.attribution ?? d.source.attribution },
      condition: this.conditionAt(c, items),
    };
    if (d.kind === 'LINK_ONLY') return { ...base, display: 'LINK_ONLY', official_page_url: c.official_page_url! };
    return {
      ...base,
      display: 'EMBED',
      still_url: `${baseUrl}/cameras/${encodeURIComponent(c.camera_id)}/still`,
      refresh_interval_s: c.refresh_interval_s,
      official_page_url: c.official_page_url,
    };
  }

  /** The most significant report near the camera, in the source's own words, with its time. */
  private conditionAt(c: CameraRegistryEntry, items: TrafficItem[]): CameraCondition | null {
    const near = items
      .filter((i) => haversineM(i.location, c.location) <= this.cfg.conditionRadiusM)
      .sort(
        (a, b) =>
          Number(b.blocking) - Number(a.blocking) ||
          SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] ||
          Date.parse(b.published_at) - Date.parse(a.published_at),
      );
    const top = near[0];
    if (!top) return null;
    return { summary: top.description, as_of: top.published_at, attribution: top.source.attribution, more: near.length - 1 };
  }

  // ---- stills -----------------------------------------------------------------------------

  /**
   * The current still of an AUTHORIZED_EMBED camera, with its timestamp.
   * Unregistered → 404 CAMERA_NOT_REGISTERED · DO_NOT_USE → 451 RIGHTS_DENIED · LINK_ONLY → 451 CAMERA_LINK_ONLY.
   */
  async still(cameraId: string): Promise<CameraStill> {
    const d = this.decide(cameraId);
    if (d.kind === 'NOT_REGISTERED') throw new CameraNotRegisteredError(d.reason);
    if (d.kind === 'DO_NOT_USE') throw new CameraRightsDeniedError(d.reason);
    if (d.kind === 'LINK_ONLY') throw new CameraLinkOnlyError(cameraId);
    const cam = d.entry;
    const hit = await this.deps.cache.get(stillKey(cam.camera_id)).catch(() => null);
    if (hit !== null) {
      this.deps.meter.recordCacheHit('cameras');
      return this.present(cam, d.source, JSON.parse(hit) as StoredStill);
    }
    let pending = this.inflight.get(cam.camera_id);
    if (!pending) {
      pending = this.refresh(cam, d.source).finally(() => this.inflight.delete(cam.camera_id));
      this.inflight.set(cam.camera_id, pending);
    }
    const rec = await pending;
    if (!rec) {
      return { status: 'UNAVAILABLE', camera_id: cam.camera_id, message: 'No current image from this camera right now.', retry_after_s: Math.min(cam.refresh_interval_s, 60) };
    }
    return this.present(cam, d.source, rec);
  }

  /** Fetch a new still, if this instance may (the camera's lease, the source's limit, the budget). */
  private async refresh(cam: AuthorizedEmbedCamera, source: CameraSourceEntry): Promise<StoredStill | null> {
    const { cache, meter, now } = this.deps;
    const won = await cache.setIfAbsent(leaseKey(cam.camera_id), this.owner, cam.refresh_interval_s).catch(() => false);
    if (!won) return this.awaitPeer(cam);
    if (!(await this.claimSourceSlot(source))) return this.lastGood(cam);
    if (meter.budgetState('cameras') === 'hard-stop') return this.lastGood(cam);

    const adapter = this.adapters.get(cam.image.adapter)!;
    const at = now();
    this.fetchLog.push({ camera: cam.camera_id, at: at.getTime() });
    meter.recordCall('cameras');
    try {
      const img = await adapter.fetchStill(cam, { fetch: this.deps.fetchImage, now, timeoutMs: this.cfg.fetchTimeoutMs, maxBytes: this.cfg.maxImageBytes });
      if (img.body.length === 0 || img.body.length > this.cfg.maxImageBytes) throw new Error(`image of ${img.body.length} bytes refused`);
      const rec: StoredStill = {
        content_type: img.contentType,
        data_base64: img.body.toString('base64'),
        captured_at: img.capturedAt ? img.capturedAt.toISOString() : null,
        retrieved_at: at.toISOString(),
      };
      const json = JSON.stringify(rec);
      await cache.set(stillKey(cam.camera_id), json, cam.refresh_interval_s).catch(() => undefined);
      await cache.set(lastKey(cam.camera_id), json, this.cfg.maxImageAgeSeconds + cam.refresh_interval_s).catch(() => undefined);
      return rec;
    } catch (e) {
      this.deps.log?.('camera still fetch failed', { camera: cam.camera_id, error: e instanceof Error ? e.message : String(e) });
      return this.lastGood(cam);
    }
  }

  /** Another instance is fetching this camera (or did, this interval): use its image. */
  private async awaitPeer(cam: AuthorizedEmbedCamera): Promise<StoredStill | null> {
    const deadline = Date.now() + this.cfg.peerWaitMs;
    while (Date.now() < deadline) {
      await sleep(this.cfg.peerPollMs);
      const hit = await this.deps.cache.get(stillKey(cam.camera_id)).catch(() => null);
      if (hit !== null) return JSON.parse(hit) as StoredStill;
    }
    return this.lastGood(cam);
  }

  private async lastGood(cam: AuthorizedEmbedCamera): Promise<StoredStill | null> {
    const last = await this.deps.cache.get(lastKey(cam.camera_id)).catch(() => null);
    return last === null ? null : (JSON.parse(last) as StoredStill);
  }

  /** A source's published limit as N leases of W seconds: at most N fetches in any W-second window. */
  private async claimSourceSlot(source: CameraSourceEntry): Promise<boolean> {
    const rl = source.rate_limit;
    if (!rl) return true;
    for (let k = 0; k < rl.calls; k++) {
      if (await this.deps.cache.setIfAbsent(`camera:slot:${source.id}:${k}`, this.owner, rl.per_seconds).catch(() => false)) return true;
    }
    this.deps.log?.('camera source at its published request limit', { source: source.id });
    return false;
  }

  /** Image + its timestamp, or STALE (an old image is not shipped at all). */
  private present(cam: AuthorizedEmbedCamera, source: CameraSourceEntry, rec: StoredStill): CameraStill {
    const nowMs = this.deps.now().getTime();
    const retrieved = Date.parse(rec.retrieved_at);
    let captured = rec.captured_at ? Date.parse(rec.captured_at) : null;
    // A source clock ahead of ours can't be trusted as the image time.
    if (captured !== null && (!Number.isFinite(captured) || captured > retrieved + 60_000)) captured = null;
    const ts = captured ?? retrieved;
    if (nowMs - ts > this.cfg.maxImageAgeSeconds * 1000) {
      return {
        status: 'STALE',
        camera_id: cam.camera_id,
        last_timestamp: new Date(ts).toISOString(),
        message: 'The newest image from this camera is out of date, so it is not shown.',
      };
    }
    let next = retrieved + cam.refresh_interval_s * 1000;
    if (next < nowMs + 5_000) next = nowMs + Math.min(cam.refresh_interval_s, 30) * 1000;
    return {
      status: 'OK',
      camera_id: cam.camera_id,
      image: { content_type: rec.content_type, data_base64: rec.data_base64 },
      timestamp: new Date(ts).toISOString(),
      timestamp_kind: captured !== null ? 'CAPTURED' : 'RETRIEVED',
      retrieved_at: rec.retrieved_at,
      attribution: cam.attribution ?? source.attribution,
      next_refresh_at: new Date(next).toISOString(),
    };
  }
}

const stillKey = (id: string) => `camera:still:${id}`;
const lastKey = (id: string) => `camera:last:${id}`;
const leaseKey = (id: string) => `camera:lease:${id}`;


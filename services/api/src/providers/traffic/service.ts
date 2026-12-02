import {
  cumulativeDistances,
  projectOntoLine,
  TRAFFIC_DISCLAIMER,
  type FeedStatus,
  type LineCoordinates,
  type SpeedSegment,
  type TrafficItem,
  type TrafficOnRoute,
} from '@drayvision/shared';
import type { AppConfig } from '../../../config/index.js';
import type { Cache } from '../../cache/cache.js';
import { FeedStore } from './store.js';
import type { BBox, TrafficProvider } from './types.js';

const RANK = { UNKNOWN: -1, MINOR: 0, MODERATE: 1, MAJOR: 2 } as const;
const inBox = (b: BBox, p: { lng: number; lat: number }) => p.lng >= b[0] && p.lng <= b[2] && p.lat >= b[1] && p.lat <= b[3];

/**
 * Reads the traffic worker's snapshots (it never calls a source). Only FRESH feeds count:
 * a feed with no successful poll within `traffic.feedStaleSeconds` is STALE and all of its
 * items are withheld; an item past its planned end is dropped. So nothing old is ever
 * presented as current — and every item carries its source timestamp.
 */
export class TrafficService implements TrafficProvider {
  private readonly store: FeedStore;

  constructor(
    cache: Cache,
    private readonly config: AppConfig,
    private readonly now: () => Date,
  ) {
    this.store = new FeedStore(cache);
  }

  readonly disclaimer = TRAFFIC_DISCLAIMER;

  async feeds(): Promise<FeedStatus[]> {
    const now = this.now().getTime();
    const out: FeedStatus[] = [];
    for (const f of this.config.traffic.feeds) {
      const h = await this.store.getHealth(f.id);
      const base = {
        feed_id: f.id,
        name: f.name,
        last_success_at: h?.last_success_at ?? null,
        last_attempt_at: h?.last_attempt_at ?? null,
        last_error: h?.disabled_reason ?? h?.last_error ?? null,
        item_count: h?.item_count ?? 0,
        provides: h?.provides ?? [],
      };
      const status: FeedStatus['status'] =
        !f.enabled || h?.disabled_reason
          ? 'DISABLED'
          : !h?.last_success_at
            ? 'NEVER'
            : now - Date.parse(h.last_success_at) > this.config.traffic.feedStaleSeconds * 1000
              ? 'STALE'
              : 'OK';
      out.push({ ...base, status });
    }
    return out;
  }

  /** Items from fresh feeds that haven't passed their planned end. */
  async current(): Promise<{ items: TrafficItem[]; speeds: SpeedSegment[]; feeds: FeedStatus[] }> {
    const feeds = await this.feeds();
    const now = this.now().getTime();
    const items: TrafficItem[] = [];
    const speeds: SpeedSegment[] = [];
    for (const f of feeds) {
      if (f.status !== 'OK') continue;
      const snap = await this.store.getSnapshot(f.feed_id);
      if (!snap) continue;
      for (const i of snap.items) if (!i.expires_at || Date.parse(i.expires_at) > now) items.push(i);
      speeds.push(...snap.speeds);
    }
    return { items, speeds, feeds };
  }

  private async ofTypes(area: BBox, types: TrafficItem['type'][]): Promise<TrafficItem[]> {
    return (await this.current()).items.filter((i) => types.includes(i.type) && inBox(area, i.location));
  }

  getIncidents(area: BBox): Promise<TrafficItem[]> {
    return this.ofTypes(area, ['INCIDENT', 'CLOSURE']);
  }

  getRoadwork(area: BBox): Promise<TrafficItem[]> {
    return this.ofTypes(area, ['ROADWORK']);
  }

  getAlerts(area: BBox): Promise<TrafficItem[]> {
    return this.ofTypes(area, ['ALERT']);
  }

  async getSpeeds(corridor: LineCoordinates): Promise<SpeedSegment[]> {
    const { speeds } = await this.current();
    const cum = cumulativeDistances(corridor);
    const buffer = this.config.traffic.corridorBufferM;
    return speeds.filter((s) => s.geometry.some(([lng, lat]) => projectOntoLine({ lng, lat }, corridor, { cumulative: cum }).distanceM <= buffer));
  }

  isSevere(i: TrafficItem): boolean {
    const r = this.config.traffic.reroute;
    return (r.blockingTriggers && i.blocking) || RANK[i.severity] >= RANK[r.minSeverity];
  }

  /** Items within the corridor buffer of a route, ahead of `fromAlongM`, in route order. */
  async corridor(geometry: LineCoordinates, fromAlongM = 0, items?: TrafficItem[]): Promise<TrafficOnRoute[]> {
    const pool = items ?? (await this.current()).items;
    const cum = cumulativeDistances(geometry);
    const buffer = this.config.traffic.corridorBufferM;
    const out: TrafficOnRoute[] = [];
    for (const item of pool) {
      const p = projectOntoLine(item.location, geometry, { cumulative: cum });
      if (p.distanceM > buffer || p.alongM < fromAlongM) continue;
      out.push({ item, distance_along_route_m: p.alongM, severe: this.isSevere(item) });
    }
    return out.sort((a, b) => a.distance_along_route_m - b.distance_along_route_m);
  }

  /** Current (fresh, unexpired) items by id — unknown or withheld ids are simply absent. */
  async byIds(ids: readonly string[]): Promise<TrafficItem[]> {
    if (ids.length === 0) return [];
    const want = new Set(ids);
    return (await this.current()).items.filter((i) => want.has(i.id));
  }
}

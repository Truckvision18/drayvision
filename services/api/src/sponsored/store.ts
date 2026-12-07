import {
  AdvertiserSchema,
  haversineM,
  SponsoredListingRecordSchema,
  type Advertiser,
  type AdvertiserCategory,
  type DriverContext,
  type LngLat,
  type SponsoredEventKind,
  type SponsoredListingRecord,
} from '@drayvision/shared';
import type pg from 'pg';
import { inBBox } from '../db/repo.js';
import type { BBox } from '../providers/types.js';

/**
 * One billable event. There is deliberately no account, device, session or position field: an
 * event says only that a listing was shown / opened / called, in which driver context, in which
 * hour. `at` is rounded down to the hour.
 */
export interface SponsoredEventRow {
  listing_id: string;
  advertiser_id: string;
  kind: SponsoredEventKind;
  context: DriverContext;
  at: string;
  billable: boolean;
}

/** Counts per listing, UTC day, kind and billability. */
export interface EventCountRow {
  listing_id: string;
  advertiser_id: string;
  day: string;
  kind: SponsoredEventKind;
  billable: boolean;
  count: number;
}

export interface EventFilter {
  advertiserId?: string;
  /** Inclusive. */
  from: Date;
  /** Exclusive. */
  to: Date;
}

/** Where to look for listings: a map view (bbox) or a search point and radius. */
export type ListingArea = { bbox: BBox } | { near: LngLat; radiusM: number };

/**
 * Phase 12 storage: advertisers, their listings and the billable events. Driver data never
 * enters it (the dedupe markers that keep a phone from counting twice live only in the cache).
 */
export interface SponsoredStore {
  /** False when the id is taken. */
  createAdvertiser(a: Advertiser): Promise<boolean>;
  advertiser(id: string): Promise<Advertiser | null>;
  advertisers(): Promise<Advertiser[]>;
  setAdvertiserState(id: string, state: Advertiser['state']): Promise<Advertiser | null>;

  /** False when the id is taken. */
  createListing(r: SponsoredListingRecord): Promise<boolean>;
  listing(id: string): Promise<SponsoredListingRecord | null>;
  listings(advertiserId?: string): Promise<SponsoredListingRecord[]>;
  saveListing(r: SponsoredListingRecord): Promise<void>;
  /**
   * Listings that may be served at `at`: the listing ACTIVE and inside its window, its advertiser
   * ACTIVE, its category one of `categories` (the driver context's), inside `area`. Ordered by id.
   */
  servable(at: Date, categories: readonly AdvertiserCategory[], area: ListingArea): Promise<SponsoredListingRecord[]>;

  addEvent(e: SponsoredEventRow): Promise<void>;
  /** Raw rows, oldest first (ops billing audit). There is no driver field to return. */
  events(filter: EventFilter): Promise<SponsoredEventRow[]>;
  eventCounts(filter: EventFilter): Promise<EventCountRow[]>;
}

const inArea = (p: LngLat, area: ListingArea): boolean =>
  'bbox' in area ? inBBox(p.lng, p.lat, area.bbox) : haversineM(p, area.near) <= area.radiusM;

const dayOf = (iso: string): string => iso.slice(0, 10);
const byId = <T extends { id: string }>(a: T, b: T): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export class MemorySponsoredStore implements SponsoredStore {
  private readonly ads = new Map<string, Advertiser>();
  private readonly recs = new Map<string, SponsoredListingRecord>();
  private readonly evts: SponsoredEventRow[] = [];

  async createAdvertiser(a: Advertiser): Promise<boolean> {
    if (this.ads.has(a.id)) return false;
    this.ads.set(a.id, AdvertiserSchema.parse(a));
    return true;
  }
  async advertiser(id: string): Promise<Advertiser | null> {
    return this.ads.get(id) ?? null;
  }
  async advertisers(): Promise<Advertiser[]> {
    return [...this.ads.values()].sort(byId);
  }
  async setAdvertiserState(id: string, state: Advertiser['state']): Promise<Advertiser | null> {
    const cur = this.ads.get(id);
    if (!cur) return null;
    const next = { ...cur, state };
    this.ads.set(id, next);
    return next;
  }

  async createListing(r: SponsoredListingRecord): Promise<boolean> {
    if (this.recs.has(r.id)) return false;
    this.recs.set(r.id, SponsoredListingRecordSchema.parse(r));
    return true;
  }
  async listing(id: string): Promise<SponsoredListingRecord | null> {
    return this.recs.get(id) ?? null;
  }
  async listings(advertiserId?: string): Promise<SponsoredListingRecord[]> {
    return [...this.recs.values()].filter((r) => advertiserId === undefined || r.advertiser_id === advertiserId).sort(byId);
  }
  async saveListing(r: SponsoredListingRecord): Promise<void> {
    this.recs.set(r.id, SponsoredListingRecordSchema.parse(r));
  }
  async servable(at: Date, categories: readonly AdvertiserCategory[], area: ListingArea): Promise<SponsoredListingRecord[]> {
    const t = at.getTime();
    return [...this.recs.values()]
      .filter(
        (r) =>
          r.state === 'ACTIVE' &&
          Date.parse(r.active_from) <= t &&
          Date.parse(r.active_to) > t &&
          this.ads.get(r.advertiser_id)?.state === 'ACTIVE' &&
          categories.includes(r.category) &&
          inArea(r.location, area),
      )
      .sort(byId);
  }

  async addEvent(e: SponsoredEventRow): Promise<void> {
    this.evts.push({ ...e });
  }
  async events(f: EventFilter): Promise<SponsoredEventRow[]> {
    const from = f.from.getTime();
    const to = f.to.getTime();
    return this.evts
      .filter((e) => (f.advertiserId === undefined || e.advertiser_id === f.advertiserId) && Date.parse(e.at) >= from && Date.parse(e.at) < to)
      .map((e) => ({ ...e }));
  }
  async eventCounts(f: EventFilter): Promise<EventCountRow[]> {
    const counts = new Map<string, EventCountRow>();
    for (const e of await this.events(f)) {
      const day = dayOf(e.at);
      const key = [e.listing_id, day, e.kind, e.billable].join('|');
      const cur = counts.get(key);
      if (cur) cur.count++;
      else counts.set(key, { listing_id: e.listing_id, advertiser_id: e.advertiser_id, day, kind: e.kind, billable: e.billable, count: 1 });
    }
    return [...counts.values()];
  }
}

const iso = (d: Date | string | null): string | null => (d === null ? null : new Date(d).toISOString());

const LISTING_COLUMNS = `l.id, l.advertiser_id, l.facility_id, l.business_name, l.category, l.services,
  ST_X(l.geom::geometry) AS lng, ST_Y(l.geom::geometry) AS lat, l.address, l.phone, l.website_url,
  l.description, l.attributes, l.verifications, l.state, l.active_from, l.active_to, l.created_at, l.updated_at`;

/** Postgres + PostGIS store. Rows are validated against the shared schemas on read. */
export class PgSponsoredStore implements SponsoredStore {
  constructor(private readonly pool: pg.Pool) {}

  private advertiserRow(r: Record<string, unknown>): Advertiser {
    return AdvertiserSchema.parse({ id: r.id, name: r.name, state: r.state, created_at: iso(r.created_at as Date) });
  }

  private listingRow(r: Record<string, unknown>): SponsoredListingRecord {
    return SponsoredListingRecordSchema.parse({
      id: r.id,
      advertiser_id: r.advertiser_id,
      facility_id: r.facility_id,
      business_name: r.business_name,
      category: r.category,
      services: r.services,
      location: { lng: r.lng, lat: r.lat },
      address: r.address,
      phone: r.phone,
      website_url: r.website_url,
      description: r.description,
      attributes: r.attributes,
      verifications: r.verifications,
      state: r.state,
      active_from: iso(r.active_from as Date),
      active_to: iso(r.active_to as Date),
      created_at: iso(r.created_at as Date),
      updated_at: iso(r.updated_at as Date),
    });
  }

  async createAdvertiser(a: Advertiser): Promise<boolean> {
    const r = await this.pool.query('INSERT INTO advertisers (id, name, state, created_at) VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO NOTHING', [a.id, a.name, a.state, a.created_at]);
    return r.rowCount === 1;
  }
  async advertiser(id: string): Promise<Advertiser | null> {
    const { rows } = await this.pool.query('SELECT id, name, state, created_at FROM advertisers WHERE id = $1', [id]);
    return rows[0] ? this.advertiserRow(rows[0]) : null;
  }
  async advertisers(): Promise<Advertiser[]> {
    const { rows } = await this.pool.query('SELECT id, name, state, created_at FROM advertisers ORDER BY id');
    return rows.map((r) => this.advertiserRow(r));
  }
  async setAdvertiserState(id: string, state: Advertiser['state']): Promise<Advertiser | null> {
    const { rows } = await this.pool.query('UPDATE advertisers SET state = $2 WHERE id = $1 RETURNING id, name, state, created_at', [id, state]);
    return rows[0] ? this.advertiserRow(rows[0]) : null;
  }

  async createListing(r: SponsoredListingRecord): Promise<boolean> {
    const res = await this.pool.query(
      `INSERT INTO sponsored_listings (id, advertiser_id, facility_id, business_name, category, services, geom, address, phone,
         website_url, description, attributes, verifications, state, active_from, active_to, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, ST_SetSRID(ST_MakePoint($7, $8), 4326)::geography, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)
       ON CONFLICT (id) DO NOTHING`,
      [
        r.id,
        r.advertiser_id,
        r.facility_id,
        r.business_name,
        r.category,
        r.services,
        r.location.lng,
        r.location.lat,
        r.address,
        r.phone,
        r.website_url,
        r.description,
        JSON.stringify(r.attributes),
        JSON.stringify(r.verifications),
        r.state,
        r.active_from,
        r.active_to,
        r.created_at,
        r.updated_at,
      ],
    );
    return res.rowCount === 1;
  }
  async listing(id: string): Promise<SponsoredListingRecord | null> {
    const { rows } = await this.pool.query(`SELECT ${LISTING_COLUMNS} FROM sponsored_listings l WHERE l.id = $1 AND l.advertiser_id IS NOT NULL`, [id]);
    return rows[0] ? this.listingRow(rows[0]) : null;
  }
  async listings(advertiserId?: string): Promise<SponsoredListingRecord[]> {
    const { rows } = await this.pool.query(
      `SELECT ${LISTING_COLUMNS} FROM sponsored_listings l WHERE l.advertiser_id IS NOT NULL AND ($1::text IS NULL OR l.advertiser_id = $1) ORDER BY l.id`,
      [advertiserId ?? null],
    );
    return rows.map((r) => this.listingRow(r));
  }
  async saveListing(r: SponsoredListingRecord): Promise<void> {
    await this.pool.query(
      `UPDATE sponsored_listings SET business_name = $2, phone = $3, website_url = $4, description = $5, attributes = $6,
         verifications = $7, state = $8, active_to = $9, updated_at = $10 WHERE id = $1`,
      [r.id, r.business_name, r.phone, r.website_url, r.description, JSON.stringify(r.attributes), JSON.stringify(r.verifications), r.state, r.active_to, r.updated_at],
    );
  }
  async servable(at: Date, categories: readonly AdvertiserCategory[], area: ListingArea): Promise<SponsoredListingRecord[]> {
    if (categories.length === 0) return [];
    const params: unknown[] = [at.toISOString(), [...categories]];
    let where: string;
    if ('bbox' in area) {
      params.push(...area.bbox);
      where = 'ST_Intersects(l.geom, ST_MakeEnvelope($3, $4, $5, $6, 4326)::geography)';
    } else {
      params.push(area.near.lng, area.near.lat, area.radiusM);
      where = 'ST_DWithin(l.geom, ST_SetSRID(ST_MakePoint($3, $4), 4326)::geography, $5)';
    }
    const { rows } = await this.pool.query(
      `SELECT ${LISTING_COLUMNS} FROM sponsored_listings l JOIN advertisers a ON a.id = l.advertiser_id
        WHERE a.state = 'ACTIVE' AND l.state = 'ACTIVE' AND l.active_from <= $1 AND l.active_to > $1
          AND l.category = ANY($2::text[]) AND ${where}
        ORDER BY l.id`,
      params,
    );
    return rows.map((r) => this.listingRow(r));
  }

  async addEvent(e: SponsoredEventRow): Promise<void> {
    await this.pool.query('INSERT INTO sponsored_events (listing_id, advertiser_id, kind, context, at, billable) VALUES ($1, $2, $3, $4, $5, $6)', [
      e.listing_id,
      e.advertiser_id,
      e.kind,
      e.context,
      e.at,
      e.billable,
    ]);
  }
  async events(f: EventFilter): Promise<SponsoredEventRow[]> {
    const { rows } = await this.pool.query(
      `SELECT listing_id, advertiser_id, kind, context, at, billable FROM sponsored_events
        WHERE at >= $1 AND at < $2 AND ($3::text IS NULL OR advertiser_id = $3) ORDER BY at, id`,
      [f.from.toISOString(), f.to.toISOString(), f.advertiserId ?? null],
    );
    return rows.map((r) => ({ listing_id: r.listing_id, advertiser_id: r.advertiser_id, kind: r.kind, context: r.context, at: iso(r.at)!, billable: r.billable }));
  }
  async eventCounts(f: EventFilter): Promise<EventCountRow[]> {
    const { rows } = await this.pool.query(
      `SELECT listing_id, advertiser_id, to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, kind, billable, count(*)::int AS count
         FROM sponsored_events WHERE at >= $1 AND at < $2 AND ($3::text IS NULL OR advertiser_id = $3)
        GROUP BY listing_id, advertiser_id, day, kind, billable`,
      [f.from.toISOString(), f.to.toISOString(), f.advertiserId ?? null],
    );
    return rows.map((r) => ({ listing_id: r.listing_id, advertiser_id: r.advertiser_id, day: r.day, kind: r.kind, billable: r.billable, count: r.count }));
  }
}

import {
  FacilitySchema,
  SponsoredListingSchema,
  WaitTimeObservationSchema,
  type Facility,
  type FacilityNote,
  type SponsoredListing,
  type TruckEntrance,
  type WaitTimeObservation,
} from '@drayvision/shared';
import type pg from 'pg';
import { NotFoundError } from '../errors.js';
import type { BBox } from '../providers/types.js';
import type { Repository } from './repo.js';

/** SQL fragment: geography column intersects a bbox given as 4 consecutive params starting at `first`. */
function bboxClause(col: string, first: number): string {
  const p = (n: number): string => '$' + String(first + n);
  return `ST_Intersects(${col}, ST_MakeEnvelope(${p(0)}, ${p(1)}, ${p(2)}, ${p(3)}, 4326)::geography)`;
}

const iso = (d: Date | null): string | null => (d ? new Date(d).toISOString() : null);

/** Postgres + PostGIS repository. Every row is validated against the shared schemas on read. */
export class PgRepository implements Repository {
  constructor(private readonly pool: pg.Pool) {}

  async facilities(bbox: BBox | null): Promise<Facility[]> {
    const where = bbox ? `WHERE EXISTS (SELECT 1 FROM truck_entrances x WHERE x.facility_id = f.id AND ${bboxClause('x.geom', 1)})` : '';
    const { rows } = await this.pool.query(
      `SELECT f.id, f.name, f.kind, f.street_address, f.verification_state, f.requires_twic,
              f.receiving_office, f.staging_area, f.parking, f.docks, f.notes,
              ST_X(f.geom::geometry) AS address_lng, ST_Y(f.geom::geometry) AS address_lat,
              COALESCE(json_agg(json_build_object(
                 'id', e.id, 'street', e.street, 'is_primary', e.is_primary, 'verified_by', e.verified_by,
                 'verified_at', e.verified_at, 'source', e.source, 'notes', e.notes,
                 'last_confirmed_at', e.last_confirmed_at, 'review', e.review, 'contribution_id', e.contribution_id, 'decayed_at', e.decayed_at,
                 'coords', json_build_object('lng', ST_X(e.geom::geometry), 'lat', ST_Y(e.geom::geometry)))
                 ORDER BY e.is_primary DESC, e.id) FILTER (WHERE e.id IS NOT NULL), '[]') AS entrances
         FROM facilities f LEFT JOIN truck_entrances e ON e.facility_id = f.id
         ${where} GROUP BY f.id ORDER BY f.name`,
      bbox ? [...bbox] : [],
    );
    return rows.map((r) =>
      FacilitySchema.parse({
        id: r.id,
        name: r.name,
        kind: r.kind,
        street_address: r.street_address,
        address_location: r.address_lng === null || r.address_lat === null ? null : { lng: Number(r.address_lng), lat: Number(r.address_lat) },
        truck_entrances: (r.entrances as Array<Record<string, unknown>>).map((e) => ({
          ...e,
          verified_at: e.verified_at ? new Date(e.verified_at as string).toISOString() : null,
          last_confirmed_at: e.last_confirmed_at ? new Date(e.last_confirmed_at as string).toISOString() : null,
          decayed_at: e.decayed_at ? new Date(e.decayed_at as string).toISOString() : null,
        })),
        receiving_office: r.receiving_office,
        staging_area: r.staging_area,
        parking: r.parking,
        docks: r.docks,
        notes: r.notes,
        verification_state: r.verification_state,
        requires_twic: r.requires_twic,
      }),
    );
  }

  async facility(id: string): Promise<Facility | null> {
    return (await this.facilities(null)).find((f) => f.id === id) ?? null;
  }

  /**
   * One transaction with the facility row locked, so two decisions can't interleave. Primary flags
   * are cleared first (the one-primary index is not deferrable), then every entrance is upserted.
   */
  async updateEntrances(facilityId: string, fn: (entrances: TruckEntrance[]) => TruckEntrance[]): Promise<Facility> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const locked = await client.query('SELECT id FROM facilities WHERE id = $1 FOR UPDATE', [facilityId]);
      if (locked.rowCount === 0) throw new NotFoundError(`Facility ${facilityId} not found`);
      const cur = await this.facility(facilityId);
      if (!cur) throw new NotFoundError(`Facility ${facilityId} not found`);
      const next = FacilitySchema.parse({ ...cur, truck_entrances: fn(cur.truck_entrances.map((e) => ({ ...e }))) });
      const keep = next.truck_entrances.map((e) => e.id);
      await client.query('DELETE FROM truck_entrances WHERE facility_id = $1 AND NOT (id = ANY($2))', [facilityId, keep]);
      await client.query('UPDATE truck_entrances SET is_primary = false WHERE facility_id = $1', [facilityId]);
      for (const e of next.truck_entrances) {
        await client.query(
          `INSERT INTO truck_entrances (id, facility_id, geom, street, is_primary, verified_by, verified_at, source, notes, last_confirmed_at, review, contribution_id, decayed_at)
           VALUES ($1, $2, ST_SetSRID(ST_MakePoint($3, $4), 4326)::geography, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
           ON CONFLICT (id) DO UPDATE SET geom = EXCLUDED.geom, street = EXCLUDED.street, is_primary = EXCLUDED.is_primary,
             verified_by = EXCLUDED.verified_by, verified_at = EXCLUDED.verified_at, source = EXCLUDED.source, notes = EXCLUDED.notes,
             last_confirmed_at = EXCLUDED.last_confirmed_at, review = EXCLUDED.review, contribution_id = EXCLUDED.contribution_id, decayed_at = EXCLUDED.decayed_at`,
          [
            e.id,
            facilityId,
            e.coords.lng,
            e.coords.lat,
            e.street,
            e.is_primary,
            e.verified_by,
            e.verified_at,
            e.source,
            e.notes,
            e.last_confirmed_at,
            e.review ? JSON.stringify(e.review) : null,
            e.contribution_id,
            e.decayed_at,
          ],
        );
      }
      await client.query('COMMIT');
      return next;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async addNote(facilityId: string, note: FacilityNote): Promise<Facility> {
    const r = await this.pool.query('UPDATE facilities SET notes = notes || jsonb_build_array($2::jsonb) WHERE id = $1', [facilityId, JSON.stringify(note)]);
    if (r.rowCount === 0) throw new NotFoundError(`Facility ${facilityId} not found`);
    const f = await this.facility(facilityId);
    if (!f) throw new NotFoundError(`Facility ${facilityId} not found`);
    return f;
  }

  async sponsored(bbox: BBox | null, at: Date): Promise<SponsoredListing[]> {
    const params: unknown[] = [at.toISOString()];
    let where = 'active_from <= $1 AND active_to > $1';
    if (bbox) {
      params.push(...bbox);
      where += ` AND ${bboxClause('geom', 2)}`;
    }
    const { rows } = await this.pool.query(
      `SELECT id, facility_id, title, ST_X(geom::geometry) AS lng, ST_Y(geom::geometry) AS lat, active_from, active_to
         FROM sponsored_listings WHERE ${where}`,
      params,
    );
    return rows.map((r) =>
      SponsoredListingSchema.parse({
        id: r.id,
        facility_id: r.facility_id,
        title: r.title,
        location: { lng: r.lng, lat: r.lat },
        label: 'Sponsored',
        active_from: iso(r.active_from),
        active_to: iso(r.active_to),
      }),
    );
  }

  async latestWaitTimes(ids: string[]): Promise<WaitTimeObservation[]> {
    if (ids.length === 0) return [];
    const { rows } = await this.pool.query(
      `SELECT DISTINCT ON (facility_id) facility_id, observed_at, wait_minutes, source
         FROM wait_time_observations WHERE facility_id = ANY($1) ORDER BY facility_id, observed_at DESC`,
      [ids],
    );
    return rows.map((r) => WaitTimeObservationSchema.parse({ ...r, observed_at: iso(r.observed_at) }));
  }

  async ping(): Promise<boolean> {
    try {
      await this.pool.query('SELECT 1');
      return true;
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

import { FacilitySchema, type Facility, type FacilityNote, type SponsoredListing, type TruckEntrance, type WaitTimeObservation } from '@drayvision/shared';
import { NotFoundError } from '../errors.js';
import type { BBox } from '../providers/types.js';

export interface Repository {
  /** Facilities with at least one truck entrance inside the bbox (all facilities when null). */
  facilities(bbox: BBox | null): Promise<Facility[]>;
  facility(id: string): Promise<Facility | null>;
  sponsored(bbox: BBox | null, at: Date): Promise<SponsoredListing[]>;
  latestWaitTimes(facilityIds: string[]): Promise<WaitTimeObservation[]>;
  /**
   * Phase 10: change a facility's truck entrances atomically (verified pins, disputes, decay,
   * retirement). `fn` gets the current list and returns the whole new list; the result must pass
   * FacilitySchema (one primary). Returns the updated facility.
   */
  updateEntrances(facilityId: string, fn: (entrances: TruckEntrance[]) => TruckEntrance[]): Promise<Facility>;
  /** Phase 10: a moderated driver note joins the facility's notes. */
  addNote(facilityId: string, note: FacilityNote): Promise<Facility>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
}

export const inBBox = (lng: number, lat: number, bbox: BBox | null): boolean =>
  bbox === null || (lng >= bbox[0] && lng <= bbox[2] && lat >= bbox[1] && lat <= bbox[3]);

/** In-memory repository backed by the seed files in data/facilities. Used in tests and when no DB is configured. */
export class MemoryRepository implements Repository {
  /** Facilities by id, in seed order; Phase 10 writes replace entries (the seed array is never mutated). */
  private readonly byId: Map<string, Facility>;

  constructor(
    seedFacilities: Facility[],
    private readonly seedSponsored: SponsoredListing[] = [],
    private readonly seedWaits: WaitTimeObservation[] = [],
  ) {
    this.byId = new Map(seedFacilities.map((f) => [f.id, f]));
  }

  async facilities(bbox: BBox | null): Promise<Facility[]> {
    return [...this.byId.values()].filter((f) => bbox === null || f.truck_entrances.some((e) => inBBox(e.coords.lng, e.coords.lat, bbox)));
  }

  async facility(id: string): Promise<Facility | null> {
    return this.byId.get(id) ?? null;
  }

  async updateEntrances(facilityId: string, fn: (entrances: TruckEntrance[]) => TruckEntrance[]): Promise<Facility> {
    const cur = this.byId.get(facilityId);
    if (!cur) throw new NotFoundError(`Facility ${facilityId} not found`);
    const next = FacilitySchema.parse({ ...cur, truck_entrances: fn(cur.truck_entrances.map((e) => ({ ...e }))) });
    this.byId.set(facilityId, next);
    return next;
  }

  async addNote(facilityId: string, note: FacilityNote): Promise<Facility> {
    const cur = this.byId.get(facilityId);
    if (!cur) throw new NotFoundError(`Facility ${facilityId} not found`);
    const next = FacilitySchema.parse({ ...cur, notes: [...cur.notes, note] });
    this.byId.set(facilityId, next);
    return next;
  }

  async sponsored(bbox: BBox | null, at: Date): Promise<SponsoredListing[]> {
    const t = at.toISOString();
    return this.seedSponsored.filter((s) => s.active_from <= t && s.active_to > t && inBBox(s.location.lng, s.location.lat, bbox));
  }

  async latestWaitTimes(ids: string[]): Promise<WaitTimeObservation[]> {
    return ids.flatMap((id) =>
      this.seedWaits
        .filter((w) => w.facility_id === id)
        .sort((a, b) => b.observed_at.localeCompare(a.observed_at))
        .slice(0, 1),
    );
  }

  async ping(): Promise<boolean> {
    return true;
  }

  async close(): Promise<void> {}
}

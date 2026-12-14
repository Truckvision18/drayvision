import { createHash, randomUUID } from 'node:crypto';
import {
  ADVERTISER_CATEGORY_TEXT,
  ADVERTISER_DECLARED_LABEL,
  DRIVER_CONTEXT_TEXT,
  haversineM,
  SERVICE_KIND_TEXT,
  SPONSORED_LABEL,
  type AdvertiserCreateSchema,
  type AttributeVerificationCreateSchema,
  type SponsoredListingCreateSchema,
  type SponsoredListingUpdateSchema,
  type Advertiser,
  type AdvertiserCategory,
  type AdvertiserDashboard,
  type DirectoryItem,
  type DirectoryResponse,
  type DriverContext,
  type InquiryKind,
  type LngLat,
  type ServiceKind,
  type ServicePlace,
  type SponsoredCounts,
  type SponsoredEventKind,
  type SponsoredInquiryResult,
  type SponsoredListing,
  type SponsoredListingDetail,
  type SponsoredListingRecord,
  type SponsoredPinsResponse,
  type TruckAttribute,
  type TruckAttributeInput,
  type TruckAttributeKey,
  stageAtLeast,
} from '@drayvision/shared';
import type { z } from 'zod';
import type { AppConfig } from '../../config/index.js';
import type { Cache } from '../cache/cache.js';
import type { Repository } from '../db/repo.js';
import { BadRequestError, HttpError, NotFoundError } from '../errors.js';
import { COUNT_FIELD, zeroCounts } from '../metrics/service.js';
import type { BBox } from '../providers/types.js';
import { decideUse, getRights } from '../rights/registry.js';
import type { ServicePlaces } from './places.js';
import { byRelevance, interleave, matchesQuery, relevance, type OrganicScored, type Scored } from './rank.js';
import type { ListingArea, SponsoredStore } from './store.js';

/** The rights entry for what advertisers submit (display needs the advertising agreement). */
export const ADVERTISER_LISTINGS_RIGHTS_ID = 'advertiser-listings';

export const SPONSORED_DISCLOSURE =
  'Paid placement. It doesn’t change your route, safety checks or wait estimates. DrayVision never tells advertisers who you are or where you’ve been — they see totals only.';

export const ATTRIBUTES_NOTE =
  'Truck details marked “Advertiser says” come from the advertiser and haven’t been checked by DrayVision. Ones marked “Verified” were checked on the date shown.';

/** Why a listing is in front of the driver — always the context, never anything about them. */
const WHY: Record<DriverContext, string> = {
  FUEL_STOP: 'you’re planning a fuel stop',
  PORT_MOVE: 'you’re planning a port move',
  FACILITY_VIEW: 'you’re looking at a facility',
  BREAKDOWN: 'you asked for breakdown help',
  SERVICE_SEARCH: 'you’re searching for services',
};

export interface SponsoredDeps {
  config: AppConfig;
  repo: Pick<Repository, 'facility'>;
  store: SponsoredStore;
  places: ServicePlaces;
  /** Per-phone "already counted" markers (hashed device id) — transient, never in the database. */
  cache: Cache;
  /** When the metrics pipeline started measuring (shown with every advertiser number). */
  measuredSince: () => Promise<string>;
  now: () => Date;
}

const DAY_MS = 86_400_000;
const dayOf = (d: Date): string => d.toISOString().slice(0, 10);
const floorHour = (d: Date): string => new Date(Math.floor(d.getTime() / 3_600_000) * 3_600_000).toISOString();
const hashDevice = (device: string): string => createHash('sha256').update(device).digest('hex').slice(0, 24);

export function declaredAttribute(a: TruckAttributeInput): TruckAttribute {
  return { key: a.key, value: a.value, basis: 'ADVERTISER_DECLARED', verified_at: null, label: ADVERTISER_DECLARED_LABEL };
}

export function verifiedLabel(at: string): string {
  return `Verified by DrayVision ${at.slice(0, 10)}`;
}

/**
 * Sponsored locations & the advertiser system (Phase 12).
 *
 * THE context rule: a listing is served only in a driver context its category is mapped to
 * (`sponsored.contextCategories`). The store query filters by the context's categories and every
 * path re-checks `inContext` before anything leaves — out-of-context placement is a bug.
 *
 * Nothing here is read by routing, safety validation, tolls or port wait estimates (a scaffold
 * test forbids those modules from importing it), and sponsored content on or off leaves their
 * responses byte-identical (acceptance test).
 */
export class SponsoredService {
  constructor(private readonly d: SponsoredDeps) {}

  private get cfg(): AppConfig['sponsored'] {
    return this.d.config.sponsored;
  }
  get store(): SponsoredStore {
    return this.d.store;
  }
  get places(): ServicePlaces {
    return this.d.places;
  }

  /** Sponsored content is served only when switched on AND the advertiser-listings rights allow display here. */
  rights(): { allowed: boolean; reason: string } {
    if (!this.cfg.enabled) return { allowed: false, reason: 'sponsored content is switched off (sponsored.enabled = false)' };
    // Phase 14: advertiser inventory opens only after the nav + port pilot is stable.
    if (!stageAtLeast(this.d.config.rollout.stage, 'FEATURE_EXPANSION')) {
      return { allowed: false, reason: `advertiser inventory opens at the FEATURE_EXPANSION rollout stage (now ${this.d.config.rollout.stage})` };
    }
    const r = decideUse(ADVERTISER_LISTINGS_RIGHTS_ID, 0, this.d.config.rights.allowUnverified);
    return { allowed: r.allowed, reason: r.reason };
  }

  enabled(): boolean {
    return this.rights().allowed;
  }

  categoriesFor(context: DriverContext): readonly AdvertiserCategory[] {
    return this.cfg.contextCategories[context];
  }

  inContext(category: AdvertiserCategory, context: DriverContext): boolean {
    return this.categoriesFor(context).includes(category);
  }

  /** The listing as a driver sees it: labelled, with why it's shown. Throws if it would be out of context. */
  toListing(rec: SponsoredListingRecord, context: DriverContext): SponsoredListing {
    if (!this.inContext(rec.category, context)) throw new Error(`BUG: ${rec.category} listing ${rec.id} would be served in ${context}`);
    return {
      id: rec.id,
      advertiser_id: rec.advertiser_id,
      facility_id: rec.facility_id,
      business_name: rec.business_name,
      category: rec.category,
      services: rec.services,
      location: rec.location,
      address: rec.address,
      phone: rec.phone,
      website_url: rec.website_url,
      description: rec.description,
      attributes: rec.attributes,
      label: SPONSORED_LABEL,
      context,
      why: `${SPONSORED_LABEL} · ${ADVERTISER_CATEGORY_TEXT[rec.category]} — shown because ${WHY[context]}.`,
    };
  }

  private async servable(context: DriverContext, area: ListingArea): Promise<SponsoredListingRecord[]> {
    if (!this.enabled()) return [];
    const recs = await this.d.store.servable(this.d.now(), this.categoriesFor(context), area);
    return recs.filter((r) => this.inContext(r.category, context));
  }

  /** One listing, servable right now in `context` — else 404 (never a hint that it exists elsewhere). */
  private async servableListing(id: string, context: DriverContext): Promise<SponsoredListingRecord> {
    const notFound = new NotFoundError(`No sponsored listing ${id} here`);
    if (!this.enabled()) throw notFound;
    const rec = await this.d.store.listing(id);
    const t = this.d.now().getTime();
    if (!rec || rec.state !== 'ACTIVE' || Date.parse(rec.active_from) > t || Date.parse(rec.active_to) <= t || !this.inContext(rec.category, context)) throw notFound;
    if ((await this.d.store.advertiser(rec.advertiser_id))?.state !== 'ACTIVE') throw notFound;
    return rec;
  }

  /**
   * Record one billable event — once per phone per listing per dedupe window. No device id, no
   * event (it couldn't be de-duplicated). Internal / test phones are recorded as not billable.
   */
  private async record(kind: SponsoredEventKind, rec: SponsoredListingRecord, context: DriverContext, device: string | null): Promise<boolean> {
    if (!device) return false;
    const w = this.cfg.dedupe;
    const minutes = kind === 'IMPRESSION' ? w.impressionMinutes : kind === 'DETAIL_VIEW' ? w.detailViewMinutes : w.inquiryMinutes;
    if (!(await this.d.cache.setIfAbsent(`sponsored:seen:${kind}:${rec.id}:${hashDevice(device)}`, '1', minutes * 60))) return false;
    await this.d.store.addEvent({
      listing_id: rec.id,
      advertiser_id: rec.advertiser_id,
      kind,
      context,
      at: floorHour(this.d.now()),
      billable: !this.cfg.nonBillableDeviceIds.includes(device),
    });
    return true;
  }

  /** Impressions are best effort: a failure to count one never breaks the map or a search. */
  private async recordImpressions(recs: readonly SponsoredListingRecord[], context: DriverContext, device: string | null): Promise<void> {
    await Promise.all(recs.map((r) => this.record('IMPRESSION', r, context, device).catch(() => false)));
  }

  // ---- driver surfaces -----------------------------------------------------------------------

  /** Map pins for the planning view: listings in the bbox whose category the context allows. */
  async pins(context: DriverContext, bbox: BBox, device: string | null): Promise<SponsoredPinsResponse> {
    const center: LngLat = { lng: (bbox[0] + bbox[2]) / 2, lat: (bbox[1] + bbox[3]) / 2 };
    const chosen = (await this.servable(context, { bbox }))
      .map((r) => ({ r, d: haversineM(center, r.location) }))
      .sort((a, b) => a.d - b.d || (a.r.id < b.r.id ? -1 : 1))
      .slice(0, this.cfg.pins.maxPerView)
      .map((x) => x.r);
    await this.recordImpressions(chosen, context, device);
    return { context, listings: chosen.map((r) => this.toListing(r, context)) };
  }

  /** The context a directory search runs in: the asked one when allowed for the kind, else the kind's default. */
  directoryContext(kind: ServiceKind, asked: DriverContext | null): DriverContext {
    const allowed = this.cfg.directoryContexts[kind];
    if (asked === null) return allowed[0]!;
    if (!allowed.includes(asked)) {
      throw new BadRequestError(`A ${SERVICE_KIND_TEXT[kind].toLowerCase()} search can’t be made while “${DRIVER_CONTEXT_TEXT[asked].toLowerCase()}”. Allowed: ${allowed.join(', ')}.`);
    }
    return asked;
  }

  /**
   * The service directory: organic places (by relevance) with at most `maxSponsored` labelled
   * sponsored results, never above a safety-relevant or clearly more relevant organic result.
   */
  async search(input: { kind: ServiceKind; near: LngLat; q: string | null; context: DriverContext | null }, device: string | null): Promise<DirectoryResponse> {
    const dir = this.cfg.directory;
    const context = this.directoryContext(input.kind, input.context);
    const allowUnverified = this.d.config.rights.allowUnverified;

    const organic: OrganicScored<ServicePlace>[] = this.d.places
      .near(input.kind, input.near, dir.searchRadiusM)
      .filter(({ place }) => decideUse(place.provenance.rights_id, 0, allowUnverified).allowed)
      .filter(({ place }) => matchesQuery(`${place.name} ${place.address ?? ''}`, input.q))
      .map(({ place, distance_m }) => ({ item: place, distance_m, score: relevance(distance_m, dir.distanceHalfScoreKm), key: place.id, safety_relevant: place.safety_relevant }))
      .sort(byRelevance)
      .slice(0, dir.maxResults);

    const ads: Scored<SponsoredListingRecord>[] = (await this.servable(context, { near: input.near, radiusM: dir.searchRadiusM }))
      .filter((r) => r.services.includes(input.kind) && matchesQuery(`${r.business_name} ${r.address}`, input.q))
      .map((r) => {
        const distance_m = Math.round(haversineM(input.near, r.location));
        return { item: r, distance_m, score: relevance(distance_m, dir.distanceHalfScoreKm), key: r.id };
      })
      .sort(byRelevance)
      .slice(0, dir.maxSponsored);

    const results: DirectoryItem[] = interleave(organic, ads, dir.clearlyMoreRelevantRatio).map((x) =>
      x.type === 'ORGANIC'
        ? {
            type: 'ORGANIC',
            rank: x.rank,
            id: x.entry.item.id,
            name: x.entry.item.name,
            kinds: x.entry.item.kinds,
            location: x.entry.item.location,
            distance_m: x.entry.distance_m,
            address: x.entry.item.address,
            attributes: x.entry.item.attributes.map((a) => ({ ...a, basis: 'SOURCE' as const, verified_at: null, label: `From ${x.entry.item.provenance.source}` })),
            safety_relevant: x.entry.item.safety_relevant,
            source: { name: x.entry.item.provenance.source, attribution: getRights(x.entry.item.provenance.rights_id)?.attribution ?? null },
          }
        : { type: 'SPONSORED', rank: x.rank, distance_m: x.entry.distance_m, listing: this.toListing(x.entry.item, context) },
    );
    await this.recordImpressions(
      ads.map((a) => a.item),
      context,
      device,
    );
    const attributions = [...new Set(organic.map((o) => getRights(o.item.provenance.rights_id)?.attribution).filter((a): a is string => !!a))];
    const kindText = SERVICE_KIND_TEXT[input.kind].toLowerCase();
    return {
      kind: input.kind,
      context,
      query: input.q,
      results,
      organic_count: organic.length,
      sponsored_count: ads.length,
      message:
        organic.length > 0
          ? null
          : ads.length > 0
            ? `No ${kindText} places from our directory near here yet. The results shown are paid placements, labelled “Sponsored”.`
            : `No ${kindText} places found near here yet.`,
      attributions,
    };
  }

  /** The advertiser detail page, reached from a pin or a search result in `context`. */
  async detail(id: string, context: DriverContext, device: string | null): Promise<SponsoredListingDetail> {
    const rec = await this.servableListing(id, context);
    await this.record('DETAIL_VIEW', rec, context, device).catch(() => false);
    return { listing: this.toListing(rec, context), disclosure: SPONSORED_DISCLOSURE, attributes_note: ATTRIBUTES_NOTE };
  }

  /** "Call" / "Directions" on a listing — the inquiries advertisers pay for. */
  async inquiry(id: string, input: { kind: InquiryKind; context: DriverContext }, device: string | null): Promise<SponsoredInquiryResult> {
    const rec = await this.servableListing(id, input.context);
    return { recorded: await this.record(input.kind, rec, input.context, device) };
  }

  // ---- ops -----------------------------------------------------------------------------------

  async createAdvertiser(input: z.output<typeof AdvertiserCreateSchema>): Promise<Advertiser> {
    const a: Advertiser = { id: input.id ?? `adv-${randomUUID()}`, name: input.name, state: 'ACTIVE', created_at: this.d.now().toISOString() };
    if (!(await this.d.store.createAdvertiser(a))) throw new HttpError(409, 'ALREADY_EXISTS', `Advertiser ${a.id} already exists`);
    return a;
  }

  async setAdvertiserState(id: string, state: Advertiser['state']): Promise<Advertiser> {
    const a = await this.d.store.setAdvertiserState(id, state);
    if (!a) throw new NotFoundError(`Advertiser ${id} not found`);
    return a;
  }

  async createListing(input: z.output<typeof SponsoredListingCreateSchema>): Promise<SponsoredListingRecord> {
    if (!(await this.d.store.advertiser(input.advertiser_id))) throw new BadRequestError(`advertiser_id: advertiser ${input.advertiser_id} not found`);
    if (input.facility_id !== null && !(await this.d.repo.facility(input.facility_id))) throw new BadRequestError(`facility_id: facility ${input.facility_id} not found`);
    const now = this.d.now().toISOString();
    const rec: SponsoredListingRecord = {
      id: input.id ?? `lst-${randomUUID()}`,
      advertiser_id: input.advertiser_id,
      facility_id: input.facility_id,
      business_name: input.business_name,
      category: input.category,
      services: [...new Set(input.services)],
      location: input.location,
      address: input.address,
      phone: input.phone,
      website_url: input.website_url,
      description: input.description,
      attributes: input.attributes.map(declaredAttribute),
      verifications: [],
      state: 'ACTIVE',
      active_from: input.active_from,
      active_to: input.active_to,
      created_at: now,
      updated_at: now,
    };
    if (!(await this.d.store.createListing(rec))) throw new HttpError(409, 'ALREADY_EXISTS', `Listing ${rec.id} already exists`);
    return rec;
  }

  async updateListing(id: string, patch: z.output<typeof SponsoredListingUpdateSchema>): Promise<SponsoredListingRecord> {
    const cur = await this.d.store.listing(id);
    if (!cur) throw new NotFoundError(`Listing ${id} not found`);
    if (patch.active_to !== undefined && Date.parse(patch.active_to) <= Date.parse(cur.active_from)) throw new BadRequestError('active_to: must be after active_from');
    const next: SponsoredListingRecord = {
      ...cur,
      ...(patch.state !== undefined ? { state: patch.state } : {}),
      ...(patch.active_to !== undefined ? { active_to: patch.active_to } : {}),
      ...(patch.business_name !== undefined ? { business_name: patch.business_name } : {}),
      ...(patch.phone !== undefined ? { phone: patch.phone } : {}),
      ...(patch.website_url !== undefined ? { website_url: patch.website_url } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      // A re-declared attribute keeps its verification only when the value is unchanged.
      ...(patch.attributes !== undefined
        ? {
            attributes: patch.attributes.map((a) => {
              const was = cur.attributes.find((x) => x.key === a.key);
              return was && was.basis === 'VERIFIED' && was.value === a.value ? was : declaredAttribute(a);
            }),
          }
        : {}),
      updated_at: this.d.now().toISOString(),
    };
    await this.d.store.saveListing(next);
    return next;
  }

  async verifyAttribute(id: string, key: TruckAttributeKey, input: z.output<typeof AttributeVerificationCreateSchema>): Promise<SponsoredListingRecord> {
    const cur = await this.d.store.listing(id);
    if (!cur) throw new NotFoundError(`Listing ${id} not found`);
    const at = this.d.now().toISOString();
    const verified: TruckAttribute = { key, value: input.value, basis: 'VERIFIED', verified_at: at, label: verifiedLabel(at) };
    const exists = cur.attributes.some((a) => a.key === key);
    const next: SponsoredListingRecord = {
      ...cur,
      attributes: exists ? cur.attributes.map((a) => (a.key === key ? verified : a)) : [...cur.attributes, verified],
      verifications: [...cur.verifications, { key, value: input.value, verified_by: input.verified_by, note: input.note, at }],
      updated_at: at,
    };
    await this.d.store.saveListing(next);
    return next;
  }

  // ---- the advertiser's own dashboard --------------------------------------------------------

  /** Aggregate counts for one advertiser's own listings: per listing and UTC day. Never a driver. */
  async dashboard(advertiserId: string, range: { from: string | null; to: string | null }): Promise<AdvertiserDashboard> {
    const adv = await this.d.store.advertiser(advertiserId);
    if (!adv) throw new HttpError(401, 'UNAUTHENTICATED', 'Unknown advertiser');
    const now = this.d.now();
    const today = dayOf(now);
    const to = range.to ?? today;
    const from = range.from ?? `${today.slice(0, 7)}-01`;
    const fromT = Date.parse(`${from}T00:00:00.000Z`);
    const toT = Date.parse(`${to}T00:00:00.000Z`) + DAY_MS;
    if (!Number.isFinite(fromT) || !Number.isFinite(toT)) throw new BadRequestError('from / to must be YYYY-MM-DD');
    if (fromT >= toT) throw new BadRequestError('from must be on or before to');
    if (toT - fromT > 366 * DAY_MS) throw new BadRequestError('At most 366 days at a time');

    const [measuredSince, listings, counts] = await Promise.all([
      this.d.measuredSince(),
      this.d.store.listings(advertiserId),
      this.d.store.eventCounts({ advertiserId, from: new Date(fromT), to: new Date(toT) }),
    ]);
    const days: string[] = [];
    for (let t = fromT; t < toT; t += DAY_MS) days.push(dayOf(new Date(t)));
    const totals = zeroCounts();
    const add = (c: SponsoredCounts, field: keyof SponsoredCounts, n: number) => (c[field] += n);
    const rows = listings.map((l) => {
      const byDay = new Map(days.map((day) => [day, zeroCounts()]));
      const lt = zeroCounts();
      for (const c of counts) {
        // Billable events only: internal / test phones never inflate an advertiser's numbers.
        if (c.listing_id !== l.id || !c.billable) continue;
        const field = COUNT_FIELD[c.kind];
        const dc = byDay.get(c.day);
        if (dc) add(dc, field, c.count);
        add(lt, field, c.count);
        add(totals, field, c.count);
      }
      return {
        listing_id: l.id,
        business_name: l.business_name,
        category: l.category,
        state: l.state,
        totals: lt,
        by_day: days.map((day) => ({ day, ...byDay.get(day)! })),
      };
    });
    const w = this.cfg.dedupe;
    return {
      advertiser: { id: adv.id, name: adv.name, state: adv.state },
      from,
      to,
      measured_since: measuredSince,
      listings: rows,
      totals,
      notes: [
        `Measured by DrayVision since ${measuredSince.slice(0, 10)}. Nothing before that is counted or claimed.`,
        `Impressions: your listing shown on a driver’s planning map or in search results, counted once per phone per ${w.impressionMinutes / 60} h.`,
        `Detail views: your listing’s page opened, once per phone per ${w.detailViewMinutes} min.`,
        `Calls and directions: taps on Call or Directions on your listing, once per phone per ${w.inquiryMinutes} min. We can’t see whether a call connected or a visit happened.`,
        'Your listing is shown only to drivers doing something it’s relevant to (its category’s contexts), never while they’re driving.',
        'Totals only. DrayVision doesn’t give advertisers any driver, phone, route or location data. Internal and test phones are excluded.',
        'Days are UTC.',
      ],
    };
  }
}

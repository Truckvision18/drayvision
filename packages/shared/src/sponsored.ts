import { z } from 'zod';
import { IdSchema, IsoDateTimeSchema, LngLatSchema } from './geo.js';

/**
 * Sponsored locations & the advertiser system (Phase 12).
 *
 * Advertisers fund the free app only inside the header rules:
 *  - every sponsored item is LABELLED, and the label is part of the item itself, so it travels
 *    with it wherever it is shown;
 *  - it appears only in a driver context its category is mapped to (server config), on planning /
 *    parked surfaces only;
 *  - it never influences routes, safety results or estimates (tested: byte-identical with
 *    sponsored content on or off).
 * Advertisers see only their own aggregate counts, never anything about a driver.
 */

export const SPONSORED_LABEL = 'Sponsored' as const;

/** What the driver is doing right now — the only thing an ad may be relevant to. */
export const DriverContextSchema = z.enum(['FUEL_STOP', 'PORT_MOVE', 'FACILITY_VIEW', 'BREAKDOWN', 'SERVICE_SEARCH']);
export type DriverContext = z.infer<typeof DriverContextSchema>;

export const DRIVER_CONTEXT_TEXT: Record<DriverContext, string> = {
  FUEL_STOP: 'Planning a fuel stop',
  PORT_MOVE: 'Approaching / planning a port move',
  FACILITY_VIEW: 'Viewing a warehouse / facility',
  BREAKDOWN: 'Reporting a breakdown (parked)',
  SERVICE_SEARCH: 'Searching for facilities / services',
};

export const AdvertiserCategorySchema = z.enum([
  'TRUCK_STOP',
  'FUEL_CARD',
  'CONTAINER_YARD',
  'CHASSIS_PROVIDER',
  'TRUCK_PARKING',
  'REPAIR_SERVICE',
  'MOBILE_MECHANIC',
  'TIRE_SERVICE',
  'WAREHOUSE',
  'TRUCK_SERVICE',
]);
export type AdvertiserCategory = z.infer<typeof AdvertiserCategorySchema>;

export const ADVERTISER_CATEGORY_TEXT: Record<AdvertiserCategory, string> = {
  TRUCK_STOP: 'Truck stop',
  FUEL_CARD: 'Fuel card',
  CONTAINER_YARD: 'Container yard',
  CHASSIS_PROVIDER: 'Chassis provider',
  TRUCK_PARKING: 'Truck parking',
  REPAIR_SERVICE: 'Repair service',
  MOBILE_MECHANIC: 'Mobile mechanic',
  TIRE_SERVICE: 'Tire service',
  WAREHOUSE: 'Warehouse',
  TRUCK_SERVICE: 'Truck service provider',
};

/** What a driver can search the service directory for. */
export const ServiceKindSchema = z.enum(['FUEL', 'PARKING', 'REPAIR', 'TIRE', 'YARD']);
export type ServiceKind = z.infer<typeof ServiceKindSchema>;

export const SERVICE_KIND_TEXT: Record<ServiceKind, string> = {
  FUEL: 'Fuel',
  PARKING: 'Truck parking',
  REPAIR: 'Repair',
  TIRE: 'Tires',
  YARD: 'Container yards',
};

// ---- truck-relevant attributes ---------------------------------------------------------------

export const TruckAttributeKeySchema = z.enum(['TRUCK_PARKING_SPACES', 'OVERNIGHT_PARKING', 'SERVICE_BAYS', 'DIESEL', 'DEF', 'OPEN_24_HOURS', 'MOBILE_SERVICE']);
export type TruckAttributeKey = z.infer<typeof TruckAttributeKeySchema>;

export const TRUCK_ATTRIBUTE_TEXT: Record<TruckAttributeKey, string> = {
  TRUCK_PARKING_SPACES: 'Truck parking spaces',
  OVERNIGHT_PARKING: 'Overnight parking',
  SERVICE_BAYS: 'Service bays',
  DIESEL: 'Diesel',
  DEF: 'DEF',
  OPEN_24_HOURS: 'Open 24 hours',
  MOBILE_SERVICE: 'Comes to you',
};

/** Shown next to every attribute an advertiser declared and DrayVision hasn't checked. */
export const ADVERTISER_DECLARED_LABEL = 'Advertiser says' as const;

/** A yes/no attribute or a count (spaces, bays). */
export const TruckAttributeValueSchema = z.union([z.boolean(), z.number().int().nonnegative()]);

/**
 * Who says so. An advertiser's own claim is ADVERTISER_DECLARED, and labelled that way, until
 * DrayVision checks it (VERIFIED). Organic places carry what their data source says (SOURCE).
 */
export const AttributeBasisSchema = z.enum(['ADVERTISER_DECLARED', 'VERIFIED', 'SOURCE']);
export type AttributeBasis = z.infer<typeof AttributeBasisSchema>;

export const TruckAttributeSchema = z.object({
  key: TruckAttributeKeySchema,
  value: TruckAttributeValueSchema,
  basis: AttributeBasisSchema,
  verified_at: IsoDateTimeSchema.nullable(),
  /** Shown next to the value, always: "Advertiser says", "Verified 2026-11-20", "From OpenStreetMap". */
  label: z.string().min(1),
});
export type TruckAttribute = z.infer<typeof TruckAttributeSchema>;

/** As an advertiser (or a data source) declares it. */
export const TruckAttributeInputSchema = z.object({ key: TruckAttributeKeySchema, value: TruckAttributeValueSchema }).strict();
export type TruckAttributeInput = z.infer<typeof TruckAttributeInputSchema>;

const uniqueKeys = (a: ReadonlyArray<{ key: string }>) => new Set(a.map((x) => x.key)).size === a.length;

// ---- what drivers see --------------------------------------------------------------------------

/** A sponsored listing as a driver sees it: on a map pin, in the directory, on its detail page. */
export const SponsoredListingSchema = z.object({
  id: IdSchema,
  advertiser_id: IdSchema,
  facility_id: IdSchema.nullable(),
  business_name: z.string().min(1),
  category: AdvertiserCategorySchema,
  services: z.array(ServiceKindSchema).min(1),
  location: LngLatSchema,
  address: z.string().min(1),
  phone: z.string().min(1).nullable(),
  /** The business's own site: a link out, never embedded. */
  website_url: z.string().url().nullable(),
  description: z.string().min(1).nullable(),
  attributes: z.array(TruckAttributeSchema),
  /** Always "Sponsored". Part of the listing, so the label travels with it wherever it goes. */
  label: z.literal(SPONSORED_LABEL),
  /** The driver context it was served in — it is only ever served in a context its category is mapped to. */
  context: DriverContextSchema,
  /** "Sponsored · Container yard — shown because you're planning a port move." */
  why: z.string().min(1),
});
export type SponsoredListing = z.infer<typeof SponsoredListingSchema>;

/** GET /sponsored?bbox=&context= — map pins for the planning view. */
export const SponsoredPinsResponseSchema = z.object({
  context: DriverContextSchema,
  listings: z.array(SponsoredListingSchema),
});
export type SponsoredPinsResponse = z.infer<typeof SponsoredPinsResponseSchema>;

/** GET /sponsored/listings/:id?context= — the advertiser detail page. */
export const SponsoredListingDetailSchema = z.object({
  listing: SponsoredListingSchema,
  /** "Paid placement. It doesn't change your route, safety checks or wait estimates." */
  disclosure: z.string().min(1),
  /** How to read the truck details (advertiser-declared until verified). */
  attributes_note: z.string().min(1),
});
export type SponsoredListingDetail = z.infer<typeof SponsoredListingDetailSchema>;

export const InquiryKindSchema = z.enum(['CALL', 'DIRECTIONS']);
export type InquiryKind = z.infer<typeof InquiryKindSchema>;

/** POST /sponsored/listings/:id/inquiries — a call or a directions request, from a parked truck. */
export const SponsoredInquiryCreateSchema = z.object({ kind: InquiryKindSchema, context: DriverContextSchema, vehicle_state: z.literal('PARKED') }).strict();
export type SponsoredInquiryCreate = z.input<typeof SponsoredInquiryCreateSchema>;

export const SponsoredInquiryResultSchema = z.object({ recorded: z.boolean() });
export type SponsoredInquiryResult = z.infer<typeof SponsoredInquiryResultSchema>;

// ---- the service directory (organic + labelled sponsored) ------------------------------------

/** Where an organic directory record came from. */
export const ServicePlaceProvenanceSchema = z.object({
  source: z.string().min(1),
  source_url: z.string().url().nullable(),
  /** The rights registry entry governing its display (decided per environment). */
  rights_id: IdSchema,
  retrieved_at: IsoDateTimeSchema,
  source_record_id: z.string().min(1).nullable(),
});

/** An organic place in `data/services/places.json`. */
export const ServicePlaceSchema = z
  .object({
    id: IdSchema,
    name: z.string().min(1),
    kinds: z.array(ServiceKindSchema).min(1),
    location: LngLatSchema,
    address: z.string().min(1).nullable(),
    attributes: z.array(TruckAttributeInputSchema).refine(uniqueKeys, 'attribute keys must be unique'),
    /**
     * Designated truck parking or a public rest area: somewhere a driver can legally stop. A
     * sponsored result is never ranked above a safety-relevant one.
     */
    safety_relevant: z.boolean(),
    provenance: ServicePlaceProvenanceSchema,
  })
  .strict();
export type ServicePlace = z.infer<typeof ServicePlaceSchema>;

export const ServiceDirectoryFileSchema = z.object({ version: z.string().min(1), records: z.array(ServicePlaceSchema) });

export const DirectoryOrganicItemSchema = z.object({
  type: z.literal('ORGANIC'),
  rank: z.number().int().positive(),
  id: IdSchema,
  name: z.string().min(1),
  kinds: z.array(ServiceKindSchema).min(1),
  location: LngLatSchema,
  distance_m: z.number().int().nonnegative(),
  address: z.string().min(1).nullable(),
  attributes: z.array(TruckAttributeSchema),
  safety_relevant: z.boolean(),
  source: z.object({ name: z.string().min(1), attribution: z.string().min(1).nullable() }),
});

export const DirectorySponsoredItemSchema = z.object({
  type: z.literal('SPONSORED'),
  rank: z.number().int().positive(),
  distance_m: z.number().int().nonnegative(),
  /** Carries its own "Sponsored" label. */
  listing: SponsoredListingSchema,
});

export const DirectoryItemSchema = z.discriminatedUnion('type', [DirectoryOrganicItemSchema, DirectorySponsoredItemSchema]);
export type DirectoryItem = z.infer<typeof DirectoryItemSchema>;

/** GET /services/search?kind=&near=lng,lat[&q=][&context=] */
export const DirectoryResponseSchema = z.object({
  kind: ServiceKindSchema,
  context: DriverContextSchema,
  query: z.string().nullable(),
  results: z.array(DirectoryItemSchema),
  organic_count: z.number().int().nonnegative(),
  sponsored_count: z.number().int().nonnegative(),
  message: z.string().min(1).nullable(),
  /** Attribution for every organic source shown (e.g. "© OpenStreetMap contributors"). */
  attributions: z.array(z.string().min(1)),
});
export type DirectoryResponse = z.infer<typeof DirectoryResponseSchema>;

// ---- advertisers + listings (ops) --------------------------------------------------------------

export const AdvertiserStateSchema = z.enum(['ACTIVE', 'PAUSED', 'SUSPENDED']);
export const AdvertiserSchema = z.object({ id: IdSchema, name: z.string().min(1), state: AdvertiserStateSchema, created_at: IsoDateTimeSchema });
export type Advertiser = z.infer<typeof AdvertiserSchema>;

export const AdvertiserCreateSchema = z.object({ id: IdSchema.optional(), name: z.string().min(1).max(200) }).strict();
export type AdvertiserCreate = z.input<typeof AdvertiserCreateSchema>;
export const AdvertiserUpdateSchema = z.object({ state: AdvertiserStateSchema }).strict();

export const ListingStateSchema = z.enum(['ACTIVE', 'PAUSED', 'ENDED']);

/** The full listing record (ops and the advertiser's own dashboard). */
export const SponsoredListingRecordSchema = z.object({
  id: IdSchema,
  advertiser_id: IdSchema,
  facility_id: IdSchema.nullable(),
  business_name: z.string().min(1),
  category: AdvertiserCategorySchema,
  services: z.array(ServiceKindSchema).min(1),
  location: LngLatSchema,
  address: z.string().min(1),
  phone: z.string().min(1).nullable(),
  website_url: z.string().url().nullable(),
  description: z.string().min(1).nullable(),
  attributes: z.array(TruckAttributeSchema),
  /** Who verified which attribute, when and how (ops / audit only — never in what drivers see). */
  verifications: z.array(
    z.object({ key: TruckAttributeKeySchema, value: TruckAttributeValueSchema, verified_by: z.string().min(1), note: z.string().min(1), at: IsoDateTimeSchema }),
  ),
  state: ListingStateSchema,
  active_from: IsoDateTimeSchema,
  active_to: IsoDateTimeSchema,
  created_at: IsoDateTimeSchema,
  updated_at: IsoDateTimeSchema,
});
export type SponsoredListingRecord = z.infer<typeof SponsoredListingRecordSchema>;

export const SponsoredListingCreateSchema = z
  .object({
    id: IdSchema.optional(),
    advertiser_id: IdSchema,
    facility_id: IdSchema.nullable().default(null),
    business_name: z.string().min(1).max(200),
    category: AdvertiserCategorySchema,
    services: z.array(ServiceKindSchema).min(1),
    location: LngLatSchema,
    address: z.string().min(1).max(300),
    phone: z.string().min(1).max(40).nullable().default(null),
    website_url: z.string().url().nullable().default(null),
    description: z.string().min(1).max(600).nullable().default(null),
    /** As the advertiser declares them: shown as "Advertiser says" until verified. */
    attributes: z.array(TruckAttributeInputSchema).default([]).refine(uniqueKeys, 'attribute keys must be unique'),
    active_from: IsoDateTimeSchema,
    active_to: IsoDateTimeSchema,
  })
  .strict()
  .refine((l) => Date.parse(l.active_to) > Date.parse(l.active_from), { message: 'active_to must be after active_from', path: ['active_to'] });
export type SponsoredListingCreate = z.input<typeof SponsoredListingCreateSchema>;

export const SponsoredListingUpdateSchema = z
  .object({
    state: ListingStateSchema.optional(),
    active_to: IsoDateTimeSchema.optional(),
    business_name: z.string().min(1).max(200).optional(),
    phone: z.string().min(1).max(40).nullable().optional(),
    website_url: z.string().url().nullable().optional(),
    description: z.string().min(1).max(600).nullable().optional(),
    /** A changed declaration is the advertiser's word again: it goes back to "Advertiser says". */
    attributes: z.array(TruckAttributeInputSchema).refine(uniqueKeys, 'attribute keys must be unique').optional(),
  })
  .strict();
export type SponsoredListingUpdate = z.input<typeof SponsoredListingUpdateSchema>;

/** Ops checked an attribute (site visit, photo, call): it shows as verified from then on. */
export const AttributeVerificationCreateSchema = z.object({ value: TruckAttributeValueSchema, verified_by: z.string().min(1).max(120), note: z.string().min(1).max(500) }).strict();

// ---- metrics ---------------------------------------------------------------------------------

export const SponsoredEventKindSchema = z.enum(['IMPRESSION', 'DETAIL_VIEW', 'CALL', 'DIRECTIONS']);
export type SponsoredEventKind = z.infer<typeof SponsoredEventKindSchema>;

const counts = z.object({
  impressions: z.number().int().nonnegative(),
  detail_views: z.number().int().nonnegative(),
  calls: z.number().int().nonnegative(),
  directions: z.number().int().nonnegative(),
});
export type SponsoredCounts = z.infer<typeof counts>;

/**
 * GET /advertiser/dashboard — the advertiser's OWN aggregate performance. Counts per listing and
 * day only: never a driver, a device, a position or an individual event.
 */
export const AdvertiserDashboardSchema = z.object({
  advertiser: z.object({ id: IdSchema, name: z.string().min(1), state: AdvertiserStateSchema }),
  from: z.iso.date(),
  to: z.iso.date(),
  /** The pipeline has measured since this time; nothing before it is claimed. */
  measured_since: IsoDateTimeSchema,
  listings: z.array(
    z.object({
      listing_id: IdSchema,
      business_name: z.string().min(1),
      category: AdvertiserCategorySchema,
      state: ListingStateSchema,
      totals: counts,
      by_day: z.array(counts.extend({ day: z.iso.date() })),
    }),
  ),
  totals: counts,
  /** What each number means and what it doesn't — shown with the numbers. */
  notes: z.array(z.string().min(1)),
});
export type AdvertiserDashboard = z.infer<typeof AdvertiserDashboardSchema>;

/** GET /metrics/summary?month=YYYY-MM (ops): the numbers behind the rate card — only what was measured. */
export const MetricsSummarySchema = z.object({
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
  measured_since: IsoDateTimeSchema,
  /** False when the pipeline started during the month (or the month isn't over): the numbers are partial. */
  period_complete: z.boolean(),
  metrics: z.object({
    monthly_active_drivers: z.number().int().nonnegative(),
    /** Share of this month's active drivers who used the app on 2+ days; null with no active drivers. */
    repeat_usage_rate: z.number().min(0).max(1).nullable(),
    repeat_drivers: z.number().int().nonnegative(),
    route_sessions: z.number().int().nonnegative(),
    sponsored_impressions: z.number().int().nonnegative(),
    sponsored_detail_views: z.number().int().nonnegative(),
    advertiser_inquiries: z.object({ calls: z.number().int().nonnegative(), directions: z.number().int().nonnegative() }),
    billable_events: z.number().int().nonnegative(),
  }),
  definitions: z.record(z.string(), z.string()),
  /** The free model is not described as self-sustaining until a Phase 14 assessment from real numbers. */
  free_model: z.object({ assessed: z.boolean(), message: z.string().min(1) }),
});
export type MetricsSummary = z.infer<typeof MetricsSummarySchema>;

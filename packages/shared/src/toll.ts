import { z } from 'zod';
import { IdSchema, IsoDateTimeSchema, LineCoordinatesSchema, LngLatSchema } from './geo.js';
import { ProfileRefSchema, TransponderNetworkSchema } from './truck.js';

/**
 * Toll estimates (Phase 6). Estimates are NEVER guarantees: every surface labels them as an
 * estimate with the time they were computed. A toll failure never blocks routing — the route
 * is offered with "toll estimate unavailable".
 */

/** POST /tolls. Requires a COMPLETE truck profile (axles, weight, height, transponders drive pricing). */
export const TollRequestSchema = z
  .object({
    geometry: LineCoordinatesSchema.min(2),
    truck_profile_id: IdSchema,
    departure_time: IsoDateTimeSchema,
    route_id: IdSchema.optional(),
  })
  .strict();
export type TollRequest = z.infer<typeof TollRequestSchema>;

/** How the toll on one segment is assumed to be paid (transponder rates when the truck carries a matching one). */
export const TollPaymentSchema = z.enum(['TRANSPONDER', 'CASH', 'TOLL_BY_PLATE']);
export type TollPayment = z.infer<typeof TollPaymentSchema>;

/** One tolled segment of the route (a bridge, tunnel, plaza or ticketed stretch). */
export const TollSegmentSchema = z.object({
  facility: z.string().min(1),
  amount: z.number().nonnegative(),
  payment: TollPaymentSchema,
  /** Where on the route geometry the segment starts / ends, when the provider says. */
  begin_shape_index: z.number().int().nonnegative().nullable().default(null),
  end_shape_index: z.number().int().nonnegative().nullable().default(null),
  location: LngLatSchema.nullable().default(null),
});
export type TollSegment = z.output<typeof TollSegmentSchema>;
export type TollSegmentInput = z.input<typeof TollSegmentSchema>;

/** Cents: per-segment amounts must add up to the total the driver sees. */
export const sumsToTotal = (segments: ReadonlyArray<{ amount: number }>, total: number): boolean =>
  Math.round(segments.reduce((s, x) => s + x.amount, 0) * 100) === Math.round(total * 100);

export const TollEstimateSchema = ProfileRefSchema.extend({
  toll_estimate_id: IdSchema,
  route_id: IdSchema.nullable(),
  currency: z.literal('USD'),
  total: z.number().nonnegative(),
  per_segment: z.array(TollSegmentSchema),
  /** Transponder networks from the profile that pricing applied. */
  transponders_applied: z.array(TransponderNetworkSchema),
  /** Estimates are never guarantees — the UI must say so. */
  is_estimate: z.literal(true),
  provider: z.string().min(1),
  /** When the provider computed it. A cached estimate keeps its original time — never shown without it. */
  computed_at: IsoDateTimeSchema,
  departure_time: IsoDateTimeSchema,
  /** (route geometry hash, truck pricing fingerprint, departure bucket) — what makes two estimates "the same". */
  cache_key: z.string().min(1),
  /** True when served from our cache instead of a fresh metered call. */
  cached: z.boolean(),
}).refine((e) => sumsToTotal(e.per_segment, e.total), { message: 'per-segment tolls must sum to the total', path: ['per_segment'] });
export type TollEstimate = z.infer<typeof TollEstimateSchema>;

/** Why there is no estimate. */
export const TollUnavailableReasonSchema = z.enum([
  'PROVIDER_DOWN', // provider error / timeout / backoff after a recent failure
  'PROVIDER_QUOTA', // the provider says our plan's allowance is used up
  'BUDGET', // our own monthly budget hard stop
  'NOT_CONFIGURED', // provider not usable yet (e.g. awaiting vendor documentation / keys)
  'RIGHTS', // the rights registry refuses this source in this environment
]);
export type TollUnavailableReason = z.infer<typeof TollUnavailableReasonSchema>;

/** The toll part of a route: estimated, unavailable (routing still succeeds), or not asked for. */
export const RouteTollSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('ESTIMATED'), estimate: TollEstimateSchema }),
  z.object({ status: z.literal('UNAVAILABLE'), reason: TollUnavailableReasonSchema, message: z.string().min(1) }),
  z.object({ status: z.literal('NOT_REQUESTED') }),
]);
export type RouteToll = z.infer<typeof RouteTollSchema>;

export const TOLL_UNAVAILABLE_TEXT = 'Toll estimate unavailable';

/** GET /tolls/provider — who computes estimates and what we send them (for the consent text). */
export const TollProviderInfoSchema = z.object({
  provider: z.string().min(1),
  display_name: z.string().min(1),
  /** What leaves DrayVision when a toll estimate is requested. */
  shares: z.array(z.string().min(1)),
  privacy_url: z.url().nullable(),
  /** Whether provider terms let us reuse an estimate across requests (server cache). */
  server_cache_allowed: z.boolean(),
});
export type TollProviderInfo = z.infer<typeof TollProviderInfoSchema>;

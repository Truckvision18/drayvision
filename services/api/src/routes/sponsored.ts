import {
  AdvertiserCreateSchema,
  AdvertiserUpdateSchema,
  AttributeVerificationCreateSchema,
  DriverContextSchema,
  ServiceKindSchema,
  SponsoredInquiryCreateSchema,
  SponsoredListingCreateSchema,
  SponsoredListingUpdateSchema,
  TruckAttributeKeySchema,
  type AdvertiserDashboard,
  type DirectoryResponse,
  type DriverContext,
  type LngLat,
  type SponsoredInquiryResult,
  type SponsoredListingDetail,
  type SponsoredPinsResponse,
} from '@drayvision/shared';
import type { FastifyInstance } from 'fastify';
import { requireOps, resolveAdvertiser } from '../auth.js';
import type { AppContext } from '../context.js';
import { deviceIdOf } from '../metrics/observe.js';
import { ADVERTISER_DASHBOARD_HTML } from '../sponsored/dashboardPage.js';
import { BadRequestError, parseBBox, parseBody, requireParked } from './schemas.js';

/** `context=` — the driver context a sponsored item is requested in. */
export function parseContext(raw: unknown, required: boolean): DriverContext | null {
  if (raw === undefined || raw === '') {
    if (required) throw new BadRequestError(`context is required: one of ${DriverContextSchema.options.join(', ')}`);
    return null;
  }
  const r = DriverContextSchema.safeParse(raw);
  if (!r.success) throw new BadRequestError(`context must be one of ${DriverContextSchema.options.join(', ')}`);
  return r.data;
}

/** `near=lng,lat` */
export function parseNear(raw: unknown): LngLat {
  const parts = String(raw ?? '').split(',').map(Number);
  const [lng, lat] = parts;
  if (parts.length !== 2 || lng === undefined || lat === undefined || !Number.isFinite(lng) || !Number.isFinite(lat) || Math.abs(lng) > 180 || Math.abs(lat) > 90) {
    throw new BadRequestError('near is required: lng,lat');
  }
  return { lng, lat };
}

const isoDay = /^\d{4}-\d{2}-\d{2}$/;
const parseDay = (raw: unknown, name: string): string | null => {
  if (raw === undefined || raw === '') return null;
  if (typeof raw !== 'string' || !isoDay.test(raw) || Number.isNaN(Date.parse(`${raw}T00:00:00Z`))) throw new BadRequestError(`${name} must be YYYY-MM-DD`);
  return raw;
};

/**
 * Sponsored locations & the advertiser system (Phase 12).
 *
 * Drivers (planning / parked surfaces only — the app's parked gate hides them while driving):
 *   GET  /sponsored?context=&bbox=                    map pins for the planning view (labelled)
 *   GET  /services/search?kind=&near=lng,lat[&q=][&context=]   the service directory
 *   GET  /sponsored/listings/:id?context=             the advertiser detail page
 *   POST /sponsored/listings/:id/inquiries            Call / Directions tapped (PARKED only)
 * Advertisers (their own aggregates only):
 *   GET  /advertiser                                  the dashboard page
 *   GET  /advertiser/dashboard[?from=&to=]            JSON (dev: x-advertiser-id; pilot / prod: 501)
 * Ops:
 *   POST/GET /advertising/advertisers, PATCH /advertising/advertisers/:id
 *   POST/GET /advertising/listings, PATCH /advertising/listings/:id
 *   POST /advertising/listings/:id/attributes/:key/verification
 *   GET  /advertising/events?from=&to=[&advertiser_id=]   raw billable events (no driver fields exist)
 */
export function registerSponsoredRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { sponsored, config } = ctx;

  // ---- drivers -------------------------------------------------------------------------------
  app.get<{ Querystring: { context?: string; bbox?: string } }>('/sponsored', async (req): Promise<SponsoredPinsResponse> => {
    const context = parseContext(req.query.context, true)!;
    const bbox = parseBBox(req.query.bbox, true)!;
    return sponsored.pins(context, bbox, deviceIdOf(req));
  });

  app.get<{ Querystring: { kind?: string; near?: string; q?: string; context?: string } }>('/services/search', async (req): Promise<DirectoryResponse> => {
    const kind = ServiceKindSchema.safeParse(req.query.kind);
    if (!kind.success) throw new BadRequestError(`kind is required: one of ${ServiceKindSchema.options.join(', ')}`);
    const q = (req.query.q ?? '').trim();
    if (q.length > 100) throw new BadRequestError('q: at most 100 characters');
    return sponsored.search({ kind: kind.data, near: parseNear(req.query.near), q: q === '' ? null : q, context: parseContext(req.query.context, false) }, deviceIdOf(req));
  });

  app.get<{ Params: { id: string }; Querystring: { context?: string } }>(
    '/sponsored/listings/:id',
    async (req): Promise<SponsoredListingDetail> => sponsored.detail(req.params.id, parseContext(req.query.context, true)!, deviceIdOf(req)),
  );

  app.post<{ Params: { id: string } }>('/sponsored/listings/:id/inquiries', async (req): Promise<SponsoredInquiryResult> => {
    requireParked(req.body, 'A call or directions request from a sponsored listing');
    const input = parseBody(SponsoredInquiryCreateSchema, req.body);
    return sponsored.inquiry(req.params.id, input, deviceIdOf(req));
  });

  // ---- advertisers ---------------------------------------------------------------------------
  app.get('/advertiser', async (_req, reply) => reply.type('text/html; charset=utf-8').header('cache-control', 'no-store').send(ADVERTISER_DASHBOARD_HTML));

  app.get<{ Querystring: { from?: string; to?: string } }>('/advertiser/dashboard', async (req): Promise<AdvertiserDashboard> => {
    const advertiserId = resolveAdvertiser(req, config.auth);
    return sponsored.dashboard(advertiserId, { from: parseDay(req.query.from, 'from'), to: parseDay(req.query.to, 'to') });
  });

  // ---- ops -----------------------------------------------------------------------------------
  app.post('/advertising/advertisers', async (req, reply) => {
    requireOps(req, config, ctx.env, 'Advertiser management');
    return reply.code(201).send(await sponsored.createAdvertiser(parseBody(AdvertiserCreateSchema, req.body)));
  });
  app.get('/advertising/advertisers', async (req) => {
    requireOps(req, config, ctx.env, 'Advertiser management');
    return { advertisers: await sponsored.store.advertisers() };
  });
  app.patch<{ Params: { id: string } }>('/advertising/advertisers/:id', async (req) => {
    requireOps(req, config, ctx.env, 'Advertiser management');
    return sponsored.setAdvertiserState(req.params.id, parseBody(AdvertiserUpdateSchema, req.body).state);
  });

  app.post('/advertising/listings', async (req, reply) => {
    requireOps(req, config, ctx.env, 'Listing management');
    return reply.code(201).send(await sponsored.createListing(parseBody(SponsoredListingCreateSchema, req.body)));
  });
  app.get<{ Querystring: { advertiser_id?: string } }>('/advertising/listings', async (req) => {
    requireOps(req, config, ctx.env, 'Listing management');
    return { listings: await sponsored.store.listings(req.query.advertiser_id || undefined) };
  });
  app.patch<{ Params: { id: string } }>('/advertising/listings/:id', async (req) => {
    requireOps(req, config, ctx.env, 'Listing management');
    return sponsored.updateListing(req.params.id, parseBody(SponsoredListingUpdateSchema, req.body));
  });
  app.post<{ Params: { id: string; key: string } }>('/advertising/listings/:id/attributes/:key/verification', async (req) => {
    requireOps(req, config, ctx.env, 'Attribute verification');
    const key = TruckAttributeKeySchema.safeParse(req.params.key);
    if (!key.success) throw new BadRequestError(`key must be one of ${TruckAttributeKeySchema.options.join(', ')}`);
    return sponsored.verifyAttribute(req.params.id, key.data, parseBody(AttributeVerificationCreateSchema, req.body));
  });

  app.get<{ Querystring: { from?: string; to?: string; advertiser_id?: string } }>('/advertising/events', async (req) => {
    requireOps(req, config, ctx.env, 'The billable event log');
    const from = parseDay(req.query.from, 'from');
    const to = parseDay(req.query.to, 'to');
    if (!from || !to) throw new BadRequestError('from and to are required (YYYY-MM-DD, inclusive)');
    const fromD = new Date(`${from}T00:00:00.000Z`);
    const toD = new Date(Date.parse(`${to}T00:00:00.000Z`) + 86_400_000);
    if (fromD >= toD) throw new BadRequestError('from must be on or before to');
    const events = await sponsored.store.events({ from: fromD, to: toD, ...(req.query.advertiser_id ? { advertiserId: req.query.advertiser_id } : {}) });
    return { from, to, events };
  });
}

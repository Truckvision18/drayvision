import {
  DestinationPreviewSchema,
  NO_DATA_WONT_GUESS,
  navigationTarget,
  primaryEntrance,
  type AerialView,
  type DestinationPreview,
  type DestinationResolveResponse,
  type Facility,
  type FacilityCondition,
  type FacilityConditions,
  type StreetLevel,
} from '@drayvision/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AppContext } from '../context.js';
import { NotFoundError } from '../errors.js';
import { resolveDestination, RESOLVE_MIN_QUERY } from '../facilities/resolve.js';
import { StreetLevelImagery } from '../providers/imagery/service.js';
import { aerialAttribution, aerialStyleUrl } from '../tiles/service.js';
import { BadRequestError } from './schemas.js';

/**
 * Destination Preview & Know Before You Go (Phase 9):
 *  GET /destinations/resolve?q=        typed address / name → facilities in our directory
 *  GET /facilities/:id/preview[?move=] entrance + navigation target, street-level, aerial, driver photos, notes, conditions;
 *                                      for a port terminal (Phase 11) also the terminal as published, the move and the wait estimate
 *  GET /imagery/street/:provider/:id   image bytes (devices never call an imagery provider)
 */
export function registerPreviewRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { config, repo } = ctx;
  const imagery = new StreetLevelImagery(ctx.providers.imagery, { cache: ctx.cache, meter: ctx.meter, config }, () => ctx.now());
  const baseOf = (req: FastifyRequest) => (config.environment === 'dev' || config.environment === 'test' ? `${req.protocol}://${req.host}` : config.server.publicBaseUrl);

  app.get<{ Querystring: { q?: string } }>('/destinations/resolve', async (req): Promise<DestinationResolveResponse> => {
    const q = (req.query.q ?? '').trim();
    if (q.length < RESOLVE_MIN_QUERY || q.length > 200) throw new BadRequestError(`q must be ${RESOLVE_MIN_QUERY}–200 characters`);
    const matches = resolveDestination(q, await repo.facilities(null));
    return {
      query: q,
      matches,
      message: matches.length > 0 ? null : 'No facility in the DrayVision directory matches that yet. Only directory facilities can be previewed for now.',
    };
  });

  /**
   * Live driver condition reports (each expires on its own) and open entrance disputes — each with
   * its age and validation state. Gate waits are not conditions any more: a terminal's wait is an
   * estimate with its confidence and basis (Phase 11, `wait`).
   */
  async function conditionsFor(facility: Facility): Promise<FacilityConditions> {
    const maxAge = config.preview.conditionsMaxAgeSeconds;
    const now = ctx.now().getTime();
    const disputes: FacilityCondition[] = ctx.contributions.entranceDisputes(facility).map((d) => ({
      id: `dispute:${d.entrance_id}`,
      kind: 'ENTRANCE_CHANGE',
      summary: d.message,
      reported_at: d.reported_at,
      age_s: Math.max(0, Math.round((now - Date.parse(d.reported_at)) / 1000)),
      validation: 'DISPUTED',
      source: 'Driver report',
      expires_at: null,
    }));
    const reports = [...disputes, ...(await ctx.contributions.facilityConditions(facility.id))];
    return reports.length > 0
      ? { status: 'OK', reports, max_age_s: maxAge, message: null }
      : { status: 'NO_DATA', reports: [], max_age_s: maxAge, message: NO_DATA_WONT_GUESS };
  }

  app.get<{ Params: { id: string }; Querystring: { move?: string } }>('/facilities/:id/preview', async (req): Promise<DestinationPreview> => {
    const facility = await repo.facility(req.params.id);
    if (!facility) throw new NotFoundError(`Facility ${req.params.id} not found`);
    const moveId = req.query.move === undefined || req.query.move === '' ? null : req.query.move;
    // Phase 11: for a terminal + move, navigation targets the MOVE's verified gate (else the terminal's).
    const port = await ctx.ports.movePreview(facility, moveId);
    const target = port?.target ?? navigationTarget(facility);
    // Imagery looks at where the truck is going: the verified entrance, else the address point.
    const focus = target.coords ?? facility.address_location ?? primaryEntrance(facility)?.coords ?? null;

    const street_level: StreetLevel = focus
      ? await imagery.near(focus)
      : { status: 'NO_COVERAGE', provider: null, fallback_used: false, images: [], message: 'No location on file to look for imagery.' };

    const style_url = focus ? aerialStyleUrl(config, ctx.env, baseOf(req)) : null;
    const aerial: AerialView = {
      status: style_url ? 'OK' : 'NOT_CONFIGURED',
      center: focus,
      zoom: config.preview.aerialZoom,
      style_url,
      attribution: aerialAttribution(config),
      message: style_url ? null : focus ? 'No licensed satellite layer is configured for this map.' : 'No location on file for an aerial view.',
    };

    const preview: DestinationPreview = {
      facility,
      target,
      entrance_disputes: ctx.contributions.entranceDisputes(facility),
      street_level,
      aerial,
      // Phase 10: verified driver photos (blurred, metadata-free), each with capture + last-confirmed dates.
      driver_photos: await ctx.contributions.facilityPhotos(facility.id),
      conditions: await conditionsFor(facility),
      wait: port?.wait ?? null,
      port: port?.port ?? null,
      generated_at: ctx.now().toISOString(),
    };
    return DestinationPreviewSchema.parse(preview);
  });

  app.get<{ Params: { provider: string; id: string }; Querystring: { heading?: string } }>('/imagery/street/:provider/:id', async (req, reply) => {
    const raw = req.query.heading;
    const heading = raw === undefined ? null : Number(raw);
    if (heading !== null && !(Number.isFinite(heading) && heading >= 0 && heading <= 360)) throw new BadRequestError('heading must be 0–360');
    if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(req.params.id)) throw new BadRequestError('invalid image id');
    const { resource, cacheable } = await imagery.image(req.params.provider, req.params.id, heading);
    // Google content may not be stored or cached — not even on the device (`no-store`).
    reply.header('cache-control', cacheable ? `private, max-age=${config.cache.ttlSeconds.mapillary}` : 'no-store');
    return reply.type(resource.contentType).send(resource.body);
  });
}

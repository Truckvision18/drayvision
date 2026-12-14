import { CameraCorridorRequestSchema, CameraStillSchema, type CameraCorridorResponse, type CamerasResponse, type CameraStill, type LineCoordinates } from '@drayvision/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { requireOps } from '../auth.js';
import type { AppContext } from '../context.js';
import { parseBBox, parseBody } from './schemas.js';

/**
 * Phase 8 camera endpoints. Every one goes through the camera rights registry: a camera that
 * isn't registered (or is DO_NOT_USE) is never listed and never fetched; LINK_ONLY cameras come
 * with their official page and no image.
 *
 *   GET  /cameras?bbox=            servable cameras in view (map layer — parked only in the app)
 *   POST /cameras/corridor         cameras along a route, nearest-first (planning / parked views)
 *   GET  /cameras/:id/still        an AUTHORIZED_EMBED camera's image WITH its timestamp
 *   GET  /cameras/registry         ops: the full registry, evidence included
 */
export function registerCameraRoutes(app: FastifyInstance, ctx: AppContext): void {
  const cams = ctx.cameras;
  /**
   * Base URL the client used to reach us (so an Android emulator on 10.0.2.2 gets still URLs it
   * can resolve). Falls back to config.server.publicBaseUrl when no Host header is present.
   */
  const baseOf = (req: FastifyRequest): string => (req.headers.host ? `${req.protocol}://${req.headers.host}` : ctx.config.server.publicBaseUrl);

  app.get<{ Querystring: { bbox?: string } }>('/cameras', async (req): Promise<CamerasResponse> => {
    const bbox = parseBBox(req.query.bbox, true)!;
    return { cameras: await cams.list(bbox, baseOf(req)), registry_version: cams.registryVersion, as_of: ctx.now().toISOString() };
  });

  app.post('/cameras/corridor', async (req): Promise<CameraCorridorResponse> => {
    const body = parseBody(CameraCorridorRequestSchema, req.body);
    return {
      cameras: await cams.corridor(body.geometry as LineCoordinates, body.from_along_m, baseOf(req)),
      registry_version: cams.registryVersion,
      as_of: ctx.now().toISOString(),
    };
  });

  app.get<{ Params: { id: string } }>('/cameras/:id/still', async (req, reply): Promise<CameraStill> => {
    const still = await cams.still(req.params.id);
    // Validated on the way out: an image can't leave without its timestamp. Never cached by
    // intermediaries — freshness is ours to decide, per camera.
    reply.header('cache-control', 'no-store');
    return CameraStillSchema.parse(still);
  });

  app.get('/cameras/registry', async (req) => {
    requireOps(req, ctx.config, ctx.env, 'The camera rights registry');
    return {
      version: cams.registryVersion,
      disabled_sources: ctx.config.cameras.disabledSources,
      decisions: cams.entries().map((c) => ({ camera_id: c.camera_id, rights_status: c.rights_status, serving: cams.decide(c.camera_id).kind })),
      sources: cams.sources(),
      cameras: cams.entries(),
    };
  });
}

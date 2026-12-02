import { TrafficCorridorRequestSchema, type LineCoordinates, type TrafficCorridorResponse, type TrafficResponse } from '@drayvision/shared';
import type { FastifyInstance } from 'fastify';
import { requireOps } from '../auth.js';
import type { AppContext } from '../context.js';
import { parseBBox, parseBody } from './schemas.js';

/**
 * Phase 7 traffic endpoints. They read the traffic worker's cached feed snapshots ONLY — a
 * request never reaches a 511 / DOT source, however many drivers ask — and they only return
 * items from fresh feeds, each with its source timestamp and the agencies' disclaimer.
 *
 *   GET  /traffic?bbox=          incidents, closures, roadwork, alerts in view (+ feed status)
 *   POST /traffic/corridor       items along a route (ahead of from_along_m) + speeds
 *   GET  /traffic/feeds          ops: every feed's health (OK / STALE / NEVER / DISABLED)
 */
export function registerTrafficRoutes(app: FastifyInstance, ctx: AppContext): void {
  const t = ctx.traffic;

  app.get<{ Querystring: { bbox?: string } }>('/traffic', async (req): Promise<TrafficResponse> => {
    const bbox = parseBBox(req.query.bbox, true)!;
    const [incidents, roadwork, alerts, feeds] = await Promise.all([t.getIncidents(bbox), t.getRoadwork(bbox), t.getAlerts(bbox), t.feeds()]);
    return { items: [...incidents, ...roadwork, ...alerts], feeds, disclaimer: t.disclaimer, as_of: ctx.now().toISOString() };
  });

  app.post('/traffic/corridor', async (req): Promise<TrafficCorridorResponse> => {
    const body = parseBody(TrafficCorridorRequestSchema, req.body);
    const geometry = body.geometry as LineCoordinates;
    const live = await t.current();
    return {
      on_route: await t.corridor(geometry, body.from_along_m, live.items),
      speeds: await t.getSpeeds(geometry),
      feeds: live.feeds,
      disclaimer: t.disclaimer,
      as_of: ctx.now().toISOString(),
    };
  });

  app.get('/traffic/feeds', async (req) => {
    requireOps(req, ctx.config, ctx.env, 'Traffic feed health');
    return { feeds: await t.feeds(), as_of: ctx.now().toISOString() };
  });
}

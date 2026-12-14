import {
  CurrentTrackingSchema,
  GateEventCreateSchema,
  PortReportResultSchema,
  PortsResponseSchema,
  TerminalDetailSchema,
  TrackingPointsAckSchema,
  TrackingPointsSchema,
  TrackingSessionSchema,
  TrackingStartSchema,
  TrackingStopResultSchema,
  WaitCorrectionCreateSchema,
  WaitEstimateSchema,
  WaitReportCreateSchema,
  type PortReportResult,
} from '@drayvision/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { requireOps, resolveAccount } from '../auth.js';
import type { AppContext } from '../context.js';
import { NotFoundError } from '../errors.js';
import { parseBody, requireParked } from './schemas.js';

/**
 * Phase 11 — NY/NJ port intelligence (the pilot).
 *
 * Everyone:
 *   GET  /ports                                  terminal directory: each terminal + its wait estimate (confidence + basis)
 *   GET  /ports/terminals/:id                    gate hours / info as published, moves + their targets, nearby cameras
 *   GET  /ports/terminals/:id/wait               the wait estimate alone — never a bare number
 * Drivers (account, parked):
 *   POST /ports/terminals/:id/gate-events        "arrived at gate" / "cleared the gate"
 *   POST /ports/terminals/:id/wait-reports       "I waited N minutes"
 *   POST /ports/terminals/:id/wait-corrections   "the gate is moving fast" / "stopped"
 * Drivers (account) — opt-in GPS for ONE trip:
 *   POST /port-tracking/sessions                 start (consent: true), for a terminal + move
 *   GET  /port-tracking/sessions/current         my active session: times + zone, never points
 *   POST /port-tracking/sessions/:id/points      positions inside the zone (the rest are discarded)
 *   POST /port-tracking/sessions/:id/stop        stop now — always allowed
 * Ops:
 *   GET  /ports/directory                        every record, its freshness, whether its facility exists
 *   POST /ports/maintenance                      expire sessions + purge raw data now (the worker does this hourly)
 *
 * No route returns a trace, a point, or another driver's session.
 */
export function registerPortRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { config } = ctx;
  const svc = ctx.ports;
  const baseOf = (req: FastifyRequest): string => (req.headers.host ? `${req.protocol}://${req.headers.host}` : config.server.publicBaseUrl);
  const reply = (r: PortReportResult) => PortReportResultSchema.parse(r);

  app.get('/ports', async () => PortsResponseSchema.parse(await svc.terminals()));

  app.get<{ Params: { id: string } }>('/ports/terminals/:id', async (req) => TerminalDetailSchema.parse(await svc.terminal(req.params.id, baseOf(req))));

  app.get<{ Params: { id: string } }>('/ports/terminals/:id/wait', async (req) => {
    const id = req.params.id;
    if (!svc.directory.get(id)) throw new NotFoundError(`Terminal ${id} is not in the DrayVision port directory`);
    return WaitEstimateSchema.parse(await svc.wait(id));
  });

  // ---- driver reports (parked) ---------------------------------------------------------------
  app.post<{ Params: { id: string } }>('/ports/terminals/:id/gate-events', async (req, res) => {
    const accountId = resolveAccount(req, config.auth);
    const input = parseBody(GateEventCreateSchema, requireParked(req.body, 'Gate updates'));
    const r = await svc.gateEvent(accountId, req.params.id, input.kind);
    return res.code(r.recorded ? 201 : 200).send(reply(r));
  });

  app.post<{ Params: { id: string } }>('/ports/terminals/:id/wait-reports', async (req, res) => {
    const accountId = resolveAccount(req, config.auth);
    const input = parseBody(WaitReportCreateSchema, requireParked(req.body, 'Wait reports'));
    const r = await svc.waitReport(accountId, req.params.id, input.wait_minutes);
    return res.code(r.recorded ? 201 : 200).send(reply(r));
  });

  app.post<{ Params: { id: string } }>('/ports/terminals/:id/wait-corrections', async (req, res) => {
    const accountId = resolveAccount(req, config.auth);
    const input = parseBody(WaitCorrectionCreateSchema, requireParked(req.body, 'Gate corrections'));
    const r = await svc.correction(accountId, req.params.id, input.kind);
    return res.code(r.recorded ? 201 : 200).send(reply(r));
  });

  // ---- opt-in GPS for one trip ---------------------------------------------------------------
  app.post('/port-tracking/sessions', async (req, res) => {
    const accountId = resolveAccount(req, config.auth);
    const input = parseBody(TrackingStartSchema, req.body);
    return res.code(201).send(TrackingSessionSchema.parse(await svc.startTracking(accountId, input)));
  });

  app.get('/port-tracking/sessions/current', async (req) => {
    const accountId = resolveAccount(req, config.auth);
    return CurrentTrackingSchema.parse({ session: await svc.currentTracking(accountId) });
  });

  app.post<{ Params: { id: string } }>('/port-tracking/sessions/:id/points', async (req) => {
    const accountId = resolveAccount(req, config.auth);
    const input = parseBody(TrackingPointsSchema, req.body);
    return TrackingPointsAckSchema.parse(await svc.addPoints(accountId, req.params.id, input.points));
  });

  app.post<{ Params: { id: string } }>('/port-tracking/sessions/:id/stop', async (req) => {
    const accountId = resolveAccount(req, config.auth);
    return TrackingStopResultSchema.parse(await svc.stopTracking(accountId, req.params.id));
  });

  // ---- ops -----------------------------------------------------------------------------------
  app.get('/ports/directory', async (req) => {
    requireOps(req, config, ctx.env, 'The port directory view');
    return svc.directoryView();
  });

  app.post('/ports/maintenance', async (req) => {
    requireOps(req, config, ctx.env, 'Port maintenance');
    const report = await svc.maintenance();
    req.log.info(report, 'ports maintenance');
    return report;
  });
}

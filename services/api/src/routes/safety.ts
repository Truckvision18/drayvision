import {
  HazardReportCreateSchema,
  HazardReportStatusSchema,
  HazardReviewDecisionSchema,
  IdSchema,
  SafetyReplayRequestSchema,
  SafetyValidateRequestSchema,
  type HazardReport,
  type LineCoordinates,
  type SafetyValidateResponse,
} from '@drayvision/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireOps, resolveAccount } from '../auth.js';
import type { AppContext } from '../context.js';
import { HttpError, NotFoundError } from '../errors.js';
import { requireCompleteProfile } from '../profiles/guard.js';
import { ReportStateError } from '../reports/repo.js';
import { RIGHTS_REGISTRY_VERSION } from '../rights/registry.js';
import { replayValidation, validateAndLog } from '../safety/service.js';
import { parseBody } from './schemas.js';

/** Report ids → record ids of reviewed driver reports in a dataset (to acknowledge reporters). */
export function shippedReports(records: AppContext['data']['restrictions']['current']['records']): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const r of records) {
    if (r.provenance.source_kind !== 'REVIEWED_DRIVER_REPORT') continue;
    out.set(r.provenance.source_record_id, [...(out.get(r.provenance.source_record_id) ?? []), r.id]);
  }
  return out;
}

/**
 * Phase 5 safety endpoints:
 *   POST /safety/validate                   re-check a geometry for a profile (logged)
 *   POST /safety/replay                     ops: replay a logged validation against its dataset version
 *   GET  /safety/validations?route_id=      ops: every validation logged for a route
 *   POST /hazard-reports                    driver report (parked only) → review queue
 *   GET  /hazard-reports/mine               the driver's reports + acknowledgements
 *   GET  /review/hazard-reports?status=     ops: review queue
 *   POST /review/hazard-reports/:id         ops: accept (with the verified record) / reject
 *   GET  /review/hazard-reports/export      ops: accepted reports for the restriction pipeline
 */
export function registerSafetyRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { config } = ctx;

  // Acknowledge reporters whose reviewed reports are in the dataset this server serves.
  app.addHook('onReady', async () => {
    const current = ctx.data.restrictions.current;
    await ctx.hazardReports.markShipped(current.version, shippedReports(current.records), ctx.now()).catch((err: unknown) => app.log.error(err));
  });

  app.post('/safety/validate', async (req): Promise<SafetyValidateResponse> => {
    const body = parseBody(SafetyValidateRequestSchema, req.body);
    const { accountId, profile } = await requireCompleteProfile(req, ctx, body.truck_profile_id);
    const safety_result = await validateAndLog(ctx, {
      geometry: body.geometry as LineCoordinates,
      profile,
      accountId,
      routeId: null,
      candidateIndex: null,
      reason: 'revalidate',
    });
    return {
      safety_result,
      data_versions: {
        restrictions: ctx.data.restrictions.current.version,
        rights_registry: RIGHTS_REGISTRY_VERSION,
        truck_profile_id: profile.id,
        truck_profile_version: profile.version,
      },
    };
  });

  app.post('/safety/replay', async (req) => {
    requireOps(req, config, ctx.env, 'Safety replay');
    const { validation_id } = parseBody(SafetyReplayRequestSchema, req.body);
    return replayValidation(ctx, validation_id);
  });

  app.get('/safety/validations', async (req) => {
    requireOps(req, config, ctx.env, 'The safety validation log');
    const { route_id } = parseBody(z.object({ route_id: IdSchema }), req.query);
    return { validations: await ctx.validations.byRoute(route_id) };
  });

  // ---- driver hazard reports --------------------------------------------------------------------
  app.post('/hazard-reports', async (req, reply) => {
    const accountId = resolveAccount(req, config.auth);
    const raw = (req.body ?? {}) as Record<string, unknown>;
    if (raw.vehicle_state !== 'PARKED') {
      throw new HttpError(409, 'REPORT_NOT_PARKED', 'Hazard reports can only be filed while the truck is parked.');
    }
    const input = parseBody(HazardReportCreateSchema, raw);
    const dayStart = new Date(ctx.now());
    dayStart.setUTCHours(0, 0, 0, 0);
    if ((await ctx.hazardReports.countSince(accountId, dayStart)) >= config.hazardReports.maxPerAccountPerDay) {
      throw new HttpError(429, 'RATE_LIMITED', `You've filed ${config.hazardReports.maxPerAccountPerDay} reports today — thank you. Try again tomorrow.`);
    }
    const report = await ctx.hazardReports.create(accountId, input, ctx.now());
    req.log.info({ report_id: report.id, kind: report.kind }, 'hazard report submitted');
    return reply.code(201).send(report);
  });

  app.get('/hazard-reports/mine', async (req): Promise<{ reports: HazardReport[] }> => {
    const accountId = resolveAccount(req, config.auth);
    return { reports: await ctx.hazardReports.mine(accountId) };
  });

  app.get('/review/hazard-reports', async (req) => {
    requireOps(req, config, ctx.env, 'The hazard report review queue');
    const { status } = parseBody(z.object({ status: HazardReportStatusSchema.default('SUBMITTED') }), req.query);
    return { reports: await ctx.hazardReports.queue(status) };
  });

  app.get('/review/hazard-reports/export', async (req) => {
    requireOps(req, config, ctx.env, 'The hazard report export');
    return { exported_at: ctx.now().toISOString(), reports: await ctx.hazardReports.queue('ACCEPTED') };
  });

  app.post('/review/hazard-reports/:id', async (req) => {
    requireOps(req, config, ctx.env, 'Hazard report review');
    const { id } = parseBody(z.object({ id: IdSchema }), req.params);
    const decision = parseBody(HazardReviewDecisionSchema, req.body);
    if (!(await ctx.hazardReports.get(id))) throw new NotFoundError(`Report ${id} not found`);
    try {
      const report = await ctx.hazardReports.review(id, decision, ctx.now());
      req.log.info({ report_id: id, decision: decision.decision, reviewer: decision.reviewer }, 'hazard report reviewed');
      return report;
    } catch (e) {
      if (e instanceof ReportStateError) throw new HttpError(409, 'REPORT_STATE_CONFLICT', e.message);
      throw e;
    }
  });
}

import {
  ConditionReportCreateSchema,
  ContributorDecisionSchema,
  EntranceDecisionSchema,
  IdSchema,
  ModerationDecisionSchema,
  NoteContributionCreateSchema,
  OperatorFlagCreateSchema,
  OperatorFlagDecisionSchema,
  PhotoContributionCreateSchema,
  ValidationCreateSchema,
} from '@drayvision/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireOps, resolveAccount } from '../auth.js';
import { ContributionStateError } from '../contributions/model.js';
import { publicView } from '../contributions/service.js';
import type { AppContext } from '../context.js';
import { HttpError } from '../errors.js';
import { parseBody } from './schemas.js';

/**
 * Phase 10 — driver-contributed facility intelligence & moderation.
 *
 * Drivers (account, parked only):
 *   GET  /contributions/photo-policy?facility_id=&lng=&lat=   may a photo be taken here? (no-photo zones)
 *   GET  /contributions/no-photo-zones                        the zone list (each with its source)
 *   GET  /contributor/me                                      NEW / ESTABLISHED / SUSPENDED
 *   POST /contributions/photos                                labelled photo (+ entrance pin) → pipeline → moderation / validation
 *   POST /contributions/notes                                 structured facility note → moderation
 *   POST /facilities/:id/conditions                           entrance blocked / construction / unusual wait (expires)
 *   GET  /contributions/mine                                  my contributions, status + feedback (rejection reasons)
 *   GET  /facilities/:id/contributions/open                   pins / photos I can confirm (ESTABLISHED only)
 *   POST /contributions/:id/validations                       entrance correct / entrance wrong / photo outdated
 *   POST /facilities/:id/entrances/:entranceId/validations    the same, for any facility entrance
 *   GET  /contributions/:id/photo                             the blurred public copy (status-checked)
 * Facility operators (no account):
 *   POST /facilities/:id/operator-flags                       dispute: a flag is not a takedown; review decides
 * Moderators (ops):
 *   GET  /moderation/queue                                    most urgent first, with SLA state
 *   GET  /moderation/contributions/:id
 *   POST /moderation/contributions/:id/decision               approve / reject / edit labels / uphold / retire
 *   POST /moderation/entrances/:facilityId/:entranceId/decision   uphold / retire a disputed entrance
 *   POST /moderation/contributors/:accountId                  NEW / ESTABLISHED / SUSPENDED
 *   GET  /moderation/operator-flags?status=
 *   POST /moderation/operator-flags/:id/decision              uphold (take down) / dismiss
 *   GET  /moderation/log?subject_id=&facility_id=&limit=      every decision, append-only
 *   POST /moderation/maintenance                              run entrance decay + original purge now
 */
export function registerContributionRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { config } = ctx;
  const svc = ctx.contributions;
  const ops = (req: FastifyRequest, what: string) => requireOps(req, config, ctx.env, what);

  /** Moderators viewing a photo must say so (x-ops-token), even in dev / test where ops endpoints are open. */
  const isOpsViewer = (req: FastifyRequest): boolean => {
    if (!req.headers['x-ops-token']) return false;
    try {
      requireOps(req, config, ctx.env, 'Moderator photo access');
      return true;
    } catch {
      return false;
    }
  };

  const requireParked = (body: unknown, what: string): Record<string, unknown> => {
    const raw = (body ?? {}) as Record<string, unknown>;
    if (raw.vehicle_state !== 'PARKED') throw new HttpError(409, 'NOT_PARKED', `${what} can only be added while the truck is parked.`);
    return raw;
  };

  const conflicts = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof ContributionStateError) throw new HttpError(409, 'CONTRIBUTION_STATE_CONFLICT', e.message);
      throw e;
    }
  };

  // ---- drivers ------------------------------------------------------------------------------
  app.get('/contributions/photo-policy', async (req) => {
    const q = parseBody(
      z.object({ facility_id: IdSchema.optional(), lng: z.coerce.number().min(-180).max(180).optional(), lat: z.coerce.number().min(-90).max(90).optional() }),
      req.query,
    );
    const device = q.lng !== undefined && q.lat !== undefined ? { lng: q.lng, lat: q.lat } : null;
    return svc.photoPolicy(q.facility_id ?? null, device);
  });

  app.get('/contributions/no-photo-zones', async () => ({ version: svc.zones.version, zones: svc.zones.zones }));

  app.get('/contributor/me', async (req) => {
    const accountId = resolveAccount(req, config.auth);
    return { contributor: await svc.contributor(accountId), contributions_enabled: svc.rights().allowed, photos_enabled: svc.photosEnabled };
  });

  // Photos arrive as base64 JSON: allow the configured photo size (plus base64 overhead) on this route only.
  const photoBodyLimit = Math.ceil((config.contributions.photo.maxUploadBytes * 4) / 3) + 64 * 1024;
  app.post('/contributions/photos', { bodyLimit: photoBodyLimit }, async (req, reply) => {
    const accountId = resolveAccount(req, config.auth);
    const raw = requireParked(req.body, 'Photos');
    const input = parseBody(PhotoContributionCreateSchema, raw);
    const c = await conflicts(() => svc.submitPhoto(accountId, input, input.taken_at));
    req.log.info({ contribution_id: c.id, facility_id: c.facility_id, status: c.status, faces: c.photo?.redaction.faces, plates: c.photo?.redaction.plates }, 'photo contribution processed');
    return reply.code(201).send(c);
  });

  app.post('/contributions/notes', async (req, reply) => {
    const accountId = resolveAccount(req, config.auth);
    const input = parseBody(NoteContributionCreateSchema, requireParked(req.body, 'Notes'));
    return reply.code(201).send(await svc.submitNote(accountId, input));
  });

  app.post<{ Params: { id: string } }>('/facilities/:id/conditions', async (req, reply) => {
    const accountId = resolveAccount(req, config.auth);
    const input = parseBody(ConditionReportCreateSchema, requireParked(req.body, 'Condition reports'));
    return reply.code(201).send(await svc.reportCondition(accountId, req.params.id, input));
  });

  app.get('/contributions/mine', async (req) => {
    const accountId = resolveAccount(req, config.auth);
    return { contributions: await svc.mine(accountId) };
  });

  app.get<{ Params: { id: string } }>('/facilities/:id/contributions/open', async (req) => {
    const accountId = resolveAccount(req, config.auth);
    return svc.openForValidation(accountId, req.params.id);
  });

  app.post<{ Params: { id: string } }>('/contributions/:id/validations', async (req, reply) => {
    const accountId = resolveAccount(req, config.auth);
    const input = parseBody(ValidationCreateSchema, requireParked(req.body, 'Confirmations'));
    // Another driver's contribution: only its public view (never the contributor's account).
    return reply.code(201).send(publicView(await conflicts(() => svc.validateContribution(accountId, req.params.id, input))));
  });

  app.post<{ Params: { id: string; entranceId: string } }>('/facilities/:id/entrances/:entranceId/validations', async (req, reply) => {
    const accountId = resolveAccount(req, config.auth);
    const input = parseBody(ValidationCreateSchema, requireParked(req.body, 'Confirmations'));
    const { facility, validation } = await conflicts(() => svc.validateEntrance(accountId, req.params.id, req.params.entranceId, input));
    const entrance = facility.truck_entrances.find((e) => e.id === req.params.entranceId) ?? null;
    return reply.code(201).send({ validation, entrance: entrance ? { id: entrance.id, street: entrance.street, under_review: entrance.review !== null } : null });
  });

  app.get<{ Params: { id: string } }>('/contributions/:id/photo', async (req, reply) => {
    const opsViewer = isOpsViewer(req);
    let accountId: string | null = null;
    try {
      accountId = resolveAccount(req, config.auth);
    } catch {
      accountId = null; // public photos need no account
    }
    const c = await svc.store.get(req.params.id);
    const bytes = await svc.photo(req.params.id, { accountId, ops: opsViewer });
    // Approved copies may sit in the device cache briefly; anything else is never cached.
    const publicCopy = c?.status === 'APPROVED' && !opsViewer;
    reply.header('cache-control', publicCopy ? 'private, max-age=300' : 'no-store');
    return reply.type('image/jpeg').send(bytes);
  });

  // ---- facility operators -------------------------------------------------------------------
  app.post<{ Params: { id: string } }>('/facilities/:id/operator-flags', async (req, reply) => {
    const input = parseBody(OperatorFlagCreateSchema, req.body);
    const flag = await svc.flag(req.params.id, input);
    // The contact is personal data: it stays in the flag record, never in logs.
    req.log.info({ operator_flag_id: flag.id, facility_id: flag.facility_id, reason: flag.reason }, 'operator flag received');
    return reply.code(201).send({ id: flag.id, status: flag.status, message: 'Thank you. A reviewer will look at this; a flag doesn’t remove anything by itself, and the decision is logged.' });
  });

  // ---- moderators ---------------------------------------------------------------------------
  app.get('/moderation/queue', async (req) => {
    ops(req, 'The moderation queue');
    const items = await svc.queue();
    return { items, overdue: items.filter((i) => i.overdue).length, sla_hours: config.contributions.moderationSlaHours };
  });

  app.get<{ Params: { id: string } }>('/moderation/contributions/:id', async (req) => {
    ops(req, 'Moderation');
    const c = await svc.store.get(req.params.id);
    if (!c) throw new HttpError(404, 'NOT_FOUND', `Contribution ${req.params.id} not found`);
    return { contribution: c, validations: await svc.store.validationsFor({ kind: 'CONTRIBUTION', id: c.id }), log: await svc.log({ subjectId: c.id }) };
  });

  app.post<{ Params: { id: string } }>('/moderation/contributions/:id/decision', async (req) => {
    ops(req, 'Moderation');
    const decision = parseBody(ModerationDecisionSchema, req.body);
    const c = await conflicts(() => svc.decide(req.params.id, decision));
    req.log.info({ contribution_id: c.id, decision: decision.decision, moderator: decision.moderator }, 'contribution moderated');
    return c;
  });

  app.post<{ Params: { facilityId: string; entranceId: string } }>('/moderation/entrances/:facilityId/:entranceId/decision', async (req) => {
    ops(req, 'Moderation');
    const decision = parseBody(EntranceDecisionSchema, req.body);
    return conflicts(() => svc.decideEntrance(req.params.facilityId, req.params.entranceId, decision));
  });

  app.post<{ Params: { accountId: string } }>('/moderation/contributors/:accountId', async (req) => {
    ops(req, 'Moderation');
    const { accountId } = parseBody(z.object({ accountId: IdSchema }), req.params);
    return svc.setContributorState(accountId, parseBody(ContributorDecisionSchema, req.body));
  });

  app.get('/moderation/operator-flags', async (req) => {
    ops(req, 'Moderation');
    const { status } = parseBody(z.object({ status: z.enum(['OPEN', 'UPHELD', 'DISMISSED']).optional() }), req.query);
    return { flags: await svc.store.flags(status) };
  });

  app.post<{ Params: { id: string } }>('/moderation/operator-flags/:id/decision', async (req) => {
    ops(req, 'Moderation');
    return conflicts(() => svc.decideFlag(req.params.id, parseBody(OperatorFlagDecisionSchema, req.body)));
  });

  app.get('/moderation/log', async (req) => {
    ops(req, 'The moderation log');
    const q = parseBody(z.object({ subject_id: z.string().min(1).optional(), facility_id: IdSchema.optional(), limit: z.coerce.number().int().min(1).max(1000).optional() }), req.query);
    return { entries: await svc.log({ ...(q.subject_id ? { subjectId: q.subject_id } : {}), ...(q.facility_id ? { facilityId: q.facility_id } : {}), ...(q.limit ? { limit: q.limit } : {}) }) };
  });

  app.post('/moderation/maintenance', async (req) => {
    ops(req, 'Contribution maintenance');
    return svc.maintenance();
  });
}

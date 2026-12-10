import {
  SafetyValidationLogSchema,
  type CompleteTruckProfile,
  type LineCoordinates,
  type SafetyReplayResponse,
  type SafetyResult,
  type SafetyValidationLog,
} from '@drayvision/shared';
import { configSchema, type AppConfig } from '../../config/index.js';
import type { AppContext } from '../context.js';
import { HttpError, NotFoundError } from '../errors.js';
import { activate } from './dataset.js';
import { sameDecision, validateRoute } from './validate.js';

export interface ValidateArgs {
  geometry: LineCoordinates;
  profile: CompleteTruckProfile;
  accountId: string;
  routeId: string | null;
  candidateIndex: number | null;
  reason: SafetyValidationLog['reason'];
}

const profileSnapshot = (p: CompleteTruckProfile): SafetyValidationLog['profile'] => ({
  truck_profile_id: p.id,
  truck_profile_version: p.version,
  height_m: p.height_m,
  weight_kg: p.weight_kg,
  length_m: p.length_m,
  width_m: p.width_m,
  axle_count: p.axle_count,
  hazmat: { carrying: p.hazmat.carrying, classes: [...p.hazmat.classes] },
});

/**
 * Validate a route against the served restriction dataset and record the validation. Recording
 * is part of validating: a route whose validation can't be logged (and so can't be replayed)
 * is not served.
 */
export async function validateAndLog(ctx: AppContext, a: ValidateArgs): Promise<SafetyResult> {
  const now = ctx.now();
  const dataset = ctx.data.restrictions.current;
  let result: SafetyResult;
  try {
    result = validateRoute(a.geometry, a.profile, dataset, ctx.config.safety, now, ctx.ids());
  } catch (e) {
    // Phase 13: the top-severity alert in the system. The route is not served (the error propagates).
    void ctx.alerts.raise({
      kind: 'SAFETY_VALIDATION_ERROR',
      key: 'validator',
      summary: `The safety validator failed; no route was served. ${e instanceof Error ? e.message : String(e)}`,
      details: { route_id: a.routeId, restrictions_version: dataset.version, error: e instanceof Error ? e.message : String(e) },
    });
    throw e;
  }
  const entry: SafetyValidationLog = {
    validation_id: result.validation_id,
    route_id: a.routeId,
    candidate_index: a.candidateIndex,
    account_id: a.accountId,
    reason: a.reason,
    validated_at: result.validated_at,
    profile: profileSnapshot(a.profile),
    geometry: a.geometry.map(([x, y]) => [x, y] as [number, number]),
    restrictions_version: dataset.version,
    safety_config: { ...ctx.config.safety },
    result,
  };
  try {
    await ctx.validations.record(entry);
  } catch (e) {
    // A validation that can't be recorded can't be replayed: a validation outage (CRITICAL).
    void ctx.alerts.raise({
      kind: 'SAFETY_VALIDATION_ERROR',
      key: 'validation-log',
      summary: 'Safety validations cannot be recorded (validation outage); no route is served until they can.',
      details: { route_id: a.routeId, error: e instanceof Error ? e.message : String(e) },
    });
    throw new HttpError(503, 'SAFETY_LOG_UNAVAILABLE', 'Route safety checks could not be recorded right now, so no route is offered. Try again shortly.');
  }
  return result;
}

/**
 * Re-run a logged validation against the exact dataset version, truck dimensions, geometry,
 * safety config and clock that judged it, and say whether the decision is the same.
 */
export async function replayValidation(ctx: AppContext, validationId: string): Promise<SafetyReplayResponse> {
  const raw = await ctx.validations.get(validationId);
  if (!raw) throw new NotFoundError(`Validation ${validationId} not found`);
  const entry = SafetyValidationLogSchema.parse(raw);
  const stored = ctx.data.restrictions.get(entry.restrictions_version);
  if (!stored) {
    throw new HttpError(409, 'DATASET_VERSION_UNAVAILABLE', `Restriction dataset ${entry.restrictions_version} is not available on this server, so the validation can't be replayed.`);
  }
  const safety: AppConfig['safety'] = configSchema.shape.safety.parse(entry.safety_config);
  // Re-index with the logged matching config, in case radii changed since.
  const dataset = activate(stored, safety);
  const p = entry.profile;
  const replayed = validateRoute(
    entry.geometry,
    { height_m: p.height_m, weight_kg: p.weight_kg, length_m: p.length_m, width_m: p.width_m, axle_count: p.axle_count, hazmat: p.hazmat },
    dataset,
    safety,
    new Date(entry.validated_at),
    entry.validation_id,
  );
  return {
    validation_id: entry.validation_id,
    route_id: entry.route_id,
    restrictions_version: entry.restrictions_version,
    original: entry.result,
    replayed,
    identical: sameDecision(entry.result, replayed),
  };
}

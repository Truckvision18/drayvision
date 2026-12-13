import { z } from 'zod';
import { IsoDateTimeSchema } from './geo.js';
import { RolloutStatusSchema } from './rollout.js';

const dep = z.enum(['up', 'down', 'not-configured']);

/** Phase 13: the startup sequence, in order. */
export const ReadinessStepNameSchema = z.enum(['CONFIG', 'KEYS', 'DB', 'ROUTING', 'RIGHTS', 'SAFETY']);

export const ReadinessSchema = z.object({
  /** Every step passed: the API serves routes. */
  ready: z.boolean(),
  checked_at: IsoDateTimeSchema.nullable(),
  ready_since: IsoDateTimeSchema.nullable(),
  failed: ReadinessStepNameSchema.nullable(),
  reason: z.string().nullable(),
  steps: z.array(z.object({ step: ReadinessStepNameSchema, status: z.enum(['OK', 'FAILED', 'NOT_CHECKED']), detail: z.string() })),
});
export type Readiness = z.infer<typeof ReadinessSchema>;

export const HealthResponseSchema = z.object({
  /** not_ready: a startup check failed (no routes served); degraded: a dependency is down. */
  status: z.enum(['ok', 'degraded', 'not_ready']),
  ready: z.boolean(),
  service: z.literal('drayvision-api'),
  version: z.string(),
  git_sha: z.string(),
  environment: z.string(),
  data_versions: z.object({
    /** OSM extract date the Valhalla graph was built from, or "not-built". */
    routing_graph: z.string(),
    /** Engine version the graph was built for (data-version.json), or null. */
    routing_engine: z.string().nullable(),
    restrictions: z.string(),
    facilities: z.string(),
    rights_registry: z.string(),
    /** Camera rights registry version(s) loaded (data/cameras). */
    camera_registry: z.string(),
  }),
  dependencies: z.object({ db: dep, cache: dep, routing: dep }),
  /** Phase 13: the startup sequence's last result. */
  readiness: ReadinessSchema,
  /** Phase 13: each traffic feed's last successful poll. */
  feeds: z.array(
    z.object({
      feed_id: z.string(),
      status: z.enum(['OK', 'STALE', 'NEVER', 'DISABLED']),
      last_success_at: IsoDateTimeSchema.nullable(),
      last_attempt_at: IsoDateTimeSchema.nullable(),
    }),
  ),
  /** Phase 13: each authorized camera source's last successful image fetch (IDLE: not asked for lately). */
  camera_sources: z.array(
    z.object({
      source_id: z.string(),
      status: z.enum(['OK', 'STALE', 'IDLE']),
      last_success_at: IsoDateTimeSchema.nullable(),
      last_attempt_at: IsoDateTimeSchema.nullable(),
    }),
  ),
  /**
   * Phase 14: rollout stage, coverage, active safety pull-backs, camera audit. The API always
   * sends it; optional so the app's live-feed check never fails on a server without it.
   */
  rollout: RolloutStatusSchema.optional(),
  /** Phase 13: upstream attempts and failures per metered provider today (UTC). */
  provider_errors: z.record(z.string(), z.object({ requests: z.number().int().nonnegative(), errors: z.number().int().nonnegative(), error_rate: z.number().min(0).max(1).nullable() })),
  time: IsoDateTimeSchema,
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

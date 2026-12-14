import { defaults } from './default.js';
import { dev } from './dev.js';
import { pilot } from './pilot.js';
import { prod } from './prod.js';
import { test } from './test.js';
import { configSchema, ENVIRONMENTS, type AppConfig, type DeepPartial, type Environment } from './types.js';

export * from './types.js';

const overrides: Record<Environment, DeepPartial<AppConfig>> = { dev, pilot, prod, test };

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Deep merge: objects merge recursively, arrays and scalars replace. `undefined` never overrides. */
export function deepMerge<T>(base: T, override: unknown): T {
  if (!isPlainObject(base) || !isPlainObject(override)) {
    return (override === undefined ? base : override) as T;
  }
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(override)) {
    if (v === undefined) continue;
    out[k] = isPlainObject(v) && isPlainObject(out[k]) ? deepMerge(out[k], v) : v;
  }
  return out as T;
}

export function resolveEnvironment(raw: string | undefined): Environment {
  const env = raw ?? 'dev';
  if (!(ENVIRONMENTS as readonly string[]).includes(env)) {
    throw new Error(`DRAYVISION_ENV must be one of ${ENVIRONMENTS.join(', ')} (got "${env}")`);
  }
  return env as Environment;
}

/**
 * Load config for an environment. `extra` lets tests or ops inject further overrides.
 * Throws with every schema problem listed if the merged config is invalid.
 */
export function loadConfig(
  env: Environment = resolveEnvironment(process.env.DRAYVISION_ENV),
  extra: DeepPartial<AppConfig> = {},
  processEnv: NodeJS.ProcessEnv = process.env,
): AppConfig {
  let merged = deepMerge({ ...defaults, environment: env }, overrides[env]);
  merged = deepMerge(merged, extra);
  // Narrow, explicit env-var overrides for deployment plumbing only (not tunables).
  if (processEnv.PORT) merged = deepMerge(merged, { server: { port: Number(processEnv.PORT) } });
  if (processEnv.PUBLIC_BASE_URL) merged = deepMerge(merged, { server: { publicBaseUrl: processEnv.PUBLIC_BASE_URL } });
  // Tile source / delivery flags: flip per deployment without a code change or app release.
  if (processEnv.TILE_SOURCE) merged = deepMerge(merged, { tiles: { source: processEnv.TILE_SOURCE } });
  if (processEnv.TILE_DELIVERY) merged = deepMerge(merged, { tiles: { delivery: processEnv.TILE_DELIVERY } });
  if (processEnv.GOOGLE_STREETVIEW_PROXY_APPROVAL_REF) merged = deepMerge(merged, { imagery: { google: { proxyApprovalRef: processEnv.GOOGLE_STREETVIEW_PROXY_APPROVAL_REF } } });
  if (processEnv.MAPTILER_PROXY_APPROVAL_REF) merged = deepMerge(merged, { tiles: { maptiler: { proxyApprovalRef: processEnv.MAPTILER_PROXY_APPROVAL_REF } } });
  const parsed = configSchema.safeParse(merged);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid DrayVision config for env "${env}":\n${issues}`);
  }
  // Phase 13: a free app with metered providers never runs live without a spending guard rail.
  if ((env === 'pilot' || env === 'prod') && parsed.data.budgets.monthlyUsd.total === null) {
    throw new Error(
      `Invalid DrayVision config for env "${env}":\n  - budgets.monthlyUsd.total: ${env} needs its own monthly budget (set it from the pilot's metered actuals; see docs/COSTS.md)`,
    );
  }
  const rolloutProblem = rolloutConfigProblem(parsed.data);
  if (rolloutProblem) throw new Error(`Invalid DrayVision config for env "${env}":\n  - ${rolloutProblem}`);
  return parsed.data;
}

/**
 * Phase 14: a live environment never skips the rollout rules. Pilot / prod must check coverage and
 * camera audits, and every stage past the closed beta needs its approval (and the ones before it)
 * recorded with evidence. Returns the problem, or null.
 */
export function rolloutConfigProblem(config: AppConfig): string | null {
  if (config.environment !== 'pilot' && config.environment !== 'prod') return null;
  const r = config.rollout;
  if (!r.requireCoverage) return 'rollout.requireCoverage: must be true in pilot / prod (turn-by-turn only inside verified coverage)';
  if (!r.requireCameraAudit) return 'rollout.requireCameraAudit: must be true in pilot / prod (cameras limited to audited authorized feeds)';
  const later = ['PILOT', 'FEATURE_EXPANSION', 'NATIONAL'] as const;
  for (const s of later.slice(0, later.indexOf(r.stage as (typeof later)[number]) + 1)) {
    if (!r.stageApprovals[s]) {
      return `rollout.stageApprovals.${s}: stage ${r.stage} needs the ${s} approval recorded (approvedAt, approvedBy, evidenceRef) — see docs/GO_LIVE.md`;
    }
  }
  return null;
}

/** Returns the names of required env vars that are missing or blank. */
export function missingRequiredEnv(config: AppConfig, processEnv: NodeJS.ProcessEnv = process.env): string[] {
  const required = new Set(config.requiredEnv);
  // Keys the configured tile source / delivery mode needs.
  if (config.tiles.source === 'maptiler') required.add(config.tiles.delivery === 'proxy' ? 'MAPTILER_KEY' : 'MAPTILER_CLIENT_KEY');
  if (config.tiles.source === 'self-hosted') required.add('SELF_HOSTED_TILES_URL');
  return [...required].filter((k) => !processEnv[k] || processEnv[k]?.trim() === '');
}

/**
 * Phase 13: keys must belong to this environment. Pilot and prod each have their own env file with
 * their own provider keys, and it says so (DRAYVISION_KEYS_ENV). Returns a problem, or null.
 */
export function keysEnvironmentProblem(config: AppConfig, processEnv: NodeJS.ProcessEnv = process.env): string | null {
  if (!config.requiredEnv.includes('DRAYVISION_KEYS_ENV')) return null;
  const keysEnv = processEnv.DRAYVISION_KEYS_ENV?.trim();
  if (!keysEnv) return null; // reported as a missing required variable
  return keysEnv === config.environment
    ? null
    : `DRAYVISION_KEYS_ENV is "${keysEnv}" but DRAYVISION_ENV is "${config.environment}": these keys belong to another environment. Each environment has its own keys and budget.`;
}

import { IdSchema } from '@drayvision/shared';
import type { FastifyRequest } from 'fastify';
import type { AppConfig } from '../config/index.js';
import { HttpError } from './errors.js';

/**
 * Resolve the account a request acts for. Profiles (and everything keyed off them) are
 * per account.
 *
 * - dev-header (dev / test only): the `x-account-id` header names the account.
 * - token (pilot / prod): real sign-in is not built yet, so account-scoped calls fail closed
 *   with 501 rather than trusting a header anyone could set.
 */
export function resolveAccount(req: FastifyRequest, auth: AppConfig['auth']): string {
  if (auth.mode === 'token') {
    throw new HttpError(501, 'NOT_IMPLEMENTED', 'Account sign-in is not built yet; account-scoped endpoints are disabled in this environment.');
  }
  const raw = req.headers['x-account-id'];
  const parsed = IdSchema.safeParse(Array.isArray(raw) ? raw[0] : raw);
  if (!parsed.success) throw new HttpError(401, 'UNAUTHENTICATED', 'Missing x-account-id header (dev auth).');
  return parsed.data;
}

/**
 * Ops-only endpoints (usage across devices, the safety validation log and replay, the hazard
 * report review queue). Outside dev / test they require OPS_TOKEN via `x-ops-token`; with no
 * OPS_TOKEN configured they are disabled.
 */
export function requireOps(req: FastifyRequest, config: AppConfig, env: NodeJS.ProcessEnv, what: string): void {
  if (config.environment === 'dev' || config.environment === 'test') return;
  const token = env.OPS_TOKEN;
  if (!token) throw new HttpError(403, 'UNAUTHENTICATED', `${what} is disabled: set OPS_TOKEN.`);
  if (req.headers['x-ops-token'] !== token) throw new HttpError(401, 'UNAUTHENTICATED', 'x-ops-token required');
}

/**
 * The advertiser a dashboard request acts for (Phase 12). An advertiser sees only their own
 * aggregate numbers.
 *
 * - dev-header (dev / test only): the `x-advertiser-id` header names the advertiser.
 * - token (pilot / prod): advertiser sign-in is not built yet, so the dashboard fails closed with
 *   501 rather than trusting a header anyone could set.
 */
export function resolveAdvertiser(req: FastifyRequest, auth: AppConfig['auth']): string {
  if (auth.mode === 'token') {
    throw new HttpError(501, 'NOT_IMPLEMENTED', 'Advertiser sign-in is not built yet; the advertiser dashboard is disabled in this environment.');
  }
  const raw = req.headers['x-advertiser-id'];
  const parsed = IdSchema.safeParse(Array.isArray(raw) ? raw[0] : raw);
  if (!parsed.success) throw new HttpError(401, 'UNAUTHENTICATED', 'Missing x-advertiser-id header (dev auth).');
  return parsed.data;
}

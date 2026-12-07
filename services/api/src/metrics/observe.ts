import type { FastifyRequest } from 'fastify';
import type { MetricsService } from './service.js';

/** Route groups that aren't a driver using the app: health, ops, advertisers, moderation. */
const NOT_DRIVER_ACTIVITY = new Set(['health', 'meter', 'metrics', 'advertising', 'advertiser', 'review', 'moderation']);

/** The app's install id (x-device-id). Requests without one aren't counted as a driver. */
export function deviceIdOf(req: FastifyRequest): string | null {
  const raw = req.headers['x-device-id'];
  const v = Array.isArray(raw) ? raw[0] : raw;
  return typeof v === 'string' && v.length > 0 && v.length <= 128 ? v : null;
}

/**
 * Called once per response, after it has been sent (Fastify `onResponse`): feeds monthly active
 * drivers and route sessions. It reads the request, never the response body, and changes nothing
 * a driver sees — routing, safety and estimates don't know it exists.
 */
export async function observeResponse(metrics: Pick<MetricsService, 'activity' | 'routeSession'>, req: FastifyRequest, statusCode: number): Promise<void> {
  if (statusCode >= 400) return;
  if (req.headers['x-ops-token'] !== undefined) return;
  const path = req.url.split('?')[0] ?? '';
  const group = path.split('/')[1] ?? '';
  if (NOT_DRIVER_ACTIVITY.has(group)) return;
  const jobs: Promise<void>[] = [];
  const device = deviceIdOf(req);
  if (device) jobs.push(metrics.activity(device));
  if (req.method === 'POST' && path === '/route' && (req.body as { reason?: unknown } | undefined)?.reason !== 'reroute') jobs.push(metrics.routeSession());
  await Promise.all(jobs);
}

import { randomUUID } from 'node:crypto';
import Fastify, { LogController, type FastifyInstance, type FastifyServerOptions, type RouteOptions } from 'fastify';
import { RateLimiter } from './cache/rateLimit.js';
import type { AppContext } from './context.js';
import { HttpError } from './errors.js';
import { observeResponse } from './metrics/observe.js';
import { acceptRequestId, requestSerializer, ScrubbingStream, secretValues } from './ops/log.js';
import { registerRoutes } from './routes/index.js';

/** Phase 13: served even when the API isn't ready (so ops can see why). */
export function openWhileNotReady(path: string): boolean {
  return path === '/health' || path === '/ready' || path === '/meter' || path.startsWith('/ops/');
}

/** Phase 13: endpoints that produce or judge a route — never served against unknown data versions. */
export function routeProducing(method: string, path: string): boolean {
  return method === 'POST' && (path === '/route' || path === '/safety/validate');
}

/**
 * Fastify logger options (Phase 13): JSON lines through the scrubbing stream (no key, no driver
 * location), keyed by request id; requests are logged as method + path + route, never IP / headers.
 */
function loggerOptions(ctx: AppContext, logger: boolean | { stream: { write(s: string): unknown } } | undefined): NonNullable<FastifyServerOptions['logger']> {
  if (!logger) return false;
  const target = logger === true ? process.stdout : logger.stream;
  return {
    level: 'info',
    stream: new ScrubbingStream(target, secretValues(ctx.env)),
    serializers: {
      req: requestSerializer,
      res: (reply: { statusCode: number }) => ({ statusCode: reply.statusCode }),
    },
  } as NonNullable<FastifyServerOptions['logger']>;
}

/** Map a URL to its rate-limit group (keys of config.rateLimits.perDevice). */
function limitGroup(url: string): keyof AppContext['config']['rateLimits']['perDevice'] {
  const seg = url.split('?')[0]?.split('/')[1] ?? '';
  switch (seg) {
    case 'route':
    case 'tolls':
    case 'traffic':
    case 'cameras':
    case 'facilities':
    case 'tiles':
      return seg;
    case 'ports':
    case 'sponsored':
    case 'services':
    case 'destinations':
      return 'facilities';
    case 'imagery':
      return 'cameras';
    case 'profiles':
    case 'safety':
    case 'analytics':
    case 'usage':
      return 'default';
    case 'restrictions':
      return 'facilities';
    case 'hazard-reports':
    case 'review':
    case 'contributions':
    case 'contributor':
    case 'moderation':
    case 'port-tracking':
    case 'advertising':
    case 'advertiser':
    case 'metrics':
      return 'default';
    default:
      return 'default';
  }
}

/**
 * `onRoute` sees every route as it is registered (tests enumerate the API surface with it).
 * `logger`: true = scrubbed JSON to stdout; `{ stream }` = scrubbed JSON to that stream (tests).
 */
export function buildApp(
  ctx: AppContext,
  opts: { logger?: boolean | { stream: { write(s: string): unknown } }; onRoute?: (route: RouteOptions) => void } = {},
): FastifyInstance {
  const { config } = ctx;
  const app = Fastify({
    logger: loggerOptions(ctx, opts.logger),
    bodyLimit: config.server.bodyLimitBytes,
    requestTimeout: config.server.requestTimeoutMs,
    trustProxy: true,
    // Every log line of a request carries its request id; a sane client-sent x-request-id is kept.
    genReqId: (req) => acceptRequestId(req.headers['x-request-id']) ?? randomUUID(),
    // Fastify 5.12: the request-id log label is set on the log controller (the top-level option is deprecated, FSTDEP024).
    logController: new LogController({ requestIdLogLabel: 'request_id' }),
  });

  if (opts.onRoute) app.addHook('onRoute', opts.onRoute);

  app.addHook('onRequest', async (req, reply) => {
    reply.header('x-request-id', req.id);
  });

  // Phase 13 readiness gate. Before the startup sequence has passed, nothing but health / ready /
  // ops is served (dev: only route planning / validation waits). After a later failure, no route
  // is produced or validated until it recovers.
  app.addHook('onRequest', async (req, reply) => {
    if (ctx.readiness.isReady()) return;
    const path = req.url.split('?')[0] ?? '';
    if (openWhileNotReady(path)) return;
    const holdAll = !ctx.readiness.hasBeenReady() && config.ops.readiness.holdAllUntilReady;
    if (!holdAll && !routeProducing(req.method, path)) return;
    return reply
      .code(503)
      .header('retry-after', String(config.ops.readiness.checkIntervalSeconds))
      .send({
        error: 'NOT_READY',
        message: ctx.readiness.hasBeenReady()
          ? 'Route planning is paused while DrayVision re-checks its routing and safety data. Try again shortly.'
          : 'DrayVision is starting up. Try again shortly.',
      });
  });

  const limiter = new RateLimiter(config.rateLimits.windowSeconds);
  app.addHook('onRequest', async (req, reply) => {
    if (req.url === '/health' || req.url === '/ready') return;
    const group = limitGroup(req.url);
    const device = (req.headers['x-device-id'] as string | undefined) ?? req.ip;
    if (!limiter.take(`${group}:${device}`, config.rateLimits.perDevice[group])) {
      return reply.code(429).send({ error: 'RATE_LIMITED', message: `Too many ${group} requests; slow down.` });
    }
  });

  // Phase 12 metrics: after each response is sent (never delaying or changing it), count the
  // phone as active today and count route sessions. A metrics failure is logged, nothing more.
  app.addHook('onResponse', async (req, reply) => {
    await observeResponse(ctx.metrics, req, reply.statusCode).catch((err: unknown) => req.log.warn({ err }, 'metrics: could not record activity'));
  });

  // Every error leaves as the shared ApiError payload: { error: CODE, message, ...extra }.
  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    const status = err instanceof HttpError ? err.statusCode : err.statusCode !== undefined && err.statusCode >= 400 && err.statusCode < 500 ? err.statusCode : 500;
    // Phase 13: a server-side failure in the port aggregate pipeline (trip → anonymous wait) alerts.
    const path = req.url.split('?')[0] ?? '';
    if (status >= 500 && status !== 501 && status !== 503 && (path.startsWith('/port-tracking') || path.startsWith('/ports/'))) {
      void ctx.alerts.raise({ kind: 'PORT_PIPELINE_FAILURE', key: req.routeOptions.url ?? path, summary: `Port pipeline request failed: ${req.method} ${req.routeOptions.url ?? path} → ${status}`, details: { route: req.routeOptions.url ?? null, status, error: err.message } });
    }
    if (err instanceof HttpError) {
      if (err.statusCode >= 500 && err.statusCode !== 501) req.log.error(err);
      return reply.code(err.statusCode).send(err.toBody());
    }
    // Fastify's own client errors (malformed JSON, body too large, wrong content type).
    if (err.statusCode !== undefined && err.statusCode >= 400 && err.statusCode < 500) {
      return reply.code(err.statusCode).send({ error: 'BAD_REQUEST', message: err.message });
    }
    req.log.error(err);
    return reply.code(500).send({ error: 'INTERNAL', message: 'internal error' });
  });
  app.setNotFoundHandler((req, reply) => reply.code(404).send({ error: 'NOT_FOUND', message: `No route ${req.method} ${req.url.split('?')[0]}` }));

  registerRoutes(app, ctx);
  return app;
}

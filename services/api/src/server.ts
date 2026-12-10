import Fastify from 'fastify';
import { keysEnvironmentProblem, loadConfig, missingRequiredEnv, type AppConfig } from '../config/index.js';
import { buildApp } from './app.js';
import { createContext } from './bootstrap.js';
import { Alerter, MemoryAlertStore } from './ops/alerts.js';
import { jsonLogger, ScrubbingStream, secretValues, type OpsLogger } from './ops/log.js';
import { READINESS_ORDER, type ReadinessStepName } from './ops/readiness.js';
import { nodeFetcher, TrafficPoller } from './providers/traffic/poller.js';

/**
 * The API process. Startup sequence, every start, no exceptions (Phase 13):
 *
 *   load config → verify keys → DB → routing engine + known extract version → rights → safety → serve
 *
 * The HTTP server listens from the start so /health and /ready can say what's wrong, but nothing
 * else is served until every step has passed (see Readiness). If the config or keys themselves
 * fail, a minimal server reports not-ready (and alerts) instead of crash-looping.
 */
async function main(): Promise<void> {
  const env = process.env;
  const log = jsonLogger({ service: 'api', env });

  let config: AppConfig;
  try {
    config = loadConfig();
  } catch (e) {
    return serveNotReady('CONFIG', e instanceof Error ? e.message : String(e), env, log, null);
  }
  const missing = missingRequiredEnv(config, env);
  const wrongKeys = keysEnvironmentProblem(config, env);
  if (missing.length > 0 || wrongKeys) {
    return serveNotReady('KEYS', missing.length > 0 ? `missing required environment variables: ${missing.join(', ')}` : wrongKeys!, env, log, config);
  }

  let ctx: ReturnType<typeof createContext>;
  try {
    ctx = createContext(config, env, { log, service: 'api' });
  } catch (e) {
    // Invalid data or registry files (restrictions, facilities, cameras, places…): not servable.
    return serveNotReady('CONFIG', e instanceof Error ? e.message : String(e), env, log, config);
  }
  const app = buildApp(ctx, { logger: true });
  // Dev: poll traffic feeds in-process. Pilot/prod run `npm run worker` (one process) instead.
  const poller = ctx.config.traffic.pollInProcess
    ? new TrafficPoller({ config: ctx.config, cache: ctx.cache, meter: ctx.meter, env: ctx.env, fetcher: nodeFetcher, now: () => new Date(), log: (m, x) => app.log.warn(x ?? {}, m) })
    : null;
  const close = async (): Promise<void> => {
    poller?.stop();
    ctx.readiness.stop();
    await app.close();
    await ctx.meter.close().catch(() => undefined); // write this process's last metered calls
    await ctx.mapUsage.close(); // flush buffered usage before the pool closes
    await Promise.allSettled([ctx.cache.close(), ctx.repo.close()]);
    process.exit(0);
  };
  process.on('SIGTERM', () => void close());
  process.on('SIGINT', () => void close());

  await app.listen({ host: ctx.config.server.host, port: ctx.config.server.port });
  // The startup sequence, then re-checked every interval (not ready ⇒ no routes).
  const first = await ctx.readiness.check();
  app.log.info({ ready: first.ready, failed: first.failed, steps: first.steps }, first.ready ? 'startup sequence passed: serving' : `startup sequence failed at ${first.failed}: not serving routes`);
  ctx.readiness.start(ctx.config.ops.readiness.checkIntervalSeconds);
  ctx.meter.start(ctx.config.ops.meter.syncIntervalSeconds);
  poller?.start();
}

/**
 * Config or keys failed: listen anyway and say so. /health and /ready answer 503 with the failed
 * step; everything else is 503 NOT_READY. An alert goes out (log + webhook when configured).
 */
async function serveNotReady(step: ReadinessStepName, detail: string, env: NodeJS.ProcessEnv, log: OpsLogger, config: AppConfig | null): Promise<void> {
  const environment = config?.environment ?? env.DRAYVISION_ENV ?? 'unknown';
  const alerts = new Alerter({
    store: new MemoryAlertStore(),
    log,
    environment,
    webhookUrl: env.ALERT_WEBHOOK_URL?.trim() || null,
    webhookTimeoutMs: config?.ops.alerts.webhookTimeoutMs ?? 5_000,
    repeatAfterMinutes: config?.ops.alerts.repeatAfterMinutes ?? 60,
    secrets: secretValues(env),
  });
  await alerts.raise({ kind: 'NOT_READY', key: `startup:${step}`, summary: `API not ready (${step}: ${detail}); no routes are served until it is fixed and restarted.`, details: { failed: step, reason: detail } });
  const steps = READINESS_ORDER.map((s, i) => ({
    step: s,
    status: s === step ? 'FAILED' : i < READINESS_ORDER.indexOf(step) ? 'OK' : 'NOT_CHECKED',
    detail: s === step ? detail : i < READINESS_ORDER.indexOf(step) ? 'passed' : `not checked: ${step} failed`,
  }));
  const app = Fastify({ logger: { level: 'info', stream: new ScrubbingStream(process.stdout, secretValues(env)) } });
  const body = { error: 'NOT_READY', message: 'DrayVision is not ready.', ready: false, environment, readiness: { ready: false, failed: step, reason: `${step}: ${detail}`, steps } };
  app.get('/health', async (_req, reply) => reply.code(503).send(body));
  app.get('/ready', async (_req, reply) => reply.code(503).send({ ready: false, failed: step, reason: `${step}: ${detail}` }));
  app.setNotFoundHandler((_req, reply) => reply.code(503).send({ error: 'NOT_READY', message: 'DrayVision is not ready.' }));
  process.on('SIGTERM', () => void app.close().then(() => process.exit(0)));
  process.on('SIGINT', () => void app.close().then(() => process.exit(0)));
  await app.listen({ host: config?.server.host ?? '0.0.0.0', port: config?.server.port ?? Number(env.PORT ?? 8080) });
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});

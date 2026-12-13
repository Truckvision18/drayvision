import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { loadConfig, missingRequiredEnv, type AppConfig } from '../config/index.js';
import { MemoryCache, type Cache } from './cache/cache.js';
import { Meter } from './cache/meter.js';
import { MemoryMeterStore, PgMeterStore } from './cache/meterStore.js';
import { RedisCache } from './cache/redis.js';
import type { AppContext } from './context.js';
import { loadData } from './data.js';
import pg from 'pg';
import { PgRepository } from './db/pg.js';
import { PgProfileRepository } from './profiles/pg.js';
import { MemoryProfileRepository } from './profiles/repo.js';
import { MemoryRepository } from './db/repo.js';
import { MemoryValidationLog, PgValidationLog } from './safety/log.js';
import { MemoryHazardReports, PgHazardReports } from './reports/repo.js';
import { TrafficService } from './providers/traffic/service.js';
import { CameraService } from './providers/cameras/service.js';
import { nodeImageFetcher } from './providers/cameras/adapters/http-still.js';
import { loadCameraRegistry } from './rights/cameras.js';
import { fromRoot } from './paths.js';
import { createProviders } from './providers/index.js';
import { createTileUpstream } from './tiles/service.js';
import { MemoryMapUsage, PgMapUsage } from './tiles/usage.js';
import { FileImageStore, MemoryImageStore } from './contributions/images.js';
import { createDetector, PhotoPipeline } from './contributions/pipeline.js';
import { ContributionService } from './contributions/service.js';
import { MemoryContributionStore, PgContributionStore } from './contributions/store.js';
import { NoPhotoZones } from './contributions/zones.js';
import { TerminalDirectory } from './ports/directory.js';
import { PortService } from './ports/service.js';
import { createTerminalStatusProvider } from './ports/status.js';
import { MemoryPortStore, PgPortStore } from './ports/store.js';
import { ServicePlaces } from './sponsored/places.js';
import { SponsoredService } from './sponsored/service.js';
import { MemorySponsoredStore, PgSponsoredStore } from './sponsored/store.js';
import { DEV_METRICS_PSEUDONYM_KEY, MetricsService } from './metrics/service.js';
import { MemoryMetricsStore, PgMetricsStore } from './metrics/store.js';
import { Alerter, budgetAlert, MemoryAlertStore, PgAlertStore } from './ops/alerts.js';
import { type OpsLogger, jsonLogger, secretValues } from './ops/log.js';
import { contextChecks, Readiness } from './ops/readiness.js';
import { rolloutAlert, rolloutRefs } from './rollout/refs.js';
import { RolloutService } from './rollout/service.js';
import { MemoryOpsStore, PgOpsStore } from './ops/store.js';

export class MissingEnvError extends Error {
  constructor(readonly missing: string[], env: string) {
    super(
      `Missing required environment variables for DRAYVISION_ENV=${env}:\n` +
        missing.map((m) => `  - ${m}`).join('\n') +
        '\nSet them in .env (see infra/.env.example).',
    );
  }
}

function readVersion(): string {
  try {
    return (JSON.parse(readFileSync(fromRoot('services/api/package.json'), 'utf8')) as { version: string }).version;
  } catch {
    return 'unknown';
  }
}

/**
 * Build the real runtime context from config + environment. Fails fast on missing keys (the
 * server then reports not-ready instead of serving: see server.ts). Readiness is NOT checked here:
 * the caller runs `ctx.readiness.check()` / `.start()` (the startup sequence) before serving.
 */
export function createContext(
  config: AppConfig = loadConfig(),
  env: NodeJS.ProcessEnv = process.env,
  opts: { log?: OpsLogger; service?: string } = {},
): AppContext {
  const missing = missingRequiredEnv(config, env);
  if (missing.length > 0) throw new MissingEnvError(missing, config.environment);

  const data = loadData(config);
  if (config.safety.requireRestrictionData && data.restrictions.current.records.length === 0) {
    throw new Error(`No restriction records loaded (dataset ${data.restrictions.current.version}): DrayVision will not validate routes against an empty dataset in ${config.environment}.`);
  }
  const useRedis = config.cache.backend === 'redis' && !!env.REDIS_URL;
  const cache: Cache = useRedis ? new RedisCache(env.REDIS_URL!, config.cache.keyPrefix) : new MemoryCache(config.cache.memoryMaxEntries);
  const pool = env.DATABASE_URL ? new pg.Pool({ connectionString: env.DATABASE_URL, max: 10 }) : null;
  pool?.on('error', () => undefined);
  const repo = pool ? new PgRepository(pool) : new MemoryRepository(data.facilities);
  // Without a database, profiles live in memory and vanish on restart — fine for dev only.
  const profiles = pool ? new PgProfileRepository(pool) : new MemoryProfileRepository();
  // An invalid camera registry (or a mock camera outside dev/test) stops the boot.
  const cameraRegistry = loadCameraRegistry(config.cameras.registryFiles, { environment: config.environment, minRefreshIntervalSeconds: config.cameras.minRefreshIntervalSeconds });
  // Phase 13: one meter for the whole deployment (Postgres), synced by every process.
  const meter = new Meter(config.budgets, { store: pool ? new PgMeterStore(pool) : new MemoryMeterStore() });
  const now = () => new Date();
  // Phase 14: invalid rollout files (data/rollout) stop the boot; once running, a file that turns
  // invalid pauses turn-by-turn everywhere and alerts (wired to the alerter below).
  let onRolloutProblem: (problem: string) => void = () => undefined;
  const rollout = new RolloutService({ config, refs: rolloutRefs(config, data), now, onProblem: (p) => onRolloutProblem(p) });
  const traffic = new TrafficService(cache, config, now);
  const contributions = new ContributionService({
    config,
    repo,
    store: pool ? new PgContributionStore(pool) : new MemoryContributionStore(),
    images: config.contributions.storage.backend === 'file' ? new FileImageStore(config.contributions.storage.dir) : new MemoryImageStore(),
    pipeline: new PhotoPipeline(config.contributions.photo, createDetector(config.contributions.redaction.detector, config.environment)),
    zones: NoPhotoZones.load(config.contributions.noPhotoZoneFiles),
    now,
  });
  const cameras = new CameraService({ config, registry: cameraRegistry, cache, meter, traffic, fetchImage: nodeImageFetcher, now, rollout });
  // An invalid terminal directory, or the mock status feed outside dev/test, stops the boot.
  const ports = new PortService({
    config,
    repo,
    store: pool ? new PgPortStore(pool) : new MemoryPortStore(),
    directory: TerminalDirectory.load(config.ports.directoryFiles),
    cameras,
    status: createTerminalStatusProvider(config),
    cache,
    now,
  });
  // Phase 12. Pilot / prod can't boot without METRICS_PSEUDONYM_KEY (requiredEnv); only dev / test
  // fall back to a fixed key. An invalid service place file stops the boot.
  const pseudonymKey = env.METRICS_PSEUDONYM_KEY || (config.environment === 'dev' || config.environment === 'test' ? DEV_METRICS_PSEUDONYM_KEY : null);
  if (!pseudonymKey) throw new MissingEnvError(['METRICS_PSEUDONYM_KEY'], config.environment);
  const sponsoredStore = pool ? new PgSponsoredStore(pool) : new MemorySponsoredStore();
  const metrics = new MetricsService({ config, store: pool ? new PgMetricsStore(pool) : new MemoryMetricsStore(), events: sponsoredStore, cache, pseudonymKey, now });
  const sponsored = new SponsoredService({
    config,
    repo,
    store: sponsoredStore,
    places: ServicePlaces.load(config.sponsored.directory.placeFiles),
    cache,
    measuredSince: () => metrics.measuredSince(),
    now,
  });

  // Phase 13: alerts are logged (scrubbed) and POSTed to ALERT_WEBHOOK_URL; budget thresholds,
  // degradation steps and hard stops from the shared meter become alerts.
  const log = opts.log ?? jsonLogger({ service: opts.service ?? 'api', env });
  const alerts = new Alerter({
    store: pool ? new PgAlertStore(pool) : new MemoryAlertStore(),
    log,
    environment: config.environment,
    webhookUrl: env.ALERT_WEBHOOK_URL?.trim() || null,
    webhookTimeoutMs: config.ops.alerts.webhookTimeoutMs,
    repeatAfterMinutes: config.ops.alerts.repeatAfterMinutes,
    secrets: secretValues(env),
  });
  meter.onEvent((e) => void alerts.raise(budgetAlert(e)));
  onRolloutProblem = (p) => void alerts.raise(rolloutAlert(p));

  const ctx: AppContext = {
    config,
    providers: createProviders(config, env, { routingGraphVersion: data.routingGraphVersion, routingEngineVersion: data.routingEngineVersion }),
    cache,
    meter,
    repo,
    profiles,
    tiles: createTileUpstream(config, env),
    mapUsage: pool ? new PgMapUsage(pool, config.analytics.flushIntervalSeconds) : new MemoryMapUsage(),
    validations: pool ? new PgValidationLog(pool) : new MemoryValidationLog(),
    hazardReports: pool ? new PgHazardReports(pool) : new MemoryHazardReports(),
    traffic,
    cameras,
    contributions,
    ports,
    sponsored,
    metrics,
    rollout,
    // Replaced just below: the checks need the finished context.
    readiness: undefined as unknown as Readiness,
    alerts,
    ops: pool ? new PgOpsStore(pool) : new MemoryOpsStore(),
    env,
    data,
    build: { version: readVersion(), gitSha: env.GIT_SHA ?? 'dev' },
    external: { db: !!env.DATABASE_URL, cache: useRedis },
    now,
    ids: randomUUID,
  };
  ctx.readiness = new Readiness({ checks: contextChecks(ctx), alerter: alerts, now, startupGraceSeconds: config.ops.readiness.startupGraceSeconds });
  return ctx;
}

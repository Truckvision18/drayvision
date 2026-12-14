import { randomUUID } from 'node:crypto';
import type { CompleteTruckProfile, EngineRoute, Facility, Hazard, HazardInput, TruckProfile, TruckProfileCreate, WaitTimeObservation } from '@drayvision/shared';
import { vi } from 'vitest';
import { HazardSchema } from '@drayvision/shared';
import type { FastifyInstance } from 'fastify';
import { deepMerge, loadConfig, type AppConfig, type DeepPartial } from '../config/index.js';
import { buildApp } from '../src/app.js';
import { MemoryCache } from '../src/cache/cache.js';
import { Meter } from '../src/cache/meter.js';
import type { AppContext } from '../src/context.js';
import { MemoryRepository } from '../src/db/repo.js';
import { MemoryHazardReports } from '../src/reports/repo.js';
import { datasetOf, RestrictionDatasets } from '../src/safety/dataset.js';
import { MemoryValidationLog } from '../src/safety/log.js';
import { TrafficService } from '../src/providers/traffic/service.js';
import { CameraService } from '../src/providers/cameras/service.js';
import type { ImageFetcher } from '../src/providers/cameras/types.js';
import { loadCameraRegistry, PRODUCTION_CAMERA_REGISTRY_FILES } from '../src/rights/cameras.js';
import { MemoryProfileRepository } from '../src/profiles/repo.js';
import { mockProviders, type Providers } from '../src/providers/index.js';
import { mockRouting } from '../src/providers/mock.js';
import type { RoutingProvider } from '../src/providers/types.js';
import { mockTileUpstream, type TileUpstream } from '../src/tiles/upstream.js';
import { MemoryMapUsage } from '../src/tiles/usage.js';
import { MemoryImageStore } from '../src/contributions/images.js';
import { FixtureDetector, PhotoPipeline, type RedactionDetector } from '../src/contributions/pipeline.js';
import { ContributionService } from '../src/contributions/service.js';
import { MemoryContributionStore } from '../src/contributions/store.js';
import { NoPhotoZones } from '../src/contributions/zones.js';
import { TerminalDirectory } from '../src/ports/directory.js';
import { PortService } from '../src/ports/service.js';
import { createTerminalStatusProvider, noTerminalStatus } from '../src/ports/status.js';
import { MemoryPortStore } from '../src/ports/store.js';
import { ServicePlaces } from '../src/sponsored/places.js';
import { SponsoredService } from '../src/sponsored/service.js';
import { MemorySponsoredStore } from '../src/sponsored/store.js';
import { DEV_METRICS_PSEUDONYM_KEY, MetricsService } from '../src/metrics/service.js';
import { MemoryMetricsStore } from '../src/metrics/store.js';
import { Alerter, budgetAlert, MemoryAlertStore } from '../src/ops/alerts.js';
import type { OpsLogger } from '../src/ops/log.js';
import { rolloutAlert, rolloutRefs } from '../src/rollout/refs.js';
import { RolloutService, type RolloutFiles } from '../src/rollout/service.js';
import { contextChecks, Readiness } from '../src/ops/readiness.js';
import { MemoryOpsStore } from '../src/ops/store.js';

/**
 * Phase 13: prod has no budget until one is set from the pilot's actuals, and refuses to load
 * without one. Tests that load the prod config give it this stand-in.
 */
export const PROD_BUDGET: DeepPartial<AppConfig> = { budgets: { monthlyUsd: { total: 2_500 } } };

export const ACCOUNT = 'acct-test-1';
export const OTHER_ACCOUNT = 'acct-test-2';
export const auth = (account = ACCOUNT): Record<string, string> => ({ 'x-account-id': account });

/** A complete 40' container rig (13'6", 80,000 lb). */
export const completeInput: TruckProfileCreate = {
  name: "40' box on chassis",
  height_m: 4.11,
  weight_kg: 36_000,
  length_m: 21.0,
  width_m: 2.59,
  axle_count: 5,
  hazmat: { carrying: false, classes: [] },
  transponders: [{ network: 'E_ZPASS', label: null }],
  home_terminal: null,
};

/** A fully-formed CompleteTruckProfile for pure unit tests (no API round-trip). */
export const rig: CompleteTruckProfile = {
  id: 'rig-1',
  account_id: ACCOUNT,
  version: 1,
  name: "40' box on chassis",
  height_m: 4.11,
  weight_kg: 36_000,
  length_m: 21.0,
  width_m: 2.59,
  axle_count: 5,
  hazmat: { carrying: false, classes: [] },
  transponders: [],
  home_terminal: null,
  is_default: true,
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
};

export const source = {
  kind: 'OFFICIAL' as const,
  name: 'test fixture',
  dataset_version: 'fx-1',
  retrieved_at: '2026-01-01T00:00:00Z',
  rights_id: 'osm',
};

/** Provenance of a hand-made fixture record (state DOT, current, HIGH confidence unless overridden). */
export const provenance = {
  source_id: 'fixture-dot',
  source_name: 'Test fixture DOT inventory',
  source_kind: 'STATE_DOT' as const,
  source_date: '2026-01-01',
  dataset_version: 'fx-1',
  source_record_id: 'fx',
  retrieved_at: '2026-01-01T00:00:00Z',
  url: 'https://example.invalid/fixture',
  rights_id: 'fhwa-nbi',
};

export function hazard(over: Partial<HazardInput> & Pick<HazardInput, 'id' | 'type' | 'location'>): Hazard {
  return HazardSchema.parse({ value: null, description: over.id, provenance: { ...provenance, source_record_id: over.id }, confidence: 'HIGH', ...over });
}

export const TEST_RESTRICTIONS_VERSION = 'test-restrictions-1';

/** Port terminal with a verified primary truck entrance away from its street address. */
export const facility: Facility = {
  id: 'fac-1',
  name: 'Fixture Terminal',
  kind: 'PORT_TERMINAL',
  street_address: '1 Fixture Way, Port Newark, NJ',
  address_location: null,
  truck_entrances: [
    {
      id: 'fac-1-gate-b',
      coords: { lng: -74.1, lat: 40.67 },
      street: 'Corbin St',
      is_primary: true,
      verified_by: 'ops@drayvision',
      verified_at: '2026-01-01T00:00:00.000Z',
      source: 'OFFICIAL',
      notes: null,
      last_confirmed_at: null,
      review: null,
      contribution_id: null,
      decayed_at: null,
    },
  ],
  receiving_office: null,
  staging_area: null,
  parking: null,
  docks: [],
  notes: [],
  verification_state: 'VERIFIED',
  requires_twic: true,
};

/** A facility we know exists but have no truck entrance for — routing must refuse it. */
export const noEntranceFacility: Facility = { ...facility, id: 'fac-2', name: 'Unmapped Warehouse', kind: 'WAREHOUSE', truck_entrances: [], verification_state: 'UNVERIFIED' };

/** Tests never reach the network: an http-still camera needs a fetcher injected (`fetchImage`). */
export const noNetworkImages: ImageFetcher = async (url) => {
  throw new Error(`network disabled in tests (${url})`);
};

export function testContext(
  opts: {
    config?: DeepPartial<AppConfig>;
    providers?: Partial<Providers>;
    restrictions?: Hazard[];
    datasets?: RestrictionDatasets;
    facilities?: Facility[];
    tiles?: TileUpstream | null;
    env?: NodeJS.ProcessEnv;
    fetchImage?: ImageFetcher;
    /** Phase 11: anonymous wait observations already in the port store. */
    waits?: WaitTimeObservation[];
    /** Phase 10: the face / plate detector (default: a fixture that finds nothing); null = none configured. */
    detector?: RedactionDetector | null;
    /** Phase 12: the clock (default: starts 2026-11-06T12:00Z, +1 s per call). */
    now?: () => Date;
    /** Phase 12: route / toll / validation ids (default: random UUIDs). */
    ids?: () => string;
    /**
     * Phase 13: 'ready' (default) = the API has passed its startup checks; 'checks' = the real
     * startup sequence against this context (call ctx.readiness.check() to run it).
     */
    readiness?: 'ready' | 'checks';
    /** Phase 13: where alerts are logged (default: nowhere). */
    log?: OpsLogger;
    /** Phase 13: the meter's clock (default: real time). */
    meterNow?: () => Date;
    /** Phase 14: the rollout files (default: the repo's data/rollout, read like the API does). */
    rollout?: () => RolloutFiles;
  } = {},
): AppContext {
  // A test that simulates pilot / prod gets the rollout rules a real one runs under (Phase 14):
  // closed beta, coverage and camera audits required. Its own overrides still win.
  const simulated = (opts.config as { environment?: string } | undefined)?.environment;
  const liveRollout: DeepPartial<AppConfig> = { rollout: { stage: 'CLOSED_BETA', requireCoverage: true, requireCameraAudit: true } };
  const config = loadConfig('test', simulated === 'pilot' || simulated === 'prod' ? deepMerge(liveRollout, opts.config) : (opts.config ?? {}), {});
  const facilities = opts.facilities ?? [facility, noEntranceFacility];
  let tick = 0;
  const cache = new MemoryCache(config.cache.memoryMaxEntries);
  const meter = new Meter(config.budgets, opts.meterNow ? { now: opts.meterNow } : {});
  const silent: OpsLogger = { info: () => undefined, warn: () => undefined, error: () => undefined };
  const alerts = new Alerter({ store: new MemoryAlertStore(), log: opts.log ?? silent, environment: config.environment, webhookUrl: null, webhookTimeoutMs: 1000, repeatAfterMinutes: config.ops.alerts.repeatAfterMinutes, now: () => new Date() });
  meter.onEvent((e) => void alerts.raise(budgetAlert(e)));
  // A test that simulates pilot / prod gets the production camera registry — what a real pilot
  // loads (the fixture registry's mock cameras are, correctly, refused there).
  const devLike = config.environment === 'dev' || config.environment === 'test';
  const cameraRegistry = loadCameraRegistry(devLike ? config.cameras.registryFiles : PRODUCTION_CAMERA_REGISTRY_FILES, {
    environment: config.environment,
    minRefreshIntervalSeconds: config.cameras.minRefreshIntervalSeconds,
  });
  const repo = new MemoryRepository(facilities);
  const sponsoredStore = new MemorySponsoredStore();
  const datasets = opts.datasets ?? new RestrictionDatasets(datasetOf(opts.restrictions ?? [], TEST_RESTRICTIONS_VERSION, config.safety));
  const rollout = new RolloutService({
    config,
    refs: rolloutRefs(config, { restrictions: datasets }),
    now: () => ctx.now(),
    onProblem: (p) => void alerts.raise(rolloutAlert(p)),
    ...(opts.rollout ? { read: opts.rollout } : {}),
  });
  const ctx: AppContext = {
    config,
    providers: { ...mockProviders, ...opts.providers },
    cache,
    meter,
    repo,
    profiles: new MemoryProfileRepository(),
    data: {
      restrictions: datasets,
      facilities,
      facilitiesVersion: 'test-facilities-1',
      routingGraphVersion: 'not-built',
      routingRegion: 'test-region',
      routingEngineVersion: null,
      routingDataVersionSha256: null,
    },
    tiles: opts.tiles === undefined ? mockTileUpstream : opts.tiles,
    mapUsage: new MemoryMapUsage(),
    validations: new MemoryValidationLog(),
    hazardReports: new MemoryHazardReports(),
    // Reads the (memory) cache the traffic worker writes; `now` follows ctx.now so tests can move the clock.
    traffic: new TrafficService(cache, config, () => ctx.now()),
    cameras: new CameraService({
      config,
      registry: cameraRegistry,
      cache,
      meter,
      traffic: { current: () => ctx.traffic.current() },
      fetchImage: opts.fetchImage ?? noNetworkImages,
      now: () => ctx.now(),
      rollout,
    }),
    contributions: new ContributionService({
      config,
      repo,
      store: new MemoryContributionStore(),
      images: new MemoryImageStore(),
      pipeline: new PhotoPipeline(config.contributions.photo, opts.detector === undefined ? new FixtureDetector() : opts.detector),
      zones: NoPhotoZones.load(config.contributions.noPhotoZoneFiles),
      now: () => ctx.now(),
    }),
    ports: new PortService({
      config,
      repo,
      store: new MemoryPortStore({ observations: opts.waits ?? [] }),
      directory: TerminalDirectory.load(config.ports.directoryFiles),
      cameras: { near: (point, radiusM, baseUrl) => ctx.cameras.near(point, radiusM, baseUrl) },
      // Like the camera registry: a simulated pilot / prod gets what a real one has — no status feed.
      status: devLike ? createTerminalStatusProvider(config) : noTerminalStatus,
      cache,
      now: () => ctx.now(),
    }),
    sponsored: new SponsoredService({
      config,
      repo,
      store: sponsoredStore,
      places: ServicePlaces.load(config.sponsored.directory.placeFiles),
      cache,
      measuredSince: () => ctx.metrics.measuredSince(),
      now: () => ctx.now(),
    }),
    metrics: new MetricsService({ config, store: new MemoryMetricsStore(), events: sponsoredStore, cache, pseudonymKey: DEV_METRICS_PSEUDONYM_KEY, now: () => ctx.now() }),
    rollout,
    readiness: Readiness.alreadyReady(new Date(Date.UTC(2026, 10, 6, 12, 0, 0))),
    alerts,
    ops: new MemoryOpsStore(),
    env: opts.env ?? {},
    build: { version: '0.1.0', gitSha: 'test' },
    external: { db: false, cache: false },
    // Strictly increasing clock so updated_at ordering is deterministic.
    now: opts.now ?? (() => new Date(Date.UTC(2026, 10, 6, 12, 0, 0) + tick++ * 1000)),
    ids: opts.ids ?? randomUUID,
  };
  if (opts.readiness === 'checks') ctx.readiness = new Readiness({ checks: contextChecks(ctx, { expectedMigration: null }), alerter: alerts, now: () => new Date() });
  return ctx;
}

/** Deterministic, valid v4-shaped UUIDs: …-000000000001, …-000000000002, … */
export function sequentialIds(): () => string {
  let n = 0;
  return () => `00000000-0000-4000-8000-${(++n).toString(16).padStart(12, '0')}`;
}

export const testApp = (opts: Parameters<typeof testContext>[0] = {}) => {
  const ctx = testContext(opts);
  return { ctx, app: buildApp(ctx) };
};

/** Create a profile through the real API and return it. */
export async function createProfile(app: FastifyInstance, input: Partial<TruckProfileCreate> = completeInput, account = ACCOUNT): Promise<TruckProfile> {
  const res = await app.inject({ method: 'POST', url: '/profiles', headers: auth(account), payload: { ...completeInput, ...input } });
  if (res.statusCode !== 201) throw new Error(`createProfile failed: ${res.statusCode} ${res.body}`);
  return res.json();
}

export const DEPARTURE = '2026-11-06T13:00:00.000Z';
export const origin = { lng: -74.0, lat: 40.7 };
export const destination = { lng: -74.0, lat: 40.71 };

/** An engine that returns the given candidate geometries (primary first) and counts computations. */
export function engineWith(...lines: Array<Array<[number, number]>>): RoutingProvider & { calls: ReturnType<typeof vi.fn> } {
  const calls = vi.fn();
  return {
    ...mockRouting,
    name: 'mock',
    engine: 'stub 1',
    capabilities: { ...mockRouting.capabilities, maxAlternates: 3 },
    calls,
    async route(req) {
      calls(req);
      return lines.slice(0, 1 + req.alternates).map(
        (geometry): EngineRoute => ({
          geometry,
          maneuvers: [
            { instruction: 'Depart', verbal_instruction: 'Head north.', type: 'depart', distance_m: 1000, duration_s: 90, location: { lng: geometry[0]![0], lat: geometry[0]![1] }, street_names: ['Doremus Ave'], begin_shape_index: 0, end_shape_index: geometry.length - 1, toll: false, ferry: false },
            { instruction: 'Arrive', verbal_instruction: null, type: 'arrive', distance_m: 0, duration_s: 0, location: { lng: geometry.at(-1)![0], lat: geometry.at(-1)![1] }, street_names: [], begin_shape_index: geometry.length - 1, end_shape_index: geometry.length - 1, toll: false, ferry: false },
          ],
          distance_m: 1000,
          duration_s: 90,
          has_toll: false,
          has_ferry: false,
          graph_version: '2026-11-01',
        }),
      );
    },
  };
}


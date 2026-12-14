import type { AppConfig } from '../config/index.js';
import type { Cache } from './cache/cache.js';
import type { Meter } from './cache/meter.js';
import type { DataBundle } from './data.js';
import type { Repository } from './db/repo.js';
import type { ProfileRepository } from './profiles/repo.js';
import type { Providers } from './providers/types.js';
import type { TileUpstream } from './tiles/upstream.js';
import type { MapUsageStore } from './tiles/usage.js';
import type { ValidationLogStore } from './safety/log.js';
import type { HazardReportStore } from './reports/repo.js';
import type { TrafficService } from './providers/traffic/service.js';
import type { CameraService } from './providers/cameras/service.js';
import type { ContributionService } from './contributions/service.js';
import type { PortService } from './ports/service.js';
import type { SponsoredService } from './sponsored/service.js';
import type { MetricsService } from './metrics/service.js';
import type { Readiness } from './ops/readiness.js';
import type { Alerter } from './ops/alerts.js';
import type { OpsStore } from './ops/store.js';
import type { RolloutService } from './rollout/service.js';

/** Everything a route handler needs. Built once at boot; fully injectable for tests. */
export interface AppContext {
  config: AppConfig;
  providers: Providers;
  cache: Cache;
  meter: Meter;
  repo: Repository;
  /** Truck profiles, per account (server-side source of truth). */
  profiles: ProfileRepository;
  data: DataBundle;
  /** Active base-map tile upstream; null when devices fetch tiles directly from the provider. */
  tiles: TileUpstream | null;
  /** Map sessions / requests per device per day. */
  mapUsage: MapUsageStore;
  /** Every safety validation, replayable (Phase 5). */
  validations: ValidationLogStore;
  /** Driver hazard reports and their review queue (Phase 5). */
  hazardReports: HazardReportStore;
  /** Live traffic from the worker's feed snapshots (Phase 7) — never calls a source. */
  traffic: TrafficService;
  /** Traffic cameras from the camera rights registry (Phase 8); stills proxied + cached per refresh interval. */
  cameras: CameraService;
  /** Driver contributions, the photo pipeline, validations and moderation (Phase 10). */
  contributions: ContributionService;
  /** NY/NJ terminal directory, wait estimates and opt-in trip sharing (Phase 11). */
  ports: PortService;
  /** Sponsored pins, the service directory, advertisers and their aggregate dashboard (Phase 12). */
  sponsored: SponsoredService;
  /** Product metrics: active drivers, repeat use, route sessions, sponsored events (Phase 12). */
  metrics: MetricsService;
  /** Phase 14: rollout stage, covered corridors / regions, safety pull-backs, camera audits. */
  rollout: RolloutService;
  /**
   * Phase 13: the startup sequence (config → keys → DB → routing + data version → rights →
   * safety), re-checked on an interval. Not ready ⇒ no route is served.
   */
  readiness: Readiness;
  /** Phase 13: ops alerts — logged, de-duplicated, POSTed to the alert webhook. */
  alerts: Alerter;
  /** Phase 13: generated reports, retention (deletion) log, backup runs. */
  ops: OpsStore;
  /** Process environment (tile config reads deployment flags / keys from it). */
  env: NodeJS.ProcessEnv;
  build: { version: string; gitSha: string };
  /** Whether DB / cache are real external services (vs. in-memory stand-ins). */
  external: { db: boolean; cache: boolean };
  now: () => Date;
  /**
   * A fresh UUID for route, toll-estimate and validation ids. Injectable so a test can compare two
   * apps' responses byte for byte (Phase 12: sponsored content on vs. off).
   */
  ids: () => string;
}

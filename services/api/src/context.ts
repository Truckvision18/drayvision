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
  /** Process environment (tile config reads deployment flags / keys from it). */
  env: NodeJS.ProcessEnv;
  build: { version: string; gitSha: string };
  /** Whether DB / cache are real external services (vs. in-memory stand-ins). */
  external: { db: boolean; cache: boolean };
  now: () => Date;
}

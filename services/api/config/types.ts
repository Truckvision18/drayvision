import { AdvertiserCategorySchema, DriverContextSchema, RolloutStageSchema } from '@drayvision/shared';
import { z } from 'zod';

/**
 * Every tunable number in DrayVision lives here — cache TTLs, rate limits, hazard
 * thresholds, cost budgets, refresh intervals. Code reads `AppConfig`; it never
 * hard-codes these values. Per-environment overrides live in `<env>.ts`.
 *
 * `null` for a cost means "not yet verified" — see docs/COSTS.md. Do not invent figures.
 */
const seconds = z.number().int().nonnegative();
const positiveInt = z.number().int().positive();
const usd = z.number().nonnegative().nullable();

export const ENVIRONMENTS = ['dev', 'pilot', 'prod', 'test'] as const;
export type Environment = (typeof ENVIRONMENTS)[number];

export const SECRET_ENV_VARS = [
  'DATABASE_URL',
  'REDIS_URL',
  'VALHALLA_URL',
  'MAPTILER_KEY',
  /** Restricted, client-safe MapTiler key — only used when tiles.delivery = direct. */
  'MAPTILER_CLIENT_KEY',
  /** Base URL of our own tile server (tiles.source = self-hosted). */
  'SELF_HOSTED_TILES_URL',
  /** Guards the all-devices usage endpoint outside dev/test. */
  'OPS_TOKEN',
  /** Phase 12: keys the monthly driver pseudonyms used for active-driver counts (dev/test use a fixed dev key). */
  'METRICS_PSEUDONYM_KEY',
  /**
   * Phase 13: which environment the keys in this env file belong to. Pilot / prod refuse to start
   * unless it equals DRAYVISION_ENV, so a prod container can't run on pilot keys (or the reverse).
   */
  'DRAYVISION_KEYS_ENV',
  /** Phase 13: where alerts are POSTed (a generic JSON webhook). Optional: alerts are always logged. */
  'ALERT_WEBHOOK_URL',
  'TOLLSMART_API_KEY',
  'TOLLSMART_BASE_URL',
  'GOOGLE_MAPS_API_KEY',
  /** Mapillary client access token (server-side only; sent as `Authorization: OAuth …`). */
  'MAPILLARY_ACCESS_TOKEN',
  'NY511_API_KEY',
] as const;
export type SecretEnvVar = (typeof SECRET_ENV_VARS)[number];

/**
 * Metered provider buckets. `imagery` = Google Street View Static images (the paid SKU);
 * `imagery_metadata` = Street View metadata (free, unlimited); `mapillary` = Mapillary search +
 * images (free; counted for rate limits and Phase 13 actuals).
 */
const meteredProviders = ['tolls', 'traffic', 'cameras', 'imagery', 'imagery_metadata', 'mapillary', 'tiles', 'feeds511'] as const;
export type MeteredProvider = (typeof meteredProviders)[number];
export const METERED_PROVIDERS: readonly MeteredProvider[] = meteredProviders;
const perProvider = <T extends z.ZodTypeAny>(t: T) =>
  z.object(Object.fromEntries(meteredProviders.map((p) => [p, t])) as Record<MeteredProvider, T>);

export const configSchema = z.object({
  environment: z.enum(ENVIRONMENTS),
  server: z.object({
    host: z.string(),
    port: z.number().int().min(1).max(65535),
    bodyLimitBytes: positiveInt,
    requestTimeoutMs: positiveInt,
    /** Public base URL the mobile app reaches the API on — used to rewrite proxied tile URLs. */
    publicBaseUrl: z.string().url(),
  }),
  providers: z.object({
    /** Routing engine adapter (see providers/index.ts). 'graphhopper' is the documented fallback — not built yet. */
    routing: z.enum(['mock', 'valhalla', 'graphhopper']),
    /** Toll provider registry id (providers/tolls/registry.ts): 'mock', 'tollsmart', or any registered adapter. */
    tolls: z.string().min(1),
    /** Street-level imagery (Phase 9): Mapillary is the default adapter. */
    imagery: z.enum(['mock', 'mapillary']),
    /**
     * Used ONLY when the primary has no suitable image. 'google' = Street View Static; pilot/prod
     * refuse it until imagery.google.proxyApprovalRef is set.
     */
    imageryFallback: z.enum(['none', 'mock', 'google']),
  }),
  /** Env vars that must be non-empty for this environment; checked at startup and by `make smoke`. */
  requiredEnv: z.array(z.enum(SECRET_ENV_VARS)),
  cache: z.object({
    backend: z.enum(['memory', 'redis']),
    ttlSeconds: perProvider(seconds).extend({ facilities: seconds, route: seconds }),
    memoryMaxEntries: positiveInt,
    keyPrefix: z.string(),
  }),
  rateLimits: z.object({
    windowSeconds: positiveInt,
    /** Requests per device (x-device-id header, falling back to IP) per window, per route group. */
    perDevice: z.object({
      route: positiveInt,
      tolls: positiveInt,
      traffic: positiveInt,
      cameras: positiveInt,
      facilities: positiveInt,
      tiles: positiveInt,
      default: positiveInt,
    }),
  }),
  budgets: z
    .object({
      /** Monthly spend ceilings in USD. Pilot figure is a planning allowance, NOT a quote — see docs/COSTS.md. */
      monthlyUsd: perProvider(usd).extend({ total: usd }),
      /** Unit cost per metered call in USD; null = unverified, calls are counted but not priced. */
      unitCostUsd: perProvider(usd),
      /**
       * Phase 13: fixed monthly costs the meter can't see (hosting, monitoring), USD; null = not
       * known yet. Counted against the TOTAL budget with the metered spend; reports say when unknown.
       */
      fixedMonthlyUsd: usd,
      /** Phase 13: alert as spend crosses each fraction of a monthly budget (the total and each provider's own). */
      alertFractions: z.array(z.number().gt(0).max(1)).min(1),
      /** Ops alert when a provider's calls in one UTC day reach this many (null = no daily alert). */
      dailyCallAlert: perProvider(positiveInt.nullable()),
      /**
       * Phase 13: the degradation ladder. As TOTAL spend reaches each fraction of the total budget,
       * that non-essential metered feature degrades — always in this order. Routing, safety
       * validation and traffic alerts are never degraded for cost (and there's no step for them).
       */
      degradation: z
        .tuple([
          z.object({ step: z.literal('STREET_VIEW_FALLBACK_OFF'), atFraction: z.number().min(1) }),
          z.object({ step: z.literal('TILE_PREFETCH_OFF'), atFraction: z.number().min(1) }),
          z.object({ step: z.literal('CAMERA_REFRESH_SLOWED'), atFraction: z.number().min(1) }),
        ])
        .refine((d) => d.every((s, i) => i === 0 || s.atFraction >= d[i - 1]!.atFraction), 'degradation steps must fire in order (non-decreasing fractions)'),
      /** While CAMERA_REFRESH_SLOWED is on, each camera's refresh interval is multiplied by this. */
      cameraRefreshSlowdownFactor: z.number().min(1),
      /**
       * Last-resort circuit breaker, above the whole ladder: at this fraction of a budget, priced
       * metered calls are refused and cache-only responses served (tolls, Street View images, base
       * map tiles from MapTiler, camera refreshes). Never routing, safety validation or traffic
       * feeds, and never a free provider (stopping it saves nothing).
       */
      hardStopAtFraction: z.number().min(1).max(3),
    })
    .refine((b) => b.hardStopAtFraction >= b.degradation[2].atFraction, {
      path: ['hardStopAtFraction'],
      message: 'the hard stop must come after the last degradation step',
    }),
  safety: z.object({
    /** Extra vertical clearance demanded above the rig's declared height (metres). */
    clearanceMarginM: z.number().nonnegative(),
    /** Clearance within this many metres above (height + margin) passes WITH a warning. */
    clearanceWarnBandM: z.number().nonnegative(),
    /** Extra weight margin applied to gross weight before comparing to posted limits (kg). */
    weightMarginKg: z.number().nonnegative(),
    /** Default point-record match radius: a route passing within it of a record's location is affected (metres). */
    hazardMatchRadiusM: z.number().positive(),
    /** Line records (a restricted stretch of road): the route must run ALONG the line to be affected. */
    lineMatch: z.object({
      /** Max distance between route and the restricted line (metres). */
      radiusM: z.number().positive(),
      /** Sampling step along the restricted line (metres). */
      sampleStepM: z.number().positive(),
      /** The route must follow the line for at least min(minCoverageM, minCoverageFraction × line length). */
      minCoverageM: z.number().positive(),
      minCoverageFraction: z.number().gt(0).max(1),
    }),
    /** Below this confidence a record can REJECT a route but can never clear it (→ warning). */
    minConfidenceToClear: z.enum(['HIGH', 'MEDIUM', 'LOW']),
    /** A "fits" verdict resting on source data older than this is a warning ("re-verify"). */
    staleSourceDays: positiveInt,
    /** Refuse to start with an empty restriction dataset (pilot / prod): never validate against nothing. */
    requireRestrictionData: z.boolean(),
  }),
  /**
   * Live traffic (Phase 7). Every feed is polled server-side by ONE worker, within the
   * feed's rate limit, into our cache; requests only ever read that cache (never per driver,
   * never from devices). A new state = an adapter file + an entry in `feeds`.
   */
  traffic: z.object({
    feeds: z.array(
      z.object({
        id: z.string().regex(/^[a-z0-9-]+$/),
        /** Adapter registry id (providers/traffic/registry.ts). */
        adapter: z.string().min(1),
        name: z.string().min(1),
        /** Shown with every item from this feed. */
        attribution: z.string().min(1),
        enabled: z.boolean(),
        pollSeconds: positiveInt,
        /** The source's published request limit — the worker never exceeds it. */
        rateLimit: z.object({ calls: positiveInt, perSeconds: positiveInt }),
        rightsId: z.string().min(1),
        /** Adapter options (URLs, the env var holding the key …). */
        options: z.record(z.string(), z.string()).default({}),
      }),
    ),
    /** A feed with no successful poll for this long is STALE: its items are withheld everywhere. */
    feedStaleSeconds: positiveInt,
    /** Run the poller inside the API process (dev). Pilot/prod run it as the separate worker. */
    pollInProcess: z.boolean(),
    /** Single-worker lock lease (s); renewed every tick by the worker that holds it. */
    lockTtlSeconds: positiveInt,
    /** Distance from a route within which an item is "on the route" (m). */
    corridorBufferM: z.number().positive(),
    /** Which items are severe enough to offer a validated reroute. */
    reroute: z.object({ minSeverity: z.enum(['MINOR', 'MODERATE', 'MAJOR']), blockingTriggers: z.boolean() }),
    /** At most this many items may be avoided in one route request. */
    maxAvoid: positiveInt,
  }),
  /** Toll estimates (Phase 6). */
  tolls: z.object({
    /** Departures in the same bucket share an estimate; it is priced for the bucket's start. */
    departureBucketSeconds: positiveInt,
    /** After a provider error, don't call it again for this long (estimates show "unavailable"). */
    failureBackoffSeconds: positiveInt,
    /** After the provider reports its allowance used up, don't call it for this long. */
    quotaBackoffSeconds: positiveInt,
  }),
  /** Driver hazard reports (Phase 5) — input to the review queue, never live validation. */
  hazardReports: z.object({
    /** Reports per account per UTC day (abuse control). */
    maxPerAccountPerDay: positiveInt,
  }),
  /**
   * Traffic cameras (Phase 8). Cameras come ONLY from the camera rights registry files; the API
   * serves nothing else. Embedded stills are fetched server-side — at most once per camera per
   * registered refresh interval, however many devices ask — and devices never reach a source.
   */
  /** Destination preview imagery (Phase 9). */
  imagery: z.object({
    /** Street-level search radius around the navigation target (Mapillary's max is 50 m). */
    searchRadiusM: z.number().positive().max(50),
    /** Images taken farther than this from the target are labelled with their distance. */
    nearM: z.number().positive(),
    /** Images older than this are labelled as old (their capture date is always shown). */
    oldAfterDays: positiveInt,
    maxImages: positiveInt,
    timeoutMs: positiveInt,
    maxImageBytes: positiveInt,
    mapillary: z.object({ baseUrl: z.string().url(), limit: z.number().int().min(1).max(50) }),
    google: z.object({
      baseUrl: z.string().url(),
      /** Street View Static image size (max 640x640). */
      size: z.string().regex(/^\d{2,3}x\d{2,3}$/),
      fovDeg: z.number().min(10).max(120),
      /**
       * Google's written confirmation that we may serve Street View images through our API
       * (keys never ship on devices; their terms forbid storing / rehosting). Pilot/prod refuse the
       * Google fallback until this holds the reference.
       */
      proxyApprovalRef: z.string().min(1).nullable(),
    }),
  }),
  /**
   * Driver-contributed facility intelligence (Phase 10). Contributions are made only while parked;
   * nothing is public on upload.
   */
  contributions: z
    .object({
      /** Independent confirmations (distinct ESTABLISHED accounts, never the contributor) that verify an entrance pin. */
      confirmationsToVerify: positiveInt,
      /** A DRIVER_VERIFIED entrance nobody has confirmed for this long decays to UNVERIFIED. */
      decayAfterDays: positiveInt,
      /** Condition reports (entrance blocked / construction / unusual wait) expire after this long. */
      conditionTtlSeconds: positiveInt,
      /** Same-kind condition reports from this many distinct accounts (within the TTL) show as CONFIRMED. */
      conditionCorroborations: positiveInt,
      /** The same account may confirm the same entrance again after this many days (refreshes last-confirmed). */
      revalidateAfterDays: positiveInt,
      /** Per account per UTC day. NEW accounts get the lower photo allowance. */
      perAccountPerDay: z.object({
        photos: positiveInt,
        newAccountPhotos: positiveInt,
        notes: positiveInt,
        conditions: positiveInt,
        validations: positiveInt,
      }),
      /** Operator flags accepted per facility per UTC day (bounds spam on an unauthenticated form). */
      operatorFlagsPerFacilityPerDay: positiveInt,
      photo: z.object({
        /** Largest decoded upload (bytes). */
        maxUploadBytes: positiveInt,
        /** Decompression-bomb guard: refuse images with more pixels than this. */
        maxPixels: positiveInt,
        /** Public copy: longest side (px) and JPEG quality. */
        maxDimensionPx: positiveInt,
        jpegQuality: z.number().int().min(40).max(95),
        /** Extra margin around each detected face / plate before blurring (fraction of the box). */
        redactionPadding: z.number().min(0).max(1),
        /** Blur strength for redacted regions (sharp Gaussian sigma), after pixelation. */
        redactionBlurSigma: z.number().min(5).max(200),
        /** An EXIF location farther than this from the pin (or the facility) is flagged for moderators. */
        exifMaxDistanceM: z.number().positive(),
        /** A capture time older than this is flagged (the date is always shown). */
        oldCaptureDays: positiveInt,
      }),
      /**
       * Face / licence-plate detector. 'none' refuses photo uploads (fail closed): the default until a
       * detector is chosen and its accuracy checked. 'fixture' is for tests (regions injected).
       */
      redaction: z.object({ detector: z.enum(['none', 'fixture']) }),
      /**
       * The unblurred original is deleted right after processing. Keep it only for a documented
       * moderation need: retain=true requires `reason`, and originals are deleted after maxDays.
       */
      originals: z.object({ retain: z.boolean(), reason: z.string().min(10).nullable(), maxDays: positiveInt }),
      /** Where processed public copies (and any retained originals) are stored. Relative to the repo root unless absolute. */
      storage: z.object({ backend: z.enum(['memory', 'file']), dir: z.string().min(1) }),
      /** No-photo zone files (repo-relative). Each entry names its source. */
      noPhotoZoneFiles: z.array(z.string().min(1)),
      /** Moderation backlog SLA: items waiting longer are overdue (Phase 13 alerts on them). */
      moderationSlaHours: positiveInt,
      /** Worker interval for entrance decay and original purges. */
      maintenanceIntervalSeconds: positiveInt,
    })
    .refine((c) => !c.originals.retain || c.originals.reason !== null, {
      path: ['originals', 'reason'],
      message: 'keeping unblurred originals needs a documented moderation reason',
    }),
  /**
   * NY/NJ port intelligence (Phase 11): the terminal directory, wait estimates (always with a
   * confidence and basis) and per-trip opt-in GPS. Raw individual data is purged after
   * `tracking.rawRetentionDays`; only anonymous observations are kept beyond that.
   */
  ports: z.object({
    /** Terminal directory files (repo-relative). Every record names its source and last-verified date. */
    directoryFiles: z.array(z.string().min(1)).min(1),
    /** A terminal record last verified longer ago than this is labelled stale in the app. */
    staleAfterDays: positiveInt,
    /** Phase 8 cameras within this distance of a terminal are linked to it (m). */
    cameraRadiusM: z.number().positive(),
    /** Terminal-published status: 'none' until a feed's display rights are verified; 'mock' is dev/test only. */
    statusProvider: z.enum(['none', 'mock']),
    waits: z.object({
      /** Observations within this window make the estimate. */
      windowMinutes: positiveInt,
      /** With nothing in the window, older observations up to this age still give a LOW, "old reports" estimate. */
      staleWindowMinutes: positiveInt,
      /** HIGH needs the newest observation within this many minutes (MEDIUM: twice this). */
      freshMinutes: positiveInt,
      /** Weighted observations needed for HIGH / MEDIUM confidence. */
      highMinSamples: z.number().positive(),
      mediumMinSamples: z.number().positive(),
      /** k-anonymity: GPS trip observations count only when at least this many trips are in the window. */
      minGpsTrips: positiveInt,
      /** Weight of each source in the sample count and the median (order of trust). */
      weights: z.object({ GEOFENCE_DWELL: z.number().positive(), DRIVER_GATE_TIMES: z.number().positive(), DRIVER_REPORT: z.number().positive(), TERMINAL_FEED: z.number().positive() }),
      /** Corrections newer than the newest observation, within this window, shape the estimate. */
      correctionWindowMinutes: positiveInt,
      /** Estimates are rounded to this many minutes. */
      roundMinutes: positiveInt,
      /** Longer than this is not a gate wait (bad data). */
      maxWaitMinutes: positiveInt,
    }),
    tracking: z.object({
      /** The app sends only points within this distance of the move's gate. */
      zoneRadiusM: z.number().positive(),
      /** Joining the queue: first point within this distance of the gate. */
      queueRadiusM: z.number().positive(),
      /** Passing the gate: first point within this distance of the gate. */
      gateRadiusM: z.number().positive(),
      /** Fewer points than this inside the zone make no observation. */
      minPoints: positiveInt,
      /** A session stops on its own after this long. */
      maxSessionHours: positiveInt,
      /** Raw points, sessions and gate events (individual data) are deleted after this many days. */
      rawRetentionDays: z.number().int().min(1).max(30),
    }),
    /** Per account per UTC day. */
    limits: z.object({ gateEvents: positiveInt, waitReports: positiveInt, corrections: positiveInt, trackingSessions: positiveInt }),
    /** Worker interval for session expiry and the raw-data purge. */
    maintenanceIntervalSeconds: positiveInt,
  }),
  /**
   * Sponsored locations & advertisers (Phase 12). Labelled, contextual, planning / parked surfaces
   * only, and never an input to a route, a safety result or an estimate. `contextCategories` is
   * THE rule: a sponsored listing appears only in a driver context its category is mapped to.
   */
  sponsored: z.object({
    /** Master switch: false = no sponsored content anywhere (pins, directory, detail pages). */
    enabled: z.boolean(),
    contextCategories: z.object({
      FUEL_STOP: z.array(AdvertiserCategorySchema),
      PORT_MOVE: z.array(AdvertiserCategorySchema),
      FACILITY_VIEW: z.array(AdvertiserCategorySchema),
      BREAKDOWN: z.array(AdvertiserCategorySchema),
      SERVICE_SEARCH: z.array(AdvertiserCategorySchema),
    }),
    /** The driver contexts each directory search kind may be made in (the first is the default). */
    directoryContexts: z.object({
      FUEL: z.array(DriverContextSchema).min(1),
      PARKING: z.array(DriverContextSchema).min(1),
      REPAIR: z.array(DriverContextSchema).min(1),
      TIRE: z.array(DriverContextSchema).min(1),
      YARD: z.array(DriverContextSchema).min(1),
    }),
    directory: z.object({
      /** Organic place files (repo-relative). Every record names its source and rights entry. */
      placeFiles: z.array(z.string().min(1)).min(1),
      /** Results within this distance of the search point (m). */
      searchRadiusM: z.number().positive(),
      maxResults: positiveInt,
      /** At most this many sponsored results per search. */
      maxSponsored: z.number().int().nonnegative(),
      /** An organic result at least this many times as relevant as an ad is "clearly more relevant": the ad goes below it. */
      clearlyMoreRelevantRatio: z.number().min(1),
      /** A place's distance score halves every this many km. */
      distanceHalfScoreKm: z.number().positive(),
    }),
    pins: z.object({ maxPerView: positiveInt }),
    /** One phone counts once per listing per window, so panning a map or double taps never inflate a count. */
    dedupe: z.object({ impressionMinutes: positiveInt, detailViewMinutes: positiveInt, inquiryMinutes: positiveInt }),
    /** Internal / demo phones: their events are recorded as not billable. */
    nonBillableDeviceIds: z.array(z.string().min(1)),
  }),
  /**
   * Product metrics (Phase 12): monthly active drivers, repeat usage, route sessions and sponsored
   * events. Driver activity is kept only under a monthly-rotated pseudonym (HMAC with
   * METRICS_PSEUDONYM_KEY), never with a location, and never leaves the server.
   */
  metrics: z.object({
    /** Pseudonymous daily-activity rows are deleted after this many days. */
    activityRetentionDays: positiveInt,
    /**
     * The Phase 14 assessment of whether the free model is self-sustaining, from real numbers.
     * null until then — and until then nothing describes it as self-sustaining.
     */
    freeModelAssessment: z.object({ assessedAt: z.string().min(1), summary: z.string().min(1), evidenceRef: z.string().min(1) }).nullable(),
    maintenanceIntervalSeconds: positiveInt,
  }),
  /** Know Before You Go (Phase 9). */
  preview: z.object({
    /** Aerial view zoom around the navigation target. */
    aerialZoom: z.number().min(10).max(20),
    /** Reported facility conditions older than this are not shown. */
    conditionsMaxAgeSeconds: positiveInt,
  }),
  cameras: z.object({
    /** Registry files, merged (ids unique across files). Relative to the repo root. */
    registryFiles: z.array(z.string().min(1)).min(1),
    /** Sources switched off right now (e.g. an agency asked us to stop): their cameras vanish everywhere. */
    disabledSources: z.array(z.string()),
    /** Floor on every camera's registered refresh interval (s) — protects sources. */
    minRefreshIntervalSeconds: positiveInt,
    /** Cameras within this distance of a route are on it (m). */
    corridorBufferM: z.number().positive(),
    /** Most cameras in one corridor response (nearest-first). */
    maxCorridorResults: positiveInt,
    /** Traffic reports within this distance of a camera make its condition summary (m). */
    conditionRadiusM: z.number().positive(),
    /** An image older than this (by its timestamp) is never shipped: STALE instead (s). */
    maxImageAgeSeconds: positiveInt,
    /** Largest still the proxy accepts (bytes). */
    maxImageBytes: positiveInt,
    /** Upstream fetch timeout (ms). */
    fetchTimeoutMs: positiveInt,
    /** When another API instance holds a camera's fetch lease, wait up to this long for its image (ms). */
    peerWaitMs: z.number().int().nonnegative(),
    /** Poll interval while waiting for that image (ms). */
    peerPollMs: positiveInt,
  }),
  refresh: z.object({
    feeds511Seconds: positiveInt,
    facilitiesSeconds: positiveInt,
    waitTimesSeconds: positiveInt,
  }),
  routing: z.object({
    timeoutMs: positiveInt,
    defaultValhallaUrl: z.string().url(),
    /** Origins/destinations are rounded to this many decimals for the route cache key (5 ≈ 1 m: "identical" requests). */
    cacheCoordDecimals: z.number().int().min(3).max(7),
    /** Departure times within the same bucket share cached routes. */
    departureBucketSeconds: positiveInt,
    /** Extra alternative routes to request (each is safety-validated independently). */
    alternates: z.number().int().min(0).max(3),
    /** Engine-side cap (Valhalla service_limits.max_alternates, set in services/routing/valhalla-overrides.json). */
    engineMaxAlternates: z.number().int().min(0).max(3),
    /** Valhalla truck costing preferences, 0 (avoid) .. 1 (prefer). Hard limits come from the TruckProfile. */
    truckCosting: z.object({
      useHighways: z.number().min(0).max(1),
      useTolls: z.number().min(0).max(1),
      useLivingStreets: z.number().min(0).max(1),
      useTracks: z.number().min(0).max(1),
      /** km/h cap applied to ETA calculations; null = engine default. */
      topSpeedKph: z.number().positive().nullable(),
    }),
  }),
  /**
   * Base map tiles. `source` and `delivery` can be flipped per deployment (TILE_SOURCE /
   * TILE_DELIVERY env vars) without a code change or an app release: the app reads
   * GET /tiles/config at launch.
   */
  tiles: z.object({
    source: z.enum(['maptiler', 'self-hosted', 'mock']),
    delivery: z.enum(['proxy', 'direct']),
    maptiler: z.object({
      baseUrl: z.string().url(),
      styleId: z.string().min(1),
      /**
       * Satellite style for the preview's aerial view (MapTiler "Satellite Hybrid", map id
       * hybrid-v4 — linked from maptiler.com/maps, read 2026-12-06). Null = no aerial view.
       */
      aerialStyleId: z.string().min(1).nullable(),
      /**
       * MapTiler Cloud Terms §6: proxying needs MapTiler's written approval. Pilot/prod refuse to
       * start in proxy mode until this holds the approval reference (e.g. ticket / contract id).
       */
      proxyApprovalRef: z.string().min(1).nullable(),
      /** Cloud Terms §6: bulk tile download (route prefetch) needs a written agreement. */
      bulkDownloadAgreementRef: z.string().min(1).nullable(),
      /**
       * How MapTiler counts one request of each kind for request-billed integrations
       * (docs "Map usage: Sessions vs requests", read 2026-11-06). Kinds the table doesn't list
       * (sprites, other) are counted as 1 to stay conservative.
       */
      requestWeights: z.object({
        vector_tile: z.number().nonnegative(),
        raster_tile_512: z.number().nonnegative(),
        raster_tile_256: z.number().nonnegative(),
        style: z.number().nonnegative(),
        tilejson: z.number().nonnegative(),
        font: z.number().nonnegative(),
        sprite: z.number().nonnegative(),
        other: z.number().nonnegative(),
      }),
    }),
    selfHosted: z.object({
      /** Path of the style document on the self-hosted tile server. */
      stylePath: z.string().min(1),
      /** Our own OSM-derived tiles may be cached server-side (ODbL; see rights registry `osm`). */
      serverCacheTtlSeconds: z.number().int().nonnegative(),
    }),
    deviceCache: z.object({
      /** On-device ambient tile cache (single-user cache — allowed by MapTiler Cloud Terms §5). */
      ambientCacheBytes: positiveInt,
      /** Cache-Control max-age (private) we send for tiles, fonts and sprites. */
      tileMaxAgeSeconds: z.number().int().nonnegative(),
      styleMaxAgeSeconds: z.number().int().nonnegative(),
    }),
    prefetch: z.object({
      corridorBufferM: z.number().positive(),
      corridorChunkM: z.number().positive(),
      destinationRadiusM: z.number().positive(),
      minZoom: z.number().int().min(0).max(22),
      maxZoom: z.number().int().min(0).max(22),
      maxTilesPerPack: positiveInt,
      maxPacks: positiveInt,
    }),
    /** Test day: our billable-request count must be within this fraction of the provider dashboard. */
    reconcileTolerance: z.number().min(0).max(1),
    /** Our map-session definition (mirrors MapTiler's: ends after 6 h or 10,000 requests). */
    session: z.object({ maxDurationSeconds: positiveInt, maxRequests: positiveInt }),
  }),
  analytics: z.object({
    /** Usage counters are buffered in memory and written to Postgres this often. */
    flushIntervalSeconds: positiveInt,
  }),
  /** How requests are tied to an account (profiles are stored per account). */
  auth: z.object({
    /**
     * dev-header: trust an `x-account-id` header — local dev and tests ONLY.
     * token: real sign-in (not built yet) — every account-scoped call answers 501 until it is.
     */
    mode: z.enum(['dev-header', 'token']),
  }),
  profiles: z.object({
    /** Saved truck profiles per account (several tractors / loads). */
    maxPerAccount: positiveInt,
  }),
  rights: z.object({
    /** Allow sources whose rights entry is still "unverified". Must be false in pilot/prod. */
    allowUnverified: z.boolean(),
  }),
  /**
   * Phase 14: limited launch (docs/GO_LIVE.md). The stage, and where turn-by-turn may run. Pilot and
   * prod start at CLOSED_BETA; every later stage needs its approval recorded below, and pilot / prod
   * refuse to start without it.
   */
  rollout: z.object({
    stage: RolloutStageSchema,
    /** Covered corridors / launched regions (repo-relative). Turn-by-turn only inside them. */
    coverageFile: z.string().min(1),
    /** Safety pull-backs (repo-relative): planning-only until lifted with evidence. */
    pullbacksFile: z.string().min(1),
    /** Camera embed audits (repo-relative): only audited AUTHORIZED_EMBED cameras are embedded. */
    cameraAuditFile: z.string().min(1),
    /** false = turn-by-turn on every route (dev / test only — pilot / prod refuse to start). */
    requireCoverage: z.boolean(),
    /** false = registry AUTHORIZED_EMBED cameras embed without an audit (dev / test only). */
    requireCameraAudit: z.boolean(),
    /** Route geometry is checked against coverage and pull-backs at least every this many metres. */
    sampleSpacingM: z.number().positive().max(500),
    /** The files are re-read this often, so a pull-back takes effect without a restart. */
    reloadSeconds: positiveInt,
    /**
     * Who approved each stage after the closed beta, and the evidence: PILOT = the go-live gate
     * passed (`npm run gate -- --json` report); FEATURE_EXPANSION = the nav + port pilot judged
     * stable; NATIONAL = the first state's region entry and its review.
     */
    stageApprovals: z.object({
      PILOT: z.object({ approvedAt: z.iso.date(), approvedBy: z.string().min(1), evidenceRef: z.string().min(1) }).nullable(),
      FEATURE_EXPANSION: z.object({ approvedAt: z.iso.date(), approvedBy: z.string().min(1), evidenceRef: z.string().min(1) }).nullable(),
      NATIONAL: z.object({ approvedAt: z.iso.date(), approvedBy: z.string().min(1), evidenceRef: z.string().min(1) }).nullable(),
    }),
  }),
  paths: z.object({
    /** Relative to repo root unless absolute. */
    dataDir: z.string(),
    routingDataVersionFile: z.string(),
  }),
  /** Phase 13: operations — shared metering, readiness, alerts, reports, backups. */
  ops: z.object({
    /** Each process buffers metered calls and syncs them with the shared meter table this often. */
    meter: z.object({ syncIntervalSeconds: positiveInt }),
    readiness: z.object({
      /** The API re-runs the readiness checks (DB, routing + extract version, rights, safety) this often. */
      checkIntervalSeconds: positiveInt,
      /**
       * Before the API is first ready, a DB / routing failure younger than this is a dependency
       * still starting: /ready says not-ready at once, the alert waits. 0 = alert at once.
       */
      startupGraceSeconds: seconds,
      /**
       * true (pilot / prod): until the startup sequence first passes, nothing but /health, /ready
       * and the ops endpoints is served. false (dev): the sequence runs and gates route planning
       * and validation exactly the same, but the map, profiles and the rest are served meanwhile,
       * so the app can be worked on before a routing graph is built.
       */
      holdAllUntilReady: z.boolean(),
    }),
    alerts: z.object({
      /** The same alert (same key) is not re-sent within this many minutes. Budget thresholds: once a month. */
      repeatAfterMinutes: positiveInt,
      webhookTimeoutMs: positiveInt,
      /** How often the worker sweeps for stale feeds, budget thresholds and the moderation backlog. */
      checkIntervalSeconds: positiveInt,
      /** An authorized camera source with no successful fetch for this long (while in use) is stale. */
      cameraSourceStaleSeconds: positiveInt,
    }),
    reports: z.object({
      /** How often the worker checks whether yesterday's summary / last week's report is due. */
      checkIntervalSeconds: positiveInt,
      /** Safety rejections: list this many top hazards in the daily summary. */
      topHazards: positiveInt,
    }),
    backups: z.object({
      /** Daily pg_dump backups by the worker (pilot / prod). Needs pg_dump in the image. */
      enabled: z.boolean(),
      /** Relative to the repo root unless absolute (a volume in compose). */
      dir: z.string().min(1),
      retentionDays: positiveInt,
      intervalSeconds: positiveInt,
      /** Directory holding pg_dump / pg_restore; null = on PATH. */
      pgBinDir: z.string().min(1).nullable(),
      /**
       * Tables whose ROWS never go into a backup: raw individual data with its own short retention
       * (Phase 11 GPS points). A backup must not outlive the retention it would bypass.
       */
      excludeTableData: z.array(z.string().regex(/^[a-z_][a-z0-9_]*$/)),
      /** After each backup, restore it into a scratch database and check it (needs CREATEDB). */
      restoreDrillAfterBackup: z.boolean(),
    }),
  }),
});

export type AppConfig = z.infer<typeof configSchema>;

export type DeepPartial<T> = T extends readonly (infer _U)[]
  ? T
  : T extends object
    ? { [K in keyof T]?: DeepPartial<T[K]> }
    : T;

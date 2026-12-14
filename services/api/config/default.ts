import type { AppConfig } from './types.js';

/**
 * Baseline values shared by every environment. Override per-environment in dev.ts / pilot.ts /
 * prod.ts / test.ts. Values are starting points for the pilot, not tuned figures — every change
 * after Phase 13 should cite metered actuals.
 */
export const defaults: Omit<AppConfig, 'environment'> = {
  server: {
    host: '0.0.0.0',
    port: 8080,
    bodyLimitBytes: 1_048_576,
    requestTimeoutMs: 15_000,
    publicBaseUrl: 'http://localhost:8080',
  },
  providers: {
    routing: 'valhalla',
    tolls: 'mock',
    imagery: 'mock',
    imageryFallback: 'none',
  },
  requiredEnv: ['DATABASE_URL', 'REDIS_URL'],
  cache: {
    backend: 'redis',
    ttlSeconds: {
      tolls: 86_400, // tolls change rarely; one metered call per route-shape × truck × departure bucket per day — only where the provider's terms allow caching (the rights registry caps it; Tollsmart: 0)
      traffic: 120,
      cameras: 60, // unused: camera stills are cached per camera for its registered refresh interval (see `cameras`)
      // Google Street View content may not be cached (only panorama IDs); the rights ceiling is 0 anyway.
      imagery: 0,
      imagery_metadata: 0,
      // Mapillary search results + images: one day, so a creator's deletion or a privacy re-blur
      // reaches drivers within a day.
      mapillary: 86_400,
      tiles: 604_800,
      feeds511: 300,
      facilities: 3_600,
      route: 300,
    },
    memoryMaxEntries: 10_000,
    keyPrefix: 'dv:',
  },
  rateLimits: {
    windowSeconds: 60,
    perDevice: {
      route: 20,
      tolls: 10,
      traffic: 60,
      cameras: 60,
      facilities: 60,
      tiles: 1_200,
      default: 120,
    },
  },
  budgets: {
    monthlyUsd: {
      total: null,
      tolls: null,
      traffic: null,
      cameras: null,
      imagery: null,
      imagery_metadata: null,
      mapillary: null,
      tiles: null,
      feeds511: null,
    },
    unitCostUsd: {
      tolls: null,
      traffic: null,
      cameras: null,
      // Google Static Street View (SKU 9BD0-A2EE-44C3): $7.00 per 1,000 for 10,001–100,000 events / month
      // (developers.google.com/maps/billing-and-pricing/pricing, updated 2026-11-19). Ignores the
      // 10,000 free monthly events → an upper-bound estimate.
      imagery: 7 / 1000,
      // Street View metadata: free, unlimited (SKU 3168-48A9-5C8C).
      imagery_metadata: 0,
      // Mapillary API: no charge (rate-limited: search 10,000 / min, entity 60,000 / min per app).
      mapillary: 0,
      // MapTiler Flex: $0.15 per 1,000 extra API requests (maptiler.com/cloud/pricing, read 2026-11-06).
      // Per *billable* request. Ignores the 500k included requests → an upper-bound estimate.
      tiles: 0.15 / 1000,
      feeds511: null,
    },
    // Phase 13: hosting / monitoring are not priced yet (docs/COSTS.md §3: unverified).
    fixedMonthlyUsd: null,
    alertFractions: [0.5, 0.8, 1.0],
    dailyCallAlert: {
      tolls: 500,
      traffic: null,
      cameras: null,
      imagery: 200,
      imagery_metadata: null,
      mapillary: null,
      tiles: null,
      feeds511: null,
    },
    // At 100 % of the total budget the ladder starts: Street View fallback off, then (5 % later) tile
    // prefetch off, then (10 % later) camera refreshes slowed. Each later step only fires if spend
    // keeps rising after the earlier ones. Routing, safety validation and traffic never degrade.
    degradation: [
      { step: 'STREET_VIEW_FALLBACK_OFF', atFraction: 1.0 },
      { step: 'TILE_PREFETCH_OFF', atFraction: 1.05 },
      { step: 'CAMERA_REFRESH_SLOWED', atFraction: 1.1 },
    ],
    cameraRefreshSlowdownFactor: 4,
    // Circuit breaker above the ladder: priced metered calls stop (cache only).
    hardStopAtFraction: 1.25,
  },
  safety: {
    clearanceMarginM: 0.15, // ~6 in above the declared height
    clearanceWarnBandM: 0.3,
    weightMarginKg: 0,
    hazardMatchRadiusM: 25,
    lineMatch: { radiusM: 12, sampleStepM: 5, minCoverageM: 40, minCoverageFraction: 0.5 },
    // Official (state DOT) data can clear a structure; municipal data clears too; OSM tags alone never do.
    minConfidenceToClear: 'MEDIUM',
    staleSourceDays: 3650,
    requireRestrictionData: false,
  },
  traffic: {
    feeds: [
      {
        id: 'ny511',
        adapter: 'ny511-events-v2',
        name: '511NY traffic events',
        attribution: 'powered by 511NY',
        enabled: true,
        pollSeconds: 60,
        // 511NY developer help: "Throttling is enabled. 10 calls every 60 seconds." One events call per poll.
        rateLimit: { calls: 10, perSeconds: 60 },
        rightsId: 'ny511',
        options: { baseUrl: 'https://511ny.org', keyEnv: 'NY511_API_KEY' },
      },
      {
        id: 'nj511',
        adapter: 'nj511-rss',
        name: '511NJ incidents + construction (RSS)',
        attribution: 'Source: 511NJ',
        enabled: true,
        // The RSS channel advertises <ttl>1</ttl> (minutes); two feeds per poll, once a minute.
        pollSeconds: 60,
        rateLimit: { calls: 2, perSeconds: 60 },
        rightsId: 'nj511-rss',
        options: {
          incidentsUrl: 'https://511nj.org/client/rest/rss/RSSActiveIncidents',
          constructionUrl: 'https://511nj.org/client/rest/rss/RSSActiveConstruction',
        },
      },
    ],
    feedStaleSeconds: 300,
    pollInProcess: true,
    lockTtlSeconds: 90,
    corridorBufferM: 150,
    reroute: { minSeverity: 'MAJOR', blockingTriggers: true },
    maxAvoid: 5,
  },
  tolls: {
    departureBucketSeconds: 900, // same as routing: a cached route maps to one toll estimate
    failureBackoffSeconds: 120,
    quotaBackoffSeconds: 3_600,
  },
  hazardReports: {
    maxPerAccountPerDay: 20,
  },
  imagery: {
    searchRadiusM: 50,
    nearM: 30,
    oldAfterDays: 730, // two years
    maxImages: 3,
    timeoutMs: 8_000,
    maxImageBytes: 2_000_000,
    mapillary: { baseUrl: 'https://graph.mapillary.com', limit: 5 },
    google: { baseUrl: 'https://maps.googleapis.com', size: '640x400', fovDeg: 90, proxyApprovalRef: null },
  },
  contributions: {
    confirmationsToVerify: 2,
    decayAfterDays: 365, // 12 months without a confirmation → back to UNVERIFIED
    conditionTtlSeconds: 72 * 3_600,
    conditionCorroborations: 2,
    revalidateAfterDays: 30,
    perAccountPerDay: { photos: 10, newAccountPhotos: 3, notes: 5, conditions: 10, validations: 50 },
    operatorFlagsPerFacilityPerDay: 20,
    photo: {
      maxUploadBytes: 8 * 1024 * 1024,
      maxPixels: 40_000_000,
      maxDimensionPx: 1_600,
      jpegQuality: 80,
      redactionPadding: 0.15,
      redactionBlurSigma: 30,
      exifMaxDistanceM: 300,
      oldCaptureDays: 365,
    },
    // Fail closed: no detector chosen yet → photo uploads are refused (notes and conditions still work).
    redaction: { detector: 'none' },
    originals: { retain: false, reason: null, maxDays: 7 },
    storage: { backend: 'file', dir: 'var/contributions' },
    // Ships empty: every zone needs a source (see data/no-photo-zones/README.md).
    noPhotoZoneFiles: ['data/no-photo-zones/zones.json'],
    moderationSlaHours: 24,
    maintenanceIntervalSeconds: 3_600,
  },
  ports: {
    // Ships empty: every terminal record needs a source and a last-verified date (data/ports/README.md).
    directoryFiles: ['data/ports/terminals.json'],
    staleAfterDays: 30,
    cameraRadiusM: 3_000,
    // No terminal status feed has verified display rights: terminals' own pages are linked, not shown.
    statusProvider: 'none',
    waits: {
      windowMinutes: 120,
      staleWindowMinutes: 360,
      freshMinutes: 30,
      highMinSamples: 8,
      mediumMinSamples: 3,
      minGpsTrips: 3,
      weights: { GEOFENCE_DWELL: 1, DRIVER_GATE_TIMES: 0.8, DRIVER_REPORT: 0.5, TERMINAL_FEED: 0.25 },
      correctionWindowMinutes: 45,
      roundMinutes: 5,
      maxWaitMinutes: 600,
    },
    tracking: {
      zoneRadiusM: 2_000,
      queueRadiusM: 800,
      gateRadiusM: 75,
      minPoints: 3,
      maxSessionHours: 8,
      rawRetentionDays: 30,
    },
    limits: { gateEvents: 20, waitReports: 10, corrections: 10, trackingSessions: 6 },
    maintenanceIntervalSeconds: 3_600,
  },
  sponsored: {
    enabled: true,
    // THE context rule (Phase 12): a sponsored listing appears only in a context its category is mapped to.
    contextCategories: {
      FUEL_STOP: ['TRUCK_STOP', 'FUEL_CARD'],
      PORT_MOVE: ['CONTAINER_YARD', 'CHASSIS_PROVIDER'],
      FACILITY_VIEW: ['TRUCK_PARKING', 'REPAIR_SERVICE'],
      BREAKDOWN: ['MOBILE_MECHANIC', 'TIRE_SERVICE'],
      SERVICE_SEARCH: ['WAREHOUSE', 'TRUCK_SERVICE'],
    },
    directoryContexts: {
      FUEL: ['FUEL_STOP'],
      PARKING: ['SERVICE_SEARCH', 'FACILITY_VIEW'],
      REPAIR: ['SERVICE_SEARCH', 'BREAKDOWN', 'FACILITY_VIEW'],
      TIRE: ['SERVICE_SEARCH', 'BREAKDOWN'],
      YARD: ['PORT_MOVE'],
    },
    directory: {
      // Ships empty: every organic place needs a source and a rights entry (data/services/README.md).
      placeFiles: ['data/services/places.json'],
      searchRadiusM: 25_000,
      maxResults: 20,
      maxSponsored: 2,
      clearlyMoreRelevantRatio: 1.5,
      distanceHalfScoreKm: 5,
    },
    pins: { maxPerView: 10 },
    dedupe: { impressionMinutes: 24 * 60, detailViewMinutes: 60, inquiryMinutes: 60 },
    nonBillableDeviceIds: [],
  },
  metrics: {
    activityRetentionDays: 400, // ~13 months: this month vs the same month last year
    freeModelAssessment: null,
    maintenanceIntervalSeconds: 3_600,
  },
  preview: {
    aerialZoom: 17,
    conditionsMaxAgeSeconds: 6 * 3_600,
  },
  cameras: {
    registryFiles: ['data/cameras/registry.json'],
    disabledSources: [],
    // 511NY FAQ: images refresh "in some cases every 30 seconds and in others every 60 seconds or more";
    // NJDOT: "refreshed approximately every 30 seconds". Nothing is fetched faster than that.
    minRefreshIntervalSeconds: 30,
    corridorBufferM: 300,
    maxCorridorResults: 30,
    conditionRadiusM: 400,
    maxImageAgeSeconds: 900, // a 15-minute-old image is history, not conditions
    maxImageBytes: 2_000_000,
    fetchTimeoutMs: 8_000,
    peerWaitMs: 3_000,
    peerPollMs: 150,
  },
  refresh: {
    feeds511Seconds: 300,
    facilitiesSeconds: 86_400,
    waitTimesSeconds: 300,
  },
  routing: {
    timeoutMs: 10_000,
    defaultValhallaUrl: 'http://localhost:8002',
    departureBucketSeconds: 900,
    cacheCoordDecimals: 5,
    // Up to 3 alternates so the safety layer can reject an unsafe primary and promote a safe one.
    alternates: 3,
    engineMaxAlternates: 3,
    truckCosting: {
      useHighways: 1.0, // drayage: prefer highways over local streets
      useTolls: 0.5, // neutral until per-trip toll preference lands
      useLivingStreets: 0.0, // avoid residential "living streets"
      useTracks: 0.0, // never route a container rig onto tracks
      topSpeedKph: 100, // ~62 mph — realistic loaded-rig ETA
    },
  },
  tiles: {
    source: 'maptiler',
    delivery: 'proxy',
    maptiler: {
      baseUrl: 'https://api.maptiler.com/',
      styleId: 'streets-v2',
      aerialStyleId: 'hybrid-v4',
      proxyApprovalRef: null,
      bulkDownloadAgreementRef: null,
      requestWeights: {
        vector_tile: 1,
        raster_tile_512: 4,
        raster_tile_256: 1,
        style: 0, // "TileJSONs, Style JSONs, Fonts … Free"
        tilejson: 0,
        font: 0,
        sprite: 1, // not listed by MapTiler — counted conservatively
        other: 1,
      },
    },
    selfHosted: {
      stylePath: 'styles/drayvision/style.json',
      serverCacheTtlSeconds: 86_400,
    },
    deviceCache: {
      ambientCacheBytes: 256 * 1024 * 1024, // working-area cache: a few metro areas at street zooms
      tileMaxAgeSeconds: 7 * 86_400,
      styleMaxAgeSeconds: 3_600,
    },
    prefetch: {
      corridorBufferM: 500,
      // A rectangular pack's corner can sit up to chunk/2 + √2·buffer off the route (diagonal worst
      // case): 1 km chunks + 500 m buffer → ≤ ~1.2 km. Shorter chunks hug tighter but need more packs.
      corridorChunkM: 1_000,
      destinationRadiusM: 1_500,
      minZoom: 10,
      maxZoom: 16,
      maxTilesPerPack: 2_000,
      maxPacks: 80, // 1 km chunks → covers an ~80 km drayage leg (+ destination)
    },
    reconcileTolerance: 0.02, // ±2 %: clock skew at the day boundary + in-flight requests
    session: { maxDurationSeconds: 6 * 3_600, maxRequests: 10_000 },
  },
  analytics: {
    flushIntervalSeconds: 30,
  },
  auth: {
    mode: 'dev-header',
  },
  profiles: {
    maxPerAccount: 20,
  },
  rights: {
    allowUnverified: true,
  },
  // Phase 14: everything starts in the closed beta, turn-by-turn only on covered corridors. The
  // data files ship empty: until corridors are verified and listed, every route is planning-only.
  rollout: {
    stage: 'CLOSED_BETA',
    coverageFile: 'data/rollout/coverage.json',
    pullbacksFile: 'data/rollout/pullbacks.json',
    cameraAuditFile: 'data/rollout/camera-audit.json',
    requireCoverage: true,
    requireCameraAudit: true,
    sampleSpacingM: 50,
    reloadSeconds: 30,
    stageApprovals: { PILOT: null, FEATURE_EXPANSION: null, NATIONAL: null },
  },
  paths: {
    dataDir: 'data',
    routingDataVersionFile: 'services/routing/data-version.json',
  },
  ops: {
    meter: { syncIntervalSeconds: 10 },
    readiness: { checkIntervalSeconds: 15, startupGraceSeconds: 0, holdAllUntilReady: true },
    alerts: { repeatAfterMinutes: 60, webhookTimeoutMs: 5_000, checkIntervalSeconds: 60, cameraSourceStaleSeconds: 900 },
    reports: { checkIntervalSeconds: 900, topHazards: 5 },
    backups: {
      enabled: false,
      dir: 'var/backups',
      retentionDays: 30,
      intervalSeconds: 86_400,
      pgBinDir: null,
      // Phase 11 raw individual data (opt-in trip GPS, gate arrivals): structure only, never rows.
      excludeTableData: ['port_trace_points', 'port_tracking_sessions', 'port_gate_events'],
      restoreDrillAfterBackup: false,
    },
  },
};

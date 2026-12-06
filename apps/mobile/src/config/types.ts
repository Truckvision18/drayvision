export type MobileEnvironment = 'dev' | 'pilot' | 'prod';

/**
 * Every tunable number the app uses. Values live in config, never inline in components.
 * Per-environment overrides: src/config/index.ts.
 */
export interface MobileConfig {
  environment: MobileEnvironment;
  api: {
    /** Our API only. The app never calls a metered provider directly. */
    baseUrl: { ios: string; android: string };
    timeoutMs: number;
  };
  map: {
    /** Initial camera before we have a GPS fix: [lng, lat]. */
    initialCenter: [number, number];
    initialZoom: number;
    minZoom: number;
    maxZoom: number;
    /** Overlay layers on when the app starts (the driver can toggle them). */
    defaultLayers: { hazards: boolean; traffic: boolean; cameras: boolean; facilities: boolean; sponsored: boolean };
    /** Wait this long after the map stops moving before fetching overlay data for the new view. */
    overlayFetchDebounceMs: number;
  };
  /** Voice guidance (platform TTS for the pilot). */
  voice: {
    language: string;
    /** Speech rate (platform scale; 1 = normal). */
    rate: number;
    /** A prompt that waited longer than this is dropped, never spoken late. */
    staleAfterMs: number;
    maxPending: number;
    /** If the TTS engine never reports an utterance finished, give up after base + per-char ms. */
    maxUtteranceMs: number;
    msPerChar: number;
  };
  /** Developer / pilot test-day tools. */
  debug: {
    /** Show the map usage panel (sessions / requests vs. the provider dashboard). */
    mapUsagePanel: boolean;
  };
  /** Live traffic while navigating (Phase 7). */
  traffic: {
    /** How often the app asks our API what's ahead on the route. */
    navPollSeconds: number;
    /** Severe items further ahead than this (m) are not bannered yet. */
    bannerLookaheadM: number;
    /** A detour is only offered if it stays at least this far (m) from the avoided item. */
    detourClearanceM: number;
  };
  /** Traffic cameras (Phase 8). Images come only from our API, which caches each source. */
  cameras: {
    /** Re-ask our API for the cameras along a route this often while the list is open (condition summaries change). */
    corridorRefreshSeconds: number;
    /**
     * Never ask for a camera's still sooner than this, whatever the server says. A guard against
     * a hot loop: the server already sets next_refresh_at from the source's refresh interval.
     */
    minStillRefreshMs: number;
    /** Re-render the "n min ago" label this often while an image is on screen. */
    ageTickSeconds: number;
  };
  /** Parked / moving detection gate (Phases 8, 9, 12). */
  safety: {
    /** Above this speed (m/s) a sample counts as moving. */
    movingSpeedMps: number;
    /** Below this speed (m/s) a sample counts as stationary. */
    parkedSpeedMps: number;
    /** Continuous moving time needed to switch to MOVING. */
    movingConfirmSeconds: number;
    /** Continuous stationary time needed to switch to PARKED. */
    parkedDwellSeconds: number;
    /** GPS samples worse than this horizontal accuracy (m) are ignored. */
    maxAccuracyM: number;
    /** With no fresh sample for this long, fall back to UNKNOWN (treated as moving). */
    staleAfterSeconds: number;
  };
  /** Turn-by-turn (Phases 4–5). */
  navigation: {
    /** Cross-track distance (m) beyond which a fix counts as off-route. */
    offRouteThresholdM: number;
    /** Off-route must persist this long before we reroute (filters GPS jitter). */
    offRouteConfirmSeconds: number;
    /** Remaining distance (m) at which the trip counts as arrived. */
    arrivalRadiusM: number;
    /** Distances (m) before a maneuver at which to announce it, largest first. */
    announceAtM: number[];
    /** Fixes with worse horizontal accuracy (m) are ignored for progress / off-route. */
    maxAccuracyM: number;
    /** How far (m) behind the last snapped position a fix may snap (GPS jitter, not U-turns). */
    snapBacktrackM: number;
    /** Minimum time between reroute requests. */
    rerouteMinIntervalSeconds: number;
  };
  /** NY/NJ port intelligence (Phase 11). */
  ports: {
    /** Re-ask our API for the terminal list / waits this often while the Port tab is open. */
    waitRefreshSeconds: number;
    /**
     * Opt-in trip sharing. Only positions inside the session's zone are kept on the phone for
     * sending, at most one per `trackingSampleSeconds`, and only when the fix is at least this accurate.
     */
    trackingSampleSeconds: number;
    trackingMaxAccuracyM: number;
    /** Send waiting positions once this many are buffered, or every `trackingFlushSeconds`. */
    trackingBatchPoints: number;
    trackingFlushSeconds: number;
    /** Positions held while offline; the oldest are dropped beyond this. */
    trackingMaxBuffered: number;
  };
  /**
   * Account identity. Real sign-in isn't built yet: dev builds send this id as `x-account-id`
   * (the API only accepts that header in dev/test). There is deliberately NO default truck
   * profile here — routing waits until the driver has a complete profile of their own.
   */
  account: { devAccountId: string | null };
  /** On-device cache of server data. */
  deviceCache: {
    /** How long a cached route response may be reused for the same trip and profile version. */
    routeTtlSeconds: number;
    /** Max cached route responses kept on the device. */
    maxRoutes: number;
    /** Origins within this many decimal degrees (~11 m per 0.0001) share a cache entry. */
    originRoundingDecimals: number;
  };
  refresh: {
    trafficSeconds: number;
    camerasSeconds: number;
    facilitiesSeconds: number;
    restrictionsSeconds: number;
    sponsoredSeconds: number;
    /** Refetch /tiles/config this often while the app is open (also on every foreground). */
    tileConfigSeconds: number;
  };
}

export type DeepPartial<T> = T extends readonly unknown[] ? T : T extends object ? { [K in keyof T]?: DeepPartial<T[K]> } : T;

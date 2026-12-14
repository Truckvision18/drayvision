import { Platform } from 'react-native';
import { BUILD_ENV } from './buildEnv';
import type { DeepPartial, MobileConfig, MobileEnvironment } from './types';

export type { MobileConfig, MobileEnvironment } from './types';

const defaults: MobileConfig = {
  environment: 'dev',
  api: {
    // Android emulator reaches the host's localhost via 10.0.2.2.
    baseUrl: { ios: 'http://localhost:8080', android: 'http://10.0.2.2:8080' },
    timeoutMs: 15_000,
  },
  map: {
    initialCenter: [-74.15, 40.68], // Port Newark / Elizabeth area
    initialZoom: 10,
    minZoom: 3,
    maxZoom: 19,
    defaultLayers: { hazards: true, traffic: true, cameras: false, facilities: true, sponsored: true },
    defaultKindLayers: { parking: true, scales: true },
    overlayFetchDebounceMs: 600,
  },
  phone: {
    edgeInset: 16,
    gap: 8,
    topGap: 4,
    bottomGap: 8,
    minTarget: 44,
    statusRowHeight: 44,
    searchHeight: 52,
    searchFontSize: 17,
    bannerHeight: 64,
    tabBarHeight: 60,
    minFontSize: 12,
    control: { size: 44, labelHeight: 16, spacing: 6, cellWidth: 56 },
    attributionHeight: 18,
    sheet: { peek: 178, halfFraction: 0.47, minStep: 40, handleHeight: 36, sideInset: 8, flingVelocity: 0.5, tapSlop: 6, overdrag: 24 },
    spring: { responseSeconds: 0.42, restDistance: 0.5, restVelocity: 0.02 },
    reportCardMinHeight: 84,
    liveStatusSeconds: 120,
  },
  voice: { language: 'en-US', rate: 0.5, staleAfterMs: 8_000, maxPending: 3, maxUtteranceMs: 3_000, msPerChar: 90 },
  debug: { mapUsagePanel: true },
  traffic: { navPollSeconds: 60, bannerLookaheadM: 16_000, detourClearanceM: 150 },
  cameras: { corridorRefreshSeconds: 120, minStillRefreshMs: 1_000, ageTickSeconds: 15 },
  safety: {
    movingSpeedMps: 2.2, // ~5 mph
    parkedSpeedMps: 0.5,
    movingConfirmSeconds: 3,
    parkedDwellSeconds: 10,
    maxAccuracyM: 50,
    staleAfterSeconds: 15,
  },
  navigation: {
    offRouteThresholdM: 40,
    offRouteConfirmSeconds: 4,
    arrivalRadiusM: 50,
    announceAtM: [800, 300, 60],
    maxAccuracyM: 50,
    snapBacktrackM: 30,
    rerouteMinIntervalSeconds: 10,
  },
  ports: { waitRefreshSeconds: 120, trackingSampleSeconds: 10, trackingMaxAccuracyM: 50, trackingBatchPoints: 10, trackingFlushSeconds: 60, trackingMaxBuffered: 500 },
  account: { devAccountId: 'dev-device-account' },
  deviceCache: {
    routeTtlSeconds: 300,
    maxRoutes: 20,
    originRoundingDecimals: 3, // ~110 m
  },

  refresh: {
    trafficSeconds: 120,
    camerasSeconds: 60,
    facilitiesSeconds: 3_600,
    restrictionsSeconds: 3_600,
    sponsoredSeconds: 3_600,
    tileConfigSeconds: 900,
  },
};

const overrides: Record<MobileEnvironment, DeepPartial<MobileConfig>> = {
  dev: {},
  pilot: {
    account: { devAccountId: null }, // pilot needs real sign-in; never a shared dev id
    api: { baseUrl: { ios: 'https://pilot-api.drayvision.invalid', android: 'https://pilot-api.drayvision.invalid' } },
  },
  prod: {
    account: { devAccountId: null },
    debug: { mapUsagePanel: false },
    api: { baseUrl: { ios: 'https://api.drayvision.invalid', android: 'https://api.drayvision.invalid' } },
  },
};

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function deepMerge<T>(base: T, over: unknown): T {
  if (!isObj(base) || !isObj(over)) return (over === undefined ? base : over) as T;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) {
    if (v !== undefined) out[k] = isObj(v) && isObj(out[k]) ? deepMerge(out[k], v) : v;
  }
  return out as T;
}

export function buildConfig(env: MobileEnvironment, extra: DeepPartial<MobileConfig> = {}): MobileConfig {
  return deepMerge(deepMerge({ ...defaults, environment: env }, overrides[env]), extra);
}

export const config: MobileConfig = buildConfig(BUILD_ENV);

export function apiBaseUrl(c: MobileConfig = config): string {
  return Platform.OS === 'android' ? c.api.baseUrl.android : c.api.baseUrl.ios;
}

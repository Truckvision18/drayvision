import { describe, expect, it } from 'vitest';
import { deepMerge, ENVIRONMENTS, keysEnvironmentProblem, loadConfig, missingRequiredEnv, resolveEnvironment } from '../config/index.js';
import { PROD_BUDGET } from './helpers.js';

describe('config', () => {
  it.each(ENVIRONMENTS)('loads and validates the %s environment', (env) => {
    const c = loadConfig(env, env === 'prod' ? PROD_BUDGET : {}, {});
    expect(c.environment).toBe(env);
    expect(c.cache.ttlSeconds.tolls).toBeGreaterThan(0);
  });

  it('test env mocks every provider and needs no keys', () => {
    const c = loadConfig('test', {}, {});
    const { imageryFallback, ...providers } = c.providers;
    expect(Object.values(providers).every((p) => p === 'mock')).toBe(true);
    expect(imageryFallback).toBe('none');
    expect(missingRequiredEnv(c, {})).toEqual([]);
  });

  it('pilot and prod refuse unverified rights and require live keys', () => {
    for (const env of ['pilot', 'prod'] as const) {
      const c = loadConfig(env, PROD_BUDGET, {});
      expect(c.rights.allowUnverified).toBe(false);
      expect(missingRequiredEnv(c, {})).toEqual(expect.arrayContaining(['MAPTILER_KEY', 'TOLLSMART_API_KEY', 'NY511_API_KEY']));
    }
  });

  it('pilot budget is the top of the preliminary planning range', () => {
    expect(loadConfig('pilot', {}, {}).budgets.monthlyUsd.total).toBe(2500);
  });

  it('per-environment overrides beat defaults; extra overrides beat both', () => {
    const c = loadConfig('dev', { safety: { clearanceMarginM: 0.5 } }, {});
    expect(c.safety.clearanceMarginM).toBe(0.5);
    expect(c.safety.hazardMatchRadiusM).toBe(25); // untouched default survives
  });

  it('rejects invalid values loudly', () => {
    expect(() => loadConfig('dev', { server: { port: 70_000 } }, {})).toThrow(/server.port/);
  });

  it('rejects unknown environments', () => {
    expect(() => resolveEnvironment('staging')).toThrow(/DRAYVISION_ENV/);
  });

  it('treats blank env vars as missing', () => {
    const c = loadConfig('dev', {}, {});
    expect(missingRequiredEnv(c, { DATABASE_URL: 'x', REDIS_URL: 'y', MAPTILER_KEY: '  ' })).toEqual(['MAPTILER_KEY']);
  });

  it('deepMerge replaces arrays rather than concatenating', () => {
    expect(deepMerge({ a: [1, 2], b: { c: 1 } }, { a: [3] })).toEqual({ a: [3], b: { c: 1 } });
  });
});

describe('Phase 13: environments are fully separate — keys and budgets', () => {
  it('prod refuses to load without its own monthly budget (pilot has one; dev / test may run without)', () => {
    expect(() => loadConfig('prod', {}, {})).toThrow(/budgets\.monthlyUsd\.total: prod needs its own monthly budget/);
    expect(loadConfig('prod', PROD_BUDGET, {}).budgets.monthlyUsd.total).toBe(2_500);
    expect(loadConfig('pilot', {}, {}).budgets.monthlyUsd.total).toBe(2_500);
    expect(() => loadConfig('pilot', { budgets: { monthlyUsd: { total: null } } }, {})).toThrow(/pilot needs its own monthly budget/);
    expect(loadConfig('dev', {}, {}).budgets.monthlyUsd.total).toBe(50);
  });

  it('pilot / prod refuse keys that belong to another environment', () => {
    const pilot = loadConfig('pilot', {}, {});
    expect(pilot.requiredEnv).toContain('DRAYVISION_KEYS_ENV');
    expect(keysEnvironmentProblem(pilot, { DRAYVISION_KEYS_ENV: 'pilot' })).toBeNull();
    expect(keysEnvironmentProblem(pilot, { DRAYVISION_KEYS_ENV: 'prod' })).toMatch(/DRAYVISION_KEYS_ENV is "prod" but DRAYVISION_ENV is "pilot": these keys belong to another environment/);
    expect(missingRequiredEnv(pilot, {})).toContain('DRAYVISION_KEYS_ENV'); // absent = missing key, reported as such
    expect(keysEnvironmentProblem(loadConfig('prod', PROD_BUDGET, {}), { DRAYVISION_KEYS_ENV: 'pilot' })).toMatch(/belong to another environment/);
    expect(keysEnvironmentProblem(loadConfig('dev', {}, {}), { DRAYVISION_KEYS_ENV: 'prod' })).toBeNull(); // dev doesn't use it
  });

  it('the degradation ladder can only be configured in its one order, above 100 %, with the hard stop after it', () => {
    const ladder = (a: number, b: number, c: number) => [
      { step: 'STREET_VIEW_FALLBACK_OFF', atFraction: a },
      { step: 'TILE_PREFETCH_OFF', atFraction: b },
      { step: 'CAMERA_REFRESH_SLOWED', atFraction: c },
    ];
    expect(loadConfig('test', {}, {}).budgets).toMatchObject({ alertFractions: [0.5, 0.8, 1], degradation: ladder(1, 1.05, 1.1), cameraRefreshSlowdownFactor: 4, hardStopAtFraction: 1.25 });
    expect(() => loadConfig('test', { budgets: { degradation: ladder(1.1, 1.05, 1.2) as never } }, {})).toThrow(/fire in order/);
    expect(() => loadConfig('test', { budgets: { degradation: ladder(0.9, 1, 1) as never } }, {})).toThrow(/degradation/);
    expect(() => loadConfig('test', { budgets: { degradation: [{ step: 'CAMERA_REFRESH_SLOWED', atFraction: 1 }, { step: 'TILE_PREFETCH_OFF', atFraction: 1 }, { step: 'STREET_VIEW_FALLBACK_OFF', atFraction: 1 }] as never } }, {})).toThrow(/degradation/);
    expect(() => loadConfig('test', { budgets: { degradation: [...ladder(1, 1, 1), { step: 'ROUTING_OFF', atFraction: 2 }] as never } }, {})).toThrow(/degradation/);
    expect(() => loadConfig('test', { budgets: { hardStopAtFraction: 1.05 } }, {})).toThrow(/hard stop must come after the last degradation step/);
  });
});

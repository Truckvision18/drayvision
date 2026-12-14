import type { LngLat } from '@drayvision/shared';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { dailyOpsSummary, generateDueReports, lastCompleteDay, lastCompleteWeek, weeklyCostReport, type ReportDeps } from '../src/ops/reports.js';
import { auth, createProfile, DEPARTURE, destination, engineWith, hazard, origin, testContext } from './helpers.js';

/**
 * Phase 13: the daily ops summary (active drivers, route sessions, safety rejections with top
 * hazards, provider spend vs budget, feed health) and the weekly one-page cost report (spend by
 * provider, cost per active driver, cost per route session) — generated automatically, once.
 */
const at = (p: LngLat): [number, number] => [p.lng, p.lat];
const direct: Array<[number, number]> = [at(origin), at(destination)];
const detour: Array<[number, number]> = [at(origin), [-73.99, 40.705], at(destination)];
const lowBridge = hazard({ id: 'nbi-low-1', type: 'LOW_CLEARANCE', value: 3.9, location: { lng: -74.0, lat: 40.705 } });

/** A pilot week, Monday 2 – Sunday 8 November 2026 (UTC), with a controllable clock. */
function week() {
  let clock = new Date('2026-11-03T15:00:00.000Z');
  const now = () => clock;
  const ctx = testContext({ now, meterNow: now, config: { budgets: { monthlyUsd: { total: 100 } } }, providers: { routing: engineWith(direct, detour) }, restrictions: [lowBridge] });
  const app = buildApp(ctx);
  const deps: ReportDeps = { config: ctx.config, meter: ctx.meter, metrics: ctx.metrics, validations: ctx.validations, traffic: ctx.traffic, cameras: ctx.cameras, ops: ctx.ops, alerts: ctx.alerts, now };
  return {
    ctx,
    app,
    deps,
    setClock: (iso: string) => {
      clock = new Date(iso);
    },
  };
}

async function driverDay(w: ReturnType<typeof week>, iso: string, devices: string[], routes: number) {
  w.setClock(iso);
  const p = await createProfile(w.app);
  for (const d of devices) await w.app.inject({ url: '/profiles', headers: { ...auth(), 'x-device-id': d } });
  for (let i = 0; i < routes; i++) {
    // A different departure each time: a new plan (not the cached one), validated afresh.
    const departure = new Date(Date.parse(DEPARTURE) + i * 3_600_000).toISOString();
    const r = await w.app.inject({ method: 'POST', url: '/route', headers: { ...auth(), 'x-device-id': devices[0]! }, payload: { origin, destination_coords: destination, truck_profile_id: p.id, departure_time: departure } });
    expect(r.statusCode).toBe(200);
  }
  await new Promise((r) => setTimeout(r, 5)); // activity is recorded after the response is sent (onResponse)
}

describe('Phase 13: reports', () => {
  it('knows which day and week are complete', () => {
    expect(lastCompleteDay(new Date('2026-11-09T06:00:00Z'))).toBe('2026-11-08');
    expect(lastCompleteWeek(new Date('2026-11-09T06:00:00Z'))).toEqual({ start: '2026-11-02', end: '2026-11-08' }); // Monday
    expect(lastCompleteWeek(new Date('2026-11-08T23:59:00Z'))).toEqual({ start: '2026-10-26', end: '2026-11-01' }); // Sunday: that week isn't over
  });

  it('the daily ops summary: drivers, route sessions, safety rejections with top hazards, spend vs budget, feed health', async () => {
    const w = week();
    await driverDay(w, '2026-11-05T14:00:00.000Z', ['device-A', 'device-C'], 2);
    w.ctx.meter.recordCall('imagery', 100); // $0.70 of Street View
    w.ctx.meter.recordCall('tiles', 20_000); // $3.00 of MapTiler requests
    const r = await dailyOpsSummary(w.deps, '2026-11-05');
    expect(r).toMatchObject({ kind: 'DAILY_OPS', period_start: '2026-11-05', period_end: '2026-11-05' });
    expect(r.body).toMatchObject({
      day: '2026-11-05',
      active_drivers: 2,
      route_sessions: 2,
      // Each plan validated the unsafe direct line (REJECT) and the detour (PASS).
      safety: { validations: 4, rejections: 2, top_hazards: [{ hazard_id: 'nbi-low-1', type: 'LOW_CLEARANCE', rejections: 2 }] },
      spend: { metered_usd: 3.7 },
      budget: { month: '2026-11', budget_usd: 100, metered_usd: 3.7, fraction: 0.037, thresholds_crossed: [], degradation: [] },
      feed_health: { traffic_feeds: [{ feed_id: 'mock', status: 'NEVER' }] },
    });
    expect(r.text.split('\n').slice(0, 6)).toEqual([
      'DrayVision daily ops summary — 2026-11-05 (UTC) — test',
      '',
      'Active drivers: 2    Route sessions: 2',
      'Safety: 4 candidate routes validated, 2 rejected',
      '  - nbi-low-1 (LOW_CLEARANCE, Test fixture DOT inventory): 2 rejection(s)',
      'Spend today: $3.70 metered',
    ]);
  });

  it('the weekly cost report: spend by provider, cost per active driver and per route session — on one page', async () => {
    const w = week();
    await driverDay(w, '2026-11-03T15:00:00.000Z', ['device-A', 'device-B'], 3);
    w.ctx.meter.recordCall('imagery', 100);
    await driverDay(w, '2026-11-05T15:00:00.000Z', ['device-A', 'device-C'], 2);
    w.ctx.meter.recordCall('tiles', 20_000);
    w.setClock('2026-11-09T06:00:00.000Z'); // Monday: last week is complete
    const r = await weeklyCostReport(w.deps, '2026-11-02');
    expect(r.body).toMatchObject({
      week: { start: '2026-11-02', end: '2026-11-08' },
      metered_usd: 3.7,
      fixed_usd: null,
      total_usd: 3.7,
      active_drivers: 3, // A, B, C
      route_sessions: 5,
      cost_per_active_driver_usd: 1.2333,
      cost_per_route_session_usd: 0.74,
    });
    const byProvider = Object.fromEntries((r.body.spend_by_provider as Array<{ provider: string; calls: number; spend_usd: number | null }>).map((p) => [p.provider, [p.calls, p.spend_usd]]));
    expect(byProvider).toMatchObject({ imagery: [100, 0.7], tiles: [20_000, 3], tolls: [0, null] });
    expect(r.text).toContain('Cost per active driver: $1.23    Cost per route session: $0.7400');
    expect(r.text).toContain('* Fixed costs (hosting, database, monitoring) are NOT included: not known yet (budgets.fixedMonthlyUsd).');
    expect(r.text.split('\n').length).toBeLessThanOrEqual(40); // one page
  });

  it('generates what is due exactly once, announces it, and serves it from /ops/reports', async () => {
    const w = week();
    await driverDay(w, '2026-11-08T10:00:00.000Z', ['device-A'], 1);
    w.setClock('2026-11-09T06:00:00.000Z');
    const first = await generateDueReports(w.deps);
    expect(first.map((r) => `${r.kind}:${r.period_start}`)).toEqual(['DAILY_OPS:2026-11-08', 'WEEKLY_COST:2026-11-02']);
    // The last day of the period counts (Sunday's driver is in both).
    expect(first.map((r) => [r.body.active_drivers, r.body.route_sessions])).toEqual([
      [1, 1],
      [1, 1],
    ]);
    expect(await generateDueReports(w.deps)).toEqual([]); // already done
    await new Promise((r) => setImmediate(r));
    expect(w.ctx.alerts.sent.filter((a) => a.kind === 'REPORT_READY').map((a) => [a.severity, a.key])).toEqual([
      ['INFO', 'REPORT_READY:DAILY_OPS:2026-11-08'],
      ['INFO', 'REPORT_READY:WEEKLY_COST:2026-11-02'],
    ]);
    const listed = (await w.app.inject({ url: '/ops/reports?kind=WEEKLY_COST' })).json().reports;
    expect(listed.map((r: { period_start: string }) => r.period_start)).toEqual(['2026-11-02']);
    const page = await w.app.inject({ url: '/ops/reports/WEEKLY_COST/2026-11-02?format=text' });
    expect(page.headers['content-type']).toMatch(/text\/plain/);
    expect(page.body).toMatch(/^DrayVision weekly cost report — 2026-11-02 to 2026-11-08 \(UTC\) — test/);
    expect((await w.app.inject({ url: '/ops/reports/WEEKLY_COST/2026-10-26' })).statusCode).toBe(404);
    expect((await w.app.inject({ url: '/ops/reports/NOPE/2026-10-26' })).statusCode).toBe(400);
  });

  it('a week across a month boundary says drivers may be double-counted', async () => {
    const w = week();
    w.setClock('2026-12-07T06:00:00.000Z');
    const r = await weeklyCostReport(w.deps, '2026-11-30');
    expect(r.body.caveats).toContain('This week crosses a month boundary: driver pseudonyms change monthly, so one phone may be counted twice.');
  });
});

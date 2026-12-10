import type { LngLat, QueueItem } from '@drayvision/shared';
import { describe, expect, it, vi } from 'vitest';
import { Alerter, ALERT_SEVERITY, MemoryAlertStore, type Alert, type AlertStore } from '../src/ops/alerts.js';
import { workerJobs } from '../src/ops/jobs.js';
import { OpsMonitor } from '../src/ops/monitor.js';
import { RestrictionDatasets } from '../src/safety/dataset.js';
import { setMockTraffic } from '../src/providers/traffic/adapters/mock.js';
import { TrafficPoller } from '../src/providers/traffic/poller.js';
import { auth, createProfile, DEPARTURE, destination, engineWith, hazard, origin, testApp, testContext } from './helpers.js';

/**
 * Phase 13: alerts — immediately on safety-layer errors / validation outages (the top severity),
 * stale feeds, budget thresholds, moderation backlog past SLA and port pipeline failures — and the
 * retention jobs' logged deletion reports.
 */
const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
const alerter = (over: Partial<ConstructorParameters<typeof Alerter>[0]> = {}) =>
  new Alerter({ store: new MemoryAlertStore(), log: silent, environment: 'test', webhookUrl: null, webhookTimeoutMs: 1_000, repeatAfterMinutes: 60, ...over });

describe('the alerter', () => {
  it('severity is fixed by kind: only the safety layer is CRITICAL — it cannot be lowered there or requested elsewhere', async () => {
    const critical = Object.entries(ALERT_SEVERITY)
      .filter(([, s]) => s === 'CRITICAL')
      .map(([k]) => k);
    expect(critical.sort()).toEqual(['SAFETY_VALIDATION_ERROR', 'SAFETY_VALIDATION_OUTAGE']);
    const a = alerter();
    expect((await a.raise({ kind: 'SAFETY_VALIDATION_ERROR', summary: 'x', severity: 'WARNING' }))?.severity).toBe('CRITICAL');
    expect((await a.raise({ kind: 'FEED_STALE', summary: 'x', severity: 'CRITICAL' as never }))?.severity).toBe('HIGH');
    expect((await a.raise({ kind: 'BUDGET_THRESHOLD', key: 'k', summary: 'x', severity: 'HIGH' }))?.severity).toBe('HIGH');
  });

  it('repeats an alert only after the window; "once" means once; a store outage never silences an alert', async () => {
    let t = Date.UTC(2026, 11, 7, 9, 0, 0);
    const a = alerter({ now: () => new Date(t) });
    expect(await a.raise({ kind: 'FEED_STALE', key: 'ny511', summary: 'stale' })).not.toBeNull();
    expect(await a.raise({ kind: 'FEED_STALE', key: 'ny511', summary: 'stale' })).toBeNull();
    expect(await a.raise({ kind: 'FEED_STALE', key: 'nj511', summary: 'stale' })).not.toBeNull(); // another key
    t += 61 * 60_000;
    expect(await a.raise({ kind: 'FEED_STALE', key: 'ny511', summary: 'still stale' })).not.toBeNull();
    expect(await a.raise({ kind: 'REPORT_READY', key: 'w', repeat: 'once', summary: 'r' })).not.toBeNull();
    t += 10 * 86_400_000;
    expect(await a.raise({ kind: 'REPORT_READY', key: 'w', repeat: 'once', summary: 'r' })).toBeNull();

    const broken: AlertStore = {
      recordUnlessRecent: async () => {
        throw new Error('database down');
      },
      markDelivered: async () => undefined,
      recent: async () => [],
    };
    const warn = vi.fn();
    const b = alerter({ store: broken, log: { ...silent, warn } });
    expect(await b.raise({ kind: 'NOT_READY', key: 'DB', summary: 'database down' })).toMatchObject({ kind: 'NOT_READY', severity: 'HIGH' });
    expect(warn).toHaveBeenCalledWith(expect.anything(), 'alert store unavailable; alerting anyway');
    expect(await b.raise({ kind: 'NOT_READY', key: 'DB', summary: 'again' })).toBeNull(); // deduped locally without the store
  });

  it('posts each alert to the webhook as plain JSON and records the delivery', async () => {
    const posted: Array<{ url: string; body: unknown }> = [];
    const store = new MemoryAlertStore();
    const a = alerter({
      store,
      webhookUrl: 'https://hooks.example.invalid/ops',
      fetch: async (url, init) => {
        posted.push({ url, body: JSON.parse(init.body) });
        return { ok: true, status: 200 };
      },
    });
    const alert = (await a.raise({ kind: 'MODERATION_BACKLOG', key: 'queue', summary: '3 items overdue', details: { overdue: 3 } }))!;
    await new Promise((r) => setTimeout(r, 10));
    expect(posted).toEqual([{ url: 'https://hooks.example.invalid/ops', body: { source: 'drayvision', environment: 'test', alert: JSON.parse(JSON.stringify(alert)) } }]);
    expect((await store.recent())[0]).toMatchObject({ id: alert.id, delivered: true });
  });
});

// ---- the safety layer: the top-severity alert ----------------------------------------------------

const at = (p: LngLat): [number, number] => [p.lng, p.lat];
const direct: Array<[number, number]> = [at(origin), at(destination)];

describe('safety-layer errors are CRITICAL alerts, raised immediately — and no route is served', () => {
  it('a validation that cannot be recorded (validation outage) → 503, CRITICAL alert', async () => {
    const { app, ctx } = testApp({ providers: { routing: engineWith(direct) } });
    const p = await createProfile(app);
    vi.spyOn(ctx.validations, 'record').mockRejectedValue(new Error('connection terminated'));
    const res = await app.inject({ method: 'POST', url: '/route', headers: auth(), payload: { origin, destination_coords: destination, truck_profile_id: p.id, departure_time: DEPARTURE } });
    expect(res.statusCode).toBe(503);
    expect(res.json().error).toBe('SAFETY_LOG_UNAVAILABLE');
    await new Promise((r) => setImmediate(r));
    expect(ctx.alerts.sent.map((a) => [a.kind, a.severity, a.key])).toEqual([['SAFETY_VALIDATION_ERROR', 'CRITICAL', 'SAFETY_VALIDATION_ERROR:validation-log']]);
  });

  it('a validator that throws → the request fails (no unvalidated route), CRITICAL alert', async () => {
    const lowBridge = hazard({ id: 'nbi-x', type: 'LOW_CLEARANCE', value: 3.9, location: { lng: -74.0, lat: 40.705 } });
    const { app, ctx } = testApp({ providers: { routing: engineWith(direct) }, restrictions: [lowBridge] });
    const p = await createProfile(app);
    // A corrupted dataset: its spatial index throws on lookup.
    const corrupted = new Proxy(ctx.data.restrictions.current, {
      get(target, prop, recv) {
        if (prop === 'index') throw new Error('restriction index corrupted');
        return Reflect.get(target, prop, recv);
      },
    });
    ctx.data = { ...ctx.data, restrictions: RestrictionDatasets.of(corrupted) };
    const res = await app.inject({ method: 'POST', url: '/route', headers: auth(), payload: { origin, destination_coords: destination, truck_profile_id: p.id, departure_time: DEPARTURE } });
    expect(res.statusCode).toBe(500);
    expect(JSON.stringify(res.json())).not.toContain('"routes":[{');
    await new Promise((r) => setImmediate(r));
    const alerts = ctx.alerts.sent.filter((a) => a.kind === 'SAFETY_VALIDATION_ERROR');
    expect(alerts.map((a) => [a.severity, a.key])).toEqual([['CRITICAL', 'SAFETY_VALIDATION_ERROR:validator']]);
    expect(alerts[0]!.summary).toMatch(/The safety validator failed; no route was served/);
  });
});

// ---- port aggregate pipeline ------------------------------------------------------------------------

describe('port aggregate pipeline failures alert', () => {
  it('a server-side failure on a port-tracking endpoint raises PORT_PIPELINE_FAILURE (client errors do not)', async () => {
    const { app, ctx } = testApp();
    vi.spyOn(ctx.ports, 'currentTracking').mockRejectedValue(new Error('aggregate store unavailable'));
    const res = await app.inject({ url: '/port-tracking/sessions/current', headers: { ...auth(), 'x-device-id': 'device-A' } });
    expect(res.statusCode).toBe(500);
    await new Promise((r) => setImmediate(r));
    expect(ctx.alerts.sent.map((a) => [a.kind, a.severity])).toEqual([['PORT_PIPELINE_FAILURE', 'HIGH']]);
    expect(ctx.alerts.sent[0]!.details).toMatchObject({ route: '/port-tracking/sessions/current', status: 500 });
    // A 4xx is the client's problem, not the pipeline's.
    await app.inject({ method: 'POST', url: '/port-tracking/sessions', headers: auth(), payload: { nonsense: true } });
    await new Promise((r) => setImmediate(r));
    expect(ctx.alerts.sent).toHaveLength(1);
  });
});

// ---- the ops sweep -----------------------------------------------------------------------------------

function sweepHarness(queue: () => QueueItem[] = () => []) {
  let clock = Date.UTC(2026, 11, 7, 9, 0, 0);
  const now = () => new Date(clock);
  const ctx = testContext({ now, config: { budgets: { monthlyUsd: { total: 7 } } }, meterNow: now });
  ctx.alerts = alerter({ now });
  ctx.meter.onEvent((e) => void import('../src/ops/alerts.js').then(({ budgetAlert }) => ctx.alerts.raise(budgetAlert(e))));
  const cameraHealth = vi.fn(async () => [] as Awaited<ReturnType<typeof ctx.cameras.sourceHealth>>);
  const monitor = new OpsMonitor({ config: ctx.config, traffic: ctx.traffic, cameras: { sourceHealth: cameraHealth }, contributions: { queue: async () => queue() }, meter: ctx.meter, alerts: ctx.alerts, now });
  setMockTraffic(null);
  const poller = new TrafficPoller({ config: ctx.config, cache: ctx.cache, meter: ctx.meter, env: {}, fetcher: async () => ({ status: 200, text: async () => '' }), now });
  return {
    ctx,
    monitor,
    poller,
    cameraHealth,
    advance: (s: number) => {
      clock += s * 1000;
    },
    kinds: () => ctx.alerts.sent.map((a) => a.kind),
  };
}

describe('the ops sweep (worker, every ops.alerts.checkIntervalSeconds)', () => {
  it('alerts a feed stale beyond its threshold once per outage, announces recovery, and alerts a NEW outage again', async () => {
    const h = sweepHarness();
    await h.poller.tick();
    expect((await h.monitor.sweep()).feeds).toEqual([{ feed_id: 'mock', status: 'OK', alert: null }]);
    h.advance(h.ctx.config.traffic.feedStaleSeconds + 60);
    expect((await h.monitor.sweep()).feeds[0]).toMatchObject({ status: 'STALE', alert: 'FEED_STALE' });
    h.advance(60);
    expect((await h.monitor.sweep()).feeds[0]).toMatchObject({ status: 'STALE', alert: null }); // same outage: not repeated
    await h.poller.tick();
    expect((await h.monitor.sweep()).feeds[0]).toMatchObject({ status: 'OK', alert: 'FEED_RECOVERED' });
    h.advance(h.ctx.config.traffic.feedStaleSeconds + 60);
    expect((await h.monitor.sweep()).feeds[0]).toMatchObject({ status: 'STALE', alert: 'FEED_STALE' }); // a new outage
    expect(h.kinds()).toEqual(['FEED_STALE', 'FEED_RECOVERED', 'FEED_STALE']);
    expect(h.ctx.alerts.sent[0]).toMatchObject({ severity: 'HIGH', summary: expect.stringMatching(/drivers are not getting its incidents/) });
  });

  it('a feed that never polled successfully alerts once the threshold has passed since startup', async () => {
    const h = sweepHarness();
    await h.monitor.sweep();
    expect(h.kinds()).toEqual([]); // grace period after startup
    h.advance(h.ctx.config.traffic.feedStaleSeconds + 1);
    await h.monitor.sweep();
    expect(h.kinds()).toEqual(['FEED_STALE']);
  });

  it('alerts the moderation backlog beyond its SLA, and a camera source that stopped delivering', async () => {
    const item = (id: string, overdue: boolean): QueueItem => ({ id, kind: 'CONTRIBUTION', facility_id: 'fac-1', facility_name: 'Fixture', priority: 'NEW_CONTRIBUTION', waiting_s: overdue ? 30 * 3600 : 3600, overdue, summary: 'x' }) as unknown as QueueItem;
    const h = sweepHarness(() => [item('a', true), item('b', true), item('c', false)]);
    h.cameraHealth.mockResolvedValue([{ source_id: 'nysdot', status: 'STALE', last_success_at: '2026-12-07T08:00:00.000Z', last_attempt_at: '2026-12-07T08:59:00.000Z' }]);
    await h.poller.tick();
    const r = await h.monitor.sweep();
    expect(r.moderation).toEqual({ items: 3, overdue: 2, oldest_overdue_s: 108_000, sla_hours: h.ctx.config.contributions.moderationSlaHours });
    expect(h.ctx.alerts.sent.map((a) => [a.kind, a.severity])).toEqual([
      ['CAMERA_SOURCE_STALE', 'WARNING'],
      ['MODERATION_BACKLOG', 'WARNING'],
    ]);
    expect(h.ctx.alerts.sent[1]!.summary).toMatch(/2 moderation item\(s\) waiting longer than the \d+ h SLA \(oldest 30 h\)/);
  });

  it('syncing the shared meter turns another process’s spend into budget alerts', async () => {
    const h = sweepHarness();
    // Another API replica spent 80 % of the month's budget and wrote it to the shared meter.
    const { Meter } = await import('../src/cache/meter.js');
    const store = (h.ctx.meter as unknown as { store: import('../src/cache/meterStore.js').MeterStore }).store;
    const other = new Meter(h.ctx.config.budgets, { store, now: () => new Date(Date.UTC(2026, 11, 7, 9, 0, 0)) });
    other.recordCall('imagery', 800);
    await other.sync();
    expect(h.kinds()).toEqual([]);
    await h.poller.tick();
    await h.monitor.sweep();
    await new Promise((r) => setTimeout(r, 10));
    expect(h.ctx.alerts.sent.map((a) => [a.kind, a.details.fraction ?? a.details.calls])).toEqual([
      ['BUDGET_THRESHOLD', 0.5],
      ['BUDGET_THRESHOLD', 0.8],
      ['DAILY_CALLS', 800], // imagery's daily call alert (200) too
    ]);
  });
});

// ---- retention jobs: logged deletion reports --------------------------------------------------------

describe('retention jobs log a deletion report every run, and alert when they fail', () => {
  it('records each job’s deletion report in the retention log; a failure is logged and alerted', async () => {
    const ctx = testContext();
    const log = vi.fn();
    const jobs = workerJobs(ctx, log) as unknown as Array<{ runOnce(): Promise<unknown> }>;
    expect(jobs).toHaveLength(5); // contributions, ports, metrics, ops-monitor, ops-reports (backups off in test)
    vi.spyOn(ctx.ports, 'maintenance').mockRejectedValueOnce(new Error('purge failed: lock timeout'));
    for (const j of jobs.slice(0, 3)) await j.runOnce();
    const runs = await ctx.ops.retention(10);
    expect(runs.map((r) => [r.job, r.ok]).sort()).toEqual([
      ['contributions', true],
      ['metrics', true],
      ['ports', false],
    ]);
    const metrics = runs.find((r) => r.job === 'metrics')!;
    expect(metrics.report).toMatchObject({ activity_rows_deleted: 0, before: expect.any(String) });
    expect(runs.find((r) => r.job === 'contributions')!.report).toEqual(expect.any(Object));
    expect(runs.find((r) => r.job === 'ports')!.error).toBe('purge failed: lock timeout');
    expect(ctx.alerts.sent.map((a: Alert) => [a.kind, a.severity])).toEqual([['PORT_PIPELINE_FAILURE', 'HIGH']]);
    // …and it's what GET /ops/retention shows.
    const { app } = { app: (await import('../src/app.js')).buildApp(ctx) };
    const listed = (await app.inject({ url: '/ops/retention?job=ports' })).json();
    expect(listed.runs).toEqual([expect.objectContaining({ job: 'ports', ok: false })]);
  });
});

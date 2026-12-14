import { METERED_PROVIDERS, type AppConfig, type MeteredProvider } from '../../config/index.js';
import { monthBounds, type Meter, type MeterRow } from '../cache/meter.js';
import type { MetricsService } from '../metrics/service.js';
import type { CameraService } from '../providers/cameras/service.js';
import type { TrafficService } from '../providers/traffic/service.js';
import type { ValidationLogStore } from '../safety/log.js';
import type { Alerter } from './alerts.js';
import type { OpsReport, OpsStore } from './store.js';

const DAY_MS = 86_400_000;
const dayOf = (d: Date): string => d.toISOString().slice(0, 10);
const addDays = (day: string, n: number): string => dayOf(new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS));

/** The last complete UTC day before `now`. */
export function lastCompleteDay(now: Date): string {
  return addDays(dayOf(now), -1);
}

/** The last complete week (Monday–Sunday, UTC) before `now`. */
export function lastCompleteWeek(now: Date): { start: string; end: string } {
  const today = dayOf(now);
  const dow = (new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7; // Monday = 0
  const thisMonday = addDays(today, -dow);
  return { start: addDays(thisMonday, -7), end: addDays(thisMonday, -1) };
}

export interface ReportDeps {
  config: AppConfig;
  meter: Meter;
  metrics: Pick<MetricsService, 'range'>;
  validations: Pick<ValidationLogStore, 'summary'>;
  traffic: Pick<TrafficService, 'feeds'>;
  cameras: Pick<CameraService, 'sourceHealth'>;
  ops: OpsStore;
  alerts: Alerter | null;
  now: () => Date;
}

interface ProviderSpend {
  provider: MeteredProvider;
  calls: number;
  cache_hits: number;
  errors: number;
  /** USD; null = unit cost not verified yet (counted, not priced). */
  spend_usd: number | null;
}

const r2 = (n: number): number => Math.round(n * 100) / 100;
const r4 = (n: number): number => Math.round(n * 10_000) / 10_000;
const money = (n: number | null): string => (n === null ? 'n/a' : `$${n.toFixed(2)}`);

function spendByProvider(config: AppConfig, rows: readonly MeterRow[]): { providers: ProviderSpend[]; metered_usd: number } {
  const providers: ProviderSpend[] = [];
  let metered = 0;
  for (const p of METERED_PROVIDERS) {
    const mine = rows.filter((r) => r.provider === p);
    const calls = mine.reduce((a, r) => a + r.calls, 0);
    const unit = config.budgets.unitCostUsd[p];
    const spend = unit === null ? null : r4(unit * calls);
    if (spend !== null) metered += spend;
    providers.push({ provider: p, calls: r4(calls), cache_hits: mine.reduce((a, r) => a + r.cacheHits, 0), errors: mine.reduce((a, r) => a + r.errors, 0), spend_usd: spend });
  }
  return { providers, metered_usd: r4(metered) };
}

/** Month-to-date spend vs the budget, as of the end of `throughDay`. */
async function budgetToDate(deps: ReportDeps, throughDay: string): Promise<Record<string, unknown>> {
  const month = throughDay.slice(0, 7);
  const { fromDay } = monthBounds(month);
  const rows = await deps.meter.days(fromDay, throughDay);
  const { metered_usd } = spendByProvider(deps.config, rows);
  const b = deps.config.budgets;
  const fixed = b.fixedMonthlyUsd;
  const total = b.monthlyUsd.total;
  const fraction = total === null || total <= 0 ? null : r4((metered_usd + (fixed ?? 0)) / total);
  return {
    month,
    through: throughDay,
    metered_usd,
    fixed_monthly_usd: fixed,
    budget_usd: total,
    fraction,
    thresholds_crossed: fraction === null ? [] : b.alertFractions.filter((a) => fraction >= a),
    degradation: fraction === null ? [] : b.degradation.filter((s) => fraction >= s.atFraction).map((s) => s.step),
  };
}

async function feedHealth(deps: ReportDeps): Promise<Record<string, unknown>> {
  const [feeds, cameras] = await Promise.all([deps.traffic.feeds().catch(() => []), deps.cameras.sourceHealth(deps.config.ops.alerts.cameraSourceStaleSeconds).catch(() => [])]);
  return {
    traffic_feeds: feeds.map((f) => ({ feed_id: f.feed_id, status: f.status, last_success_at: f.last_success_at, last_error: f.last_error })),
    camera_sources: cameras,
  };
}

/** Daily ops summary for one UTC day: drivers, route sessions, safety rejections, spend vs budget, feed health. */
export async function dailyOpsSummary(deps: ReportDeps, day: string): Promise<OpsReport> {
  const [usage, safety, rows, budget, feeds] = await Promise.all([
    deps.metrics.range(day, day),
    deps.validations.summary(`${day}T00:00:00.000Z`, `${addDays(day, 1)}T00:00:00.000Z`, deps.config.ops.reports.topHazards),
    deps.meter.days(day, day),
    budgetToDate(deps, day),
    feedHealth(deps),
  ]);
  const spend = spendByProvider(deps.config, rows);
  const body = {
    day,
    active_drivers: usage.active_drivers,
    route_sessions: usage.route_sessions,
    safety: { validations: safety.validations, rejections: safety.rejections, top_hazards: safety.top_hazards },
    spend: { providers: spend.providers.filter((p) => p.calls > 0 || p.errors > 0), metered_usd: spend.metered_usd },
    budget,
    feed_health: feeds,
    notes: ['Active drivers are pseudonymous devices, not people.', 'Spend uses configured unit costs (upper bounds: free tiers ignored); unpriced providers are counted, not priced.'],
  };
  const lines = [
    `DrayVision daily ops summary — ${day} (UTC) — ${deps.config.environment}`,
    '',
    `Active drivers: ${usage.active_drivers}    Route sessions: ${usage.route_sessions}`,
    `Safety: ${safety.validations} candidate routes validated, ${safety.rejections} rejected`,
    ...safety.top_hazards.map((h) => `  - ${h.hazard_id} (${h.type}, ${h.source_name}): ${h.rejections} rejection(s)`),
    `Spend today: ${money(spend.metered_usd)} metered`,
    ...body.spend.providers.map((p) => `  - ${p.provider}: ${p.calls} calls, ${p.errors} errors, ${p.spend_usd === null ? 'unpriced' : money(p.spend_usd)}`),
    `Month to date: ${money(budget.metered_usd as number)} of ${budget.budget_usd === null ? 'no budget' : money(budget.budget_usd as number)}${budget.fraction === null ? '' : ` (${Math.round((budget.fraction as number) * 100)}%)`}${(budget.degradation as string[]).length ? ` — degraded: ${(budget.degradation as string[]).join(', ')}` : ''}`,
    'Feeds:',
    ...(feeds.traffic_feeds as Array<{ feed_id: string; status: string; last_success_at: string | null }>).map((f) => `  - ${f.feed_id}: ${f.status} (last success ${f.last_success_at ?? 'never'})`),
    ...(feeds.camera_sources as Array<{ source_id: string; status: string; last_success_at: string | null }>).map((c) => `  - cameras/${c.source_id}: ${c.status} (last success ${c.last_success_at ?? 'never'})`),
  ];
  return { kind: 'DAILY_OPS', period_start: day, period_end: day, generated_at: deps.now().toISOString(), body, text: lines.join('\n') };
}

/**
 * The weekly one-page cost report (Monday–Sunday, UTC): spend by provider, cost per active driver,
 * cost per route session — the numbers Phase 14's sustainability assessment is made from.
 */
export async function weeklyCostReport(deps: ReportDeps, weekStart: string): Promise<OpsReport> {
  const weekEnd = addDays(weekStart, 6);
  const [rows, usage, budget] = await Promise.all([deps.meter.days(weekStart, weekEnd), deps.metrics.range(weekStart, weekEnd), budgetToDate(deps, weekEnd)]);
  const spend = spendByProvider(deps.config, rows);
  const fixedMonthly = deps.config.budgets.fixedMonthlyUsd;
  // Fixed costs for the week: the monthly figure spread per day (7 / 30.44), when known.
  const fixedWeek = fixedMonthly === null ? null : r2((fixedMonthly * 7) / 30.44);
  const total = fixedWeek === null ? spend.metered_usd : r4(spend.metered_usd + fixedWeek);
  const perDriver = usage.active_drivers > 0 ? r4(total / usage.active_drivers) : null;
  const perSession = usage.route_sessions > 0 ? r4(total / usage.route_sessions) : null;
  const unpriced = spend.providers.filter((p) => p.spend_usd === null && p.calls > 0).map((p) => p.provider);
  const crossesMonth = weekStart.slice(0, 7) !== weekEnd.slice(0, 7);
  const caveats = [
    'Unit costs are the configured planning figures (docs/COSTS.md) and ignore free tiers: an upper bound until replaced by invoiced actuals.',
    fixedMonthly === null ? 'Fixed costs (hosting, database, monitoring) are NOT included: not known yet (budgets.fixedMonthlyUsd).' : `Fixed costs included: $${fixedMonthly}/month spread per day.`,
    unpriced.length ? `Counted but not priced (unit cost unverified): ${unpriced.join(', ')}.` : null,
    'Active drivers are pseudonymous devices, not people.',
    crossesMonth ? 'This week crosses a month boundary: driver pseudonyms change monthly, so one phone may be counted twice.' : null,
  ].filter((x): x is string => x !== null);
  const body = {
    week: { start: weekStart, end: weekEnd },
    environment: deps.config.environment,
    spend_by_provider: spend.providers,
    metered_usd: spend.metered_usd,
    fixed_usd: fixedWeek,
    total_usd: total,
    active_drivers: usage.active_drivers,
    route_sessions: usage.route_sessions,
    cost_per_active_driver_usd: perDriver,
    cost_per_route_session_usd: perSession,
    budget_month_to_date: budget,
    caveats,
  };
  const lines = [
    `DrayVision weekly cost report — ${weekStart} to ${weekEnd} (UTC) — ${deps.config.environment}`,
    '',
    'Spend by provider:',
    ...spend.providers.filter((p) => p.calls > 0).map((p) => `  ${p.provider.padEnd(17)} ${String(p.calls).padStart(10)} calls   ${p.spend_usd === null ? 'unpriced' : money(p.spend_usd)}`),
    `  ${'metered total'.padEnd(17)} ${''.padStart(10)}         ${money(spend.metered_usd)}`,
    `  ${'fixed (share)'.padEnd(17)} ${''.padStart(10)}         ${fixedWeek === null ? 'not known' : money(fixedWeek)}`,
    '',
    `Active drivers: ${usage.active_drivers}    Route sessions: ${usage.route_sessions}`,
    `Cost per active driver: ${money(perDriver)}    Cost per route session: ${perSession === null ? 'n/a' : `$${perSession.toFixed(4)}`}`,
    `Month to date (${budget.month}): ${money(budget.metered_usd as number)} of ${budget.budget_usd === null ? 'no budget' : money(budget.budget_usd as number)}${budget.fraction === null ? '' : ` (${Math.round((budget.fraction as number) * 100)}%)`}`,
    '',
    ...caveats.map((c) => `* ${c}`),
  ];
  return { kind: 'WEEKLY_COST', period_start: weekStart, period_end: weekEnd, generated_at: deps.now().toISOString(), body, text: lines.join('\n') };
}

/**
 * Generates whatever is due — yesterday's ops summary, last week's cost report — once each
 * (the store keeps one per period), and announces it (INFO alert → log + webhook).
 */
export async function generateDueReports(deps: ReportDeps): Promise<OpsReport[]> {
  const now = deps.now();
  const out: OpsReport[] = [];
  const day = lastCompleteDay(now);
  if (!(await deps.ops.report('DAILY_OPS', day))) {
    const r = await dailyOpsSummary(deps, day);
    if (await deps.ops.putReport(r)) out.push(r);
  }
  const week = lastCompleteWeek(now);
  if (!(await deps.ops.report('WEEKLY_COST', week.start))) {
    const r = await weeklyCostReport(deps, week.start);
    if (await deps.ops.putReport(r)) out.push(r);
  }
  for (const r of out) {
    await deps.alerts?.raise({
      kind: 'REPORT_READY',
      key: `${r.kind}:${r.period_start}`,
      repeat: 'once',
      summary: `${r.kind === 'DAILY_OPS' ? 'Daily ops summary' : 'Weekly cost report'} for ${r.period_start}${r.period_end !== r.period_start ? `–${r.period_end}` : ''} is ready (GET /ops/reports/${r.kind}/${r.period_start}).`,
      details: { kind: r.kind, period_start: r.period_start, period_end: r.period_end, text: r.text },
    });
  }
  return out;
}

import { METERED_PROVIDERS, type AppConfig, type MeteredProvider } from '../../config/index.js';
import { MemoryMeterStore, type MeterCounts, type MeterRow, type MeterStore } from './meterStore.js';

export type { MeterCounts, MeterRow, MeterStore } from './meterStore.js';

export type DegradationStep = AppConfig['budgets']['degradation'][number]['step'];

/**
 * The only features a budget may degrade, in the only order they degrade (Phase 13). Routing,
 * safety validation and traffic alerts are deliberately absent: they never degrade for cost.
 */
export const DEGRADATION_ORDER: readonly DegradationStep[] = ['STREET_VIEW_FALLBACK_OFF', 'TILE_PREFETCH_OFF', 'CAMERA_REFRESH_SLOWED'];

/** Providers no budget ever stops: traffic feeds carry the alerts drivers rely on. */
export const NEVER_STOPPED: readonly MeteredProvider[] = ['traffic', 'feeds511'];

export interface MeterAlert {
  provider: string;
  kind: 'DAILY_CALLS' | 'MONTHLY_BUDGET' | 'MONTHLY_BUDGET_HARD_STOP';
  value: number;
  threshold: number;
}

/** Something the budget policy did or crossed. Each is emitted once per month (daily calls: per day). */
export type BudgetEvent =
  | { kind: 'THRESHOLD'; month: string; scope: 'total' | MeteredProvider; fraction: number; spendUsd: number; budgetUsd: number }
  | { kind: 'DEGRADATION'; month: string; step: DegradationStep; atFraction: number; totalFraction: number }
  | { kind: 'HARD_STOP'; month: string; scope: 'total' | MeteredProvider; atFraction: number; fraction: number }
  | { kind: 'DAILY_CALLS'; day: string; provider: MeteredProvider; calls: number; threshold: number };

export interface BudgetStatus {
  month: string;
  /** The monthly budget for everything (null = none set: dev / test only). */
  totalBudgetUsd: number | null;
  /** Metered spend this month (priced providers only), USD. */
  meteredSpendUsd: number;
  /** Known fixed monthly costs (hosting…), or null when not known yet. */
  fixedMonthlyUsd: number | null;
  /** (metered + fixed) / budget; null without a budget. */
  totalFraction: number | null;
  /** Alert fractions of the total budget crossed this month, e.g. [0.5, 0.8]. */
  thresholdsCrossed: number[];
  /** Degradation steps in force, always a prefix of the ladder. */
  degradation: DegradationStep[];
  ladder: Array<{ step: DegradationStep; atFraction: number; active: boolean }>;
  hardStopAtFraction: number;
  /** Priced providers refusing upstream calls right now (cache only). */
  hardStopped: MeteredProvider[];
  /** Never stopped or degraded for cost, whatever the spend. */
  neverDegraded: string[];
}

export interface MeterSnapshot {
  month: string;
  calls: Record<string, number>;
  cacheHits: Record<string, number>;
  /** Upstream attempts and failures this month. */
  requests: Record<string, number>;
  errors: Record<string, number>;
  /** USD; null where unit cost is unverified. */
  spendUsd: Record<string, number | null>;
  totalSpendUsd: number | null;
  /** UTC day the daily figures cover. */
  day: string;
  dailyCalls: Record<string, number>;
  dailyRequests: Record<string, number>;
  dailyErrors: Record<string, number>;
  /** errors / requests today; null with no requests today. */
  errorRate: Record<string, number | null>;
  /** USD for the day; null where unit cost is unverified. */
  dailySpendUsd: Record<string, number | null>;
  /** Configured daily call alert thresholds (budgets.dailyCallAlert). */
  dailyCallAlert: Record<string, number | null>;
  /** Thresholds crossed right now. */
  alerts: MeterAlert[];
  budget: BudgetStatus;
  /** The last sync with the shared meter (other processes' calls are only seen after one). */
  sync: { at: string | null; ok: boolean; error: string | null };
}

export type BudgetState = 'ok' | 'alert' | 'hard-stop';

const zero = (): MeterCounts => ({ calls: 0, requests: 0, errors: 0, cacheHits: 0 });
const add = (into: MeterCounts, c: Partial<MeterCounts>): void => {
  into.calls += c.calls ?? 0;
  into.requests += c.requests ?? 0;
  into.errors += c.errors ?? 0;
  into.cacheHits += c.cacheHits ?? 0;
};
const empty = (): Record<MeteredProvider, MeterCounts> => Object.fromEntries(METERED_PROVIDERS.map((p) => [p, zero()])) as Record<MeteredProvider, MeterCounts>;

export function monthBounds(month: string): { fromDay: string; toDay: string } {
  const [y, m] = month.split('-').map(Number) as [number, number];
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { fromDay: `${month}-01`, toDay: `${month}-${String(last).padStart(2, '0')}` };
}

/**
 * Counts metered provider calls, prices them with the configured unit costs and applies the
 * budget policy (Phase 13):
 *
 *  - **Shared.** Each process buffers its counts and `sync()`s them into the meter store (Postgres
 *    `meter_daily`) every `ops.meter.syncIntervalSeconds`, then reads the month back — so every
 *    API and worker process enforces the budget on what the whole deployment spent, and the
 *    actuals survive restarts. Between syncs a process adds its own unsynced calls.
 *  - **Alerts** at each `alertFractions` of the monthly budget (50 / 80 / 100 %).
 *  - **Degradation ladder** on the TOTAL budget: Street View fallback off → tile prefetch off →
 *    camera refresh slowed, each at its `atFraction` (≥ 100 %), always in that order.
 *  - **Hard stop** (circuit breaker, above the ladder): priced providers serve cache only.
 *    Never `traffic` / `feeds511`, never a free provider. Routing and safety validation are not
 *    metered providers at all: no budget state can touch them.
 */
export class Meter {
  private readonly store: MeterStore;
  private readonly now: () => Date;
  private loaded: { month: string; day: string; monthTotals: Record<MeteredProvider, MeterCounts>; dayTotals: Record<MeteredProvider, MeterCounts> };
  /** Local counts not yet written to the store. */
  private pending = new Map<string, MeterRow>();
  /** Written to the store but not yet included in `loaded` (a reload is in progress or failed). */
  private flushed: MeterRow[] = [];
  private syncing: Promise<void> | null = null;
  private lastSync: { at: string | null; ok: boolean; error: string | null } = { at: null, ok: true, error: null };
  private timer: NodeJS.Timeout | null = null;
  private readonly listeners: Array<(e: BudgetEvent) => void> = [];
  private emitted: { month: string; day: string; keys: Set<string> };

  constructor(
    private readonly budgets: AppConfig['budgets'],
    opts: { store?: MeterStore; now?: () => Date } = {},
  ) {
    this.store = opts.store ?? new MemoryMeterStore();
    this.now = opts.now ?? (() => new Date());
    this.loaded = { month: this.currentMonth(), day: this.currentDay(), monthTotals: empty(), dayTotals: empty() };
    this.emitted = { month: this.currentMonth(), day: this.currentDay(), keys: new Set() };
  }

  private currentDay(): string {
    return this.now().toISOString().slice(0, 10);
  }

  private currentMonth(): string {
    return this.now().toISOString().slice(0, 7);
  }

  // ---- recording ------------------------------------------------------------------------------

  private bump(provider: MeteredProvider, c: Partial<MeterCounts>): void {
    const day = this.currentDay();
    const key = `${day}|${provider}`;
    let row = this.pending.get(key);
    if (!row) {
      row = { day, provider, ...zero() };
      this.pending.set(key, row);
    }
    add(row, c);
    this.evaluate();
  }

  /** A successful (billable) upstream call; `units` lets weighted providers (tile requests) count by billable weight. */
  recordCall(provider: MeteredProvider, units = 1): void {
    this.bump(provider, { calls: units, requests: 1 });
  }

  /**
   * A failed upstream call (counted for error rates, not priced). `attemptCounted`: the caller
   * already counted this attempt with recordCall (a source billed per attempt, e.g. a feed poll).
   */
  recordError(provider: MeteredProvider, attemptCounted = false): void {
    this.bump(provider, attemptCounted ? { errors: 1 } : { requests: 1, errors: 1 });
  }

  recordCacheHit(provider: MeteredProvider): void {
    this.bump(provider, { cacheHits: 1 });
  }

  // ---- sharing --------------------------------------------------------------------------------

  /**
   * Write this process's counts to the shared store and read the month (and today) back. Never
   * loses counts: a failed write is retried at the next sync, and counts written but not yet
   * read back are still added locally.
   */
  sync(): Promise<void> {
    if (this.syncing) return this.syncing;
    this.syncing = this.doSync().finally(() => {
      this.syncing = null;
    });
    return this.syncing;
  }

  private async doSync(): Promise<void> {
    const at = this.now().toISOString();
    let error: string | null = null;
    if (this.pending.size > 0) {
      const batch = [...this.pending.values()];
      this.pending = new Map();
      this.flushed.push(...batch);
      try {
        await this.store.add(batch);
      } catch (e) {
        error = e instanceof Error ? e.message : String(e);
        this.flushed = this.flushed.filter((r) => !batch.includes(r));
        for (const r of batch) {
          const key = `${r.day}|${r.provider}`;
          const cur = this.pending.get(key);
          if (cur) add(cur, r);
          else this.pending.set(key, r);
        }
      }
    }
    const month = this.currentMonth();
    const day = this.currentDay();
    const flushedBefore = this.flushed.length;
    try {
      const { fromDay, toDay } = monthBounds(month);
      const [m, d] = await Promise.all([this.store.totals(fromDay, toDay), this.store.totals(day, day)]);
      const monthTotals = empty();
      const dayTotals = empty();
      for (const p of METERED_PROVIDERS) {
        if (m[p]) add(monthTotals[p], m[p]);
        if (d[p]) add(dayTotals[p], d[p]);
      }
      this.loaded = { month, day, monthTotals, dayTotals };
      this.flushed.splice(0, flushedBefore);
    } catch (e) {
      error ??= e instanceof Error ? e.message : String(e);
    }
    this.lastSync = { at, ok: error === null, error };
    this.evaluate();
  }

  /** Sync every `intervalSeconds` until stopped (unref'd: never keeps a process alive). */
  start(intervalSeconds: number): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.sync(), intervalSeconds * 1000);
    this.timer.unref();
  }

  /** Stop syncing and write what's left. */
  async close(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.sync();
  }

  /** Per-day rows from the shared store (reports). Syncs first so this process's calls are in. */
  async days(fromDay: string, toDay: string): Promise<MeterRow[]> {
    await this.sync();
    return this.store.days(fromDay, toDay);
  }

  // ---- views ----------------------------------------------------------------------------------

  private counts(scope: 'month' | 'day'): Record<MeteredProvider, MeterCounts> {
    const prefix = scope === 'month' ? this.currentMonth() : this.currentDay();
    const out = empty();
    const base = scope === 'month' ? this.loaded.month === prefix && this.loaded.monthTotals : this.loaded.day === prefix && this.loaded.dayTotals;
    if (base) for (const p of METERED_PROVIDERS) add(out[p], base[p]);
    for (const r of this.flushed) if (r.day.startsWith(prefix)) add(out[r.provider], r);
    for (const r of this.pending.values()) if (r.day.startsWith(prefix)) add(out[r.provider], r);
    return out;
  }

  private spendOf(counts: Record<MeteredProvider, MeterCounts>, p: MeteredProvider): number | null {
    const unit = this.budgets.unitCostUsd[p];
    return unit === null ? null : unit * counts[p].calls;
  }

  private meteredSpend(counts: Record<MeteredProvider, MeterCounts>): { total: number; anyPriced: boolean } {
    let total = 0;
    let anyPriced = false;
    for (const p of METERED_PROVIDERS) {
      const s = this.spendOf(counts, p);
      if (s !== null) {
        anyPriced = true;
        total += s;
      }
    }
    return { total, anyPriced };
  }

  private totalFractionOf(counts: Record<MeteredProvider, MeterCounts>): number | null {
    const budget = this.budgets.monthlyUsd.total;
    if (budget === null || budget <= 0) return null;
    return (this.meteredSpend(counts).total + (this.budgets.fixedMonthlyUsd ?? 0)) / budget;
  }

  private providerFraction(counts: Record<MeteredProvider, MeterCounts>, p: MeteredProvider): number | null {
    const budget = this.budgets.monthlyUsd[p];
    const spend = this.spendOf(counts, p);
    if (budget === null || budget <= 0 || spend === null) return null;
    return spend / budget;
  }

  /** (metered + fixed spend) / total budget this month; null without a total budget. */
  totalFraction(): number | null {
    return this.totalFractionOf(this.counts('month'));
  }

  /** The degradation steps in force — always a prefix of the ladder, so always in order. */
  activeDegradation(): DegradationStep[] {
    const f = this.totalFraction();
    if (f === null) return [];
    return this.budgets.degradation.filter((s) => f >= s.atFraction).map((s) => s.step);
  }

  isDegraded(step: DegradationStep): boolean {
    return this.activeDegradation().includes(step);
  }

  /** Could a budget ever stop this provider? Never traffic, never a free provider. */
  private stoppable(p: MeteredProvider): boolean {
    return !NEVER_STOPPED.includes(p) && this.budgets.unitCostUsd[p] !== 0;
  }

  /** Budget state for a provider, considering both its own ceiling and the total ceiling. */
  budgetState(provider: MeteredProvider): BudgetState {
    const counts = this.counts('month');
    const fractions = [this.providerFraction(counts, provider), this.totalFractionOf(counts)].filter((f): f is number => f !== null);
    const f = fractions.length > 0 ? Math.max(...fractions) : 0;
    if (f >= this.budgets.hardStopAtFraction && this.stoppable(provider)) return 'hard-stop';
    if (f >= Math.min(...this.budgets.alertFractions)) return 'alert';
    return 'ok';
  }

  budget(): BudgetStatus {
    const counts = this.counts('month');
    const totalFraction = this.totalFractionOf(counts);
    const degradation = this.activeDegradation();
    return {
      month: this.currentMonth(),
      totalBudgetUsd: this.budgets.monthlyUsd.total,
      meteredSpendUsd: round6(this.meteredSpend(counts).total),
      fixedMonthlyUsd: this.budgets.fixedMonthlyUsd,
      totalFraction: totalFraction === null ? null : round6(totalFraction),
      thresholdsCrossed: totalFraction === null ? [] : this.budgets.alertFractions.filter((a) => totalFraction >= a),
      degradation,
      ladder: this.budgets.degradation.map((s) => ({ step: s.step, atFraction: s.atFraction, active: degradation.includes(s.step) })),
      hardStopAtFraction: this.budgets.hardStopAtFraction,
      hardStopped: METERED_PROVIDERS.filter((p) => this.budgetState(p) === 'hard-stop'),
      neverDegraded: ['routing', 'safety validation', 'traffic alerts (traffic, feeds511)'],
    };
  }

  // ---- events ---------------------------------------------------------------------------------

  /** Listen for thresholds crossed, degradation steps and hard stops (the alerter subscribes). */
  onEvent(listener: (e: BudgetEvent) => void): void {
    this.listeners.push(listener);
  }

  private emit(key: string, e: BudgetEvent): void {
    if (this.emitted.keys.has(key)) return;
    this.emitted.keys.add(key);
    for (const l of this.listeners) {
      try {
        l(e);
      } catch {
        // a listener's failure never affects metering
      }
    }
  }

  /** Emit anything newly crossed: thresholds, then the ladder in order, then hard stops. */
  private evaluate(): void {
    if (this.listeners.length === 0) return;
    const month = this.currentMonth();
    const day = this.currentDay();
    if (this.emitted.month !== month) this.emitted = { month, day, keys: new Set() };
    if (this.emitted.day !== day) {
      this.emitted.day = day;
      for (const k of [...this.emitted.keys]) if (k.startsWith('daily:')) this.emitted.keys.delete(k);
    }
    const counts = this.counts('month');
    const scopes: Array<{ scope: 'total' | MeteredProvider; fraction: number | null; budget: number | null; spend: number }> = [
      { scope: 'total', fraction: this.totalFractionOf(counts), budget: this.budgets.monthlyUsd.total, spend: this.meteredSpend(counts).total + (this.budgets.fixedMonthlyUsd ?? 0) },
      ...METERED_PROVIDERS.map((p) => ({ scope: p, fraction: this.providerFraction(counts, p), budget: this.budgets.monthlyUsd[p], spend: this.spendOf(counts, p) ?? 0 })),
    ];
    for (const s of scopes) {
      if (s.fraction === null || s.budget === null) continue;
      for (const a of this.budgets.alertFractions) {
        if (s.fraction >= a) this.emit(`threshold:${s.scope}:${a}`, { kind: 'THRESHOLD', month, scope: s.scope, fraction: a, spendUsd: round6(s.spend), budgetUsd: s.budget });
      }
    }
    const total = scopes[0]!.fraction;
    if (total !== null) {
      for (const step of this.budgets.degradation) {
        if (total >= step.atFraction) this.emit(`degradation:${step.step}`, { kind: 'DEGRADATION', month, step: step.step, atFraction: step.atFraction, totalFraction: round6(total) });
      }
    }
    for (const s of scopes) {
      if (s.fraction !== null && s.fraction >= this.budgets.hardStopAtFraction) {
        this.emit(`hardstop:${s.scope}`, { kind: 'HARD_STOP', month, scope: s.scope, atFraction: this.budgets.hardStopAtFraction, fraction: round6(s.fraction) });
      }
    }
    const today = this.counts('day');
    for (const p of METERED_PROVIDERS) {
      const limit = this.budgets.dailyCallAlert[p];
      if (limit !== null && today[p].calls >= limit) this.emit(`daily:${p}`, { kind: 'DAILY_CALLS', day, provider: p, calls: today[p].calls, threshold: limit });
    }
  }

  // ---- snapshot -------------------------------------------------------------------------------

  snapshot(): MeterSnapshot {
    const month = this.counts('month');
    const today = this.counts('day');
    const pick = (c: Record<MeteredProvider, MeterCounts>, k: keyof MeterCounts): Record<string, number> =>
      Object.fromEntries(METERED_PROVIDERS.filter((p) => c[p][k] !== 0).map((p) => [p, c[p][k]]));
    const spendUsd: Record<string, number | null> = {};
    const dailySpendUsd: Record<string, number | null> = {};
    const errorRate: Record<string, number | null> = {};
    const alerts: MeterAlert[] = [];
    for (const p of METERED_PROVIDERS) {
      spendUsd[p] = this.spendOf(month, p);
      dailySpendUsd[p] = this.spendOf(today, p);
      errorRate[p] = today[p].requests > 0 ? round6(today[p].errors / today[p].requests) : null;
      const dailyLimit = this.budgets.dailyCallAlert[p];
      if (dailyLimit !== null && today[p].calls >= dailyLimit) alerts.push({ provider: p, kind: 'DAILY_CALLS', value: today[p].calls, threshold: dailyLimit });
      const budget = this.budgets.monthlyUsd[p];
      const s = spendUsd[p];
      if (s !== null && budget !== null && budget > 0) {
        if (s >= budget * this.budgets.hardStopAtFraction) alerts.push({ provider: p, kind: 'MONTHLY_BUDGET_HARD_STOP', value: s, threshold: budget * this.budgets.hardStopAtFraction });
        else if (s >= budget * Math.min(...this.budgets.alertFractions)) alerts.push({ provider: p, kind: 'MONTHLY_BUDGET', value: s, threshold: budget * Math.min(...this.budgets.alertFractions) });
      }
    }
    const { total, anyPriced } = this.meteredSpend(month);
    return {
      month: this.currentMonth(),
      calls: pick(month, 'calls'),
      cacheHits: pick(month, 'cacheHits'),
      requests: pick(month, 'requests'),
      errors: pick(month, 'errors'),
      spendUsd,
      totalSpendUsd: anyPriced ? total : null,
      day: this.currentDay(),
      dailyCalls: pick(today, 'calls'),
      dailyRequests: pick(today, 'requests'),
      dailyErrors: pick(today, 'errors'),
      errorRate,
      dailySpendUsd,
      dailyCallAlert: { ...this.budgets.dailyCallAlert },
      alerts,
      budget: this.budget(),
      sync: { ...this.lastSync },
    };
  }
}

const round6 = (n: number): number => Math.round(n * 1e6) / 1e6;

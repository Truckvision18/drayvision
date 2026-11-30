import type { AppConfig, MeteredProvider } from '../../config/index.js';

export interface MeterAlert {
  provider: string;
  kind: 'DAILY_CALLS' | 'MONTHLY_BUDGET' | 'MONTHLY_BUDGET_HARD_STOP';
  value: number;
  threshold: number;
}

export interface MeterSnapshot {
  month: string;
  calls: Record<string, number>;
  cacheHits: Record<string, number>;
  /** USD; null where unit cost is unverified. */
  spendUsd: Record<string, number | null>;
  totalSpendUsd: number | null;
  /** UTC day the daily figures cover. */
  day: string;
  dailyCalls: Record<string, number>;
  /** USD for the day; null where unit cost is unverified. */
  dailySpendUsd: Record<string, number | null>;
  /** Configured daily call alert thresholds (budgets.dailyCallAlert). */
  dailyCallAlert: Record<string, number | null>;
  /** Thresholds crossed right now — the ops dashboard (Phase 13) shows and alerts on these. */
  alerts: MeterAlert[];
}

export type BudgetState = 'ok' | 'alert' | 'hard-stop';

/**
 * Counts metered provider calls and cache hits, prices them with configured unit costs, and
 * enforces monthly budgets. In-memory for the scaffold; Phase 13 persists to Postgres so
 * actuals survive restarts and can replace the planning figures in docs/COSTS.md.
 */
export class Meter {
  private month: string;
  private day: string;
  private calls: Record<string, number> = {};
  private hits: Record<string, number> = {};
  private dayCalls: Record<string, number> = {};

  constructor(
    private readonly budgets: AppConfig['budgets'],
    private readonly now: () => Date = () => new Date(),
  ) {
    this.month = this.currentMonth();
    this.day = this.currentDay();
  }

  private currentDay(): string {
    return this.now().toISOString().slice(0, 10);
  }

  private currentMonth(): string {
    return this.now().toISOString().slice(0, 7);
  }

  private rollover(): void {
    const m = this.currentMonth();
    if (m !== this.month) {
      this.month = m;
      this.calls = {};
      this.hits = {};
    }
    const d = this.currentDay();
    if (d !== this.day) {
      this.day = d;
      this.dayCalls = {};
    }
  }

  /** Record metered usage; `units` lets weighted providers (tile requests) count by billable weight. */
  recordCall(provider: MeteredProvider, units = 1): void {
    this.rollover();
    this.calls[provider] = (this.calls[provider] ?? 0) + units;
    this.dayCalls[provider] = (this.dayCalls[provider] ?? 0) + units;
  }

  recordCacheHit(provider: MeteredProvider): void {
    this.rollover();
    this.hits[provider] = (this.hits[provider] ?? 0) + 1;
  }

  private spend(provider: MeteredProvider): number | null {
    const unit = this.budgets.unitCostUsd[provider];
    return unit === null ? null : unit * (this.calls[provider] ?? 0);
  }

  /** Budget state for a provider, considering both its own ceiling and the total ceiling. */
  budgetState(provider: MeteredProvider): BudgetState {
    this.rollover();
    const states: BudgetState[] = [
      this.compare(this.spend(provider), this.budgets.monthlyUsd[provider]),
      this.compare(this.snapshot().totalSpendUsd, this.budgets.monthlyUsd.total),
    ];
    if (states.includes('hard-stop')) return 'hard-stop';
    if (states.includes('alert')) return 'alert';
    return 'ok';
  }

  private compare(spend: number | null, budget: number | null): BudgetState {
    if (spend === null || budget === null || budget === 0) return 'ok';
    const frac = spend / budget;
    if (frac >= this.budgets.hardStopAtFraction) return 'hard-stop';
    if (frac >= this.budgets.alertAtFraction) return 'alert';
    return 'ok';
  }

  snapshot(): MeterSnapshot {
    this.rollover();
    const providers = Object.keys(this.budgets.unitCostUsd) as MeteredProvider[];
    const spendUsd: Record<string, number | null> = {};
    const dailySpendUsd: Record<string, number | null> = {};
    const alerts: MeterAlert[] = [];
    let total: number | null = 0;
    let anyPriced = false;
    for (const p of providers) {
      const s = this.spend(p);
      spendUsd[p] = s;
      const unit = this.budgets.unitCostUsd[p];
      dailySpendUsd[p] = unit === null ? null : unit * (this.dayCalls[p] ?? 0);
      if (s !== null) {
        anyPriced = true;
        total = (total ?? 0) + s;
      }
      const dailyLimit = this.budgets.dailyCallAlert[p];
      if (dailyLimit !== null && (this.dayCalls[p] ?? 0) >= dailyLimit) alerts.push({ provider: p, kind: 'DAILY_CALLS', value: this.dayCalls[p] ?? 0, threshold: dailyLimit });
      const budget = this.budgets.monthlyUsd[p];
      if (s !== null && budget !== null && budget > 0) {
        if (s >= budget * this.budgets.hardStopAtFraction) alerts.push({ provider: p, kind: 'MONTHLY_BUDGET_HARD_STOP', value: s, threshold: budget * this.budgets.hardStopAtFraction });
        else if (s >= budget * this.budgets.alertAtFraction) alerts.push({ provider: p, kind: 'MONTHLY_BUDGET', value: s, threshold: budget * this.budgets.alertAtFraction });
      }
    }
    return {
      month: this.month,
      calls: { ...this.calls },
      cacheHits: { ...this.hits },
      spendUsd,
      totalSpendUsd: anyPriced ? total : null,
      day: this.day,
      dailyCalls: { ...this.dayCalls },
      dailySpendUsd,
      dailyCallAlert: { ...this.budgets.dailyCallAlert },
      alerts,
    };
  }
}

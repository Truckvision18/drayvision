import type pg from 'pg';
import { METERED_PROVIDERS, type MeteredProvider } from '../../config/index.js';

export interface MeterCounts {
  /** Billable units (tile requests weighted; 1 per call otherwise). */
  calls: number;
  /** Upstream attempts: successes + errors. */
  requests: number;
  errors: number;
  cacheHits: number;
}

export interface MeterRow extends MeterCounts {
  /** UTC day, YYYY-MM-DD. */
  day: string;
  provider: MeteredProvider;
}

/** Where every process's metered counts meet (Phase 13). */
export interface MeterStore {
  /** Add these increments (one row per day + provider). */
  add(rows: readonly MeterRow[]): Promise<void>;
  /** Totals per provider over [fromDay, toDay], inclusive. */
  totals(fromDay: string, toDay: string): Promise<Partial<Record<MeteredProvider, MeterCounts>>>;
  /** Per-day rows over [fromDay, toDay], inclusive, by day then provider. */
  days(fromDay: string, toDay: string): Promise<MeterRow[]>;
}

const isProvider = (p: string): p is MeteredProvider => (METERED_PROVIDERS as readonly string[]).includes(p);

/** One process (dev without a database, tests). */
export class MemoryMeterStore implements MeterStore {
  private readonly rows = new Map<string, MeterRow>();

  async add(rows: readonly MeterRow[]): Promise<void> {
    for (const r of rows) {
      const key = `${r.day}|${r.provider}`;
      const cur = this.rows.get(key) ?? { day: r.day, provider: r.provider, calls: 0, requests: 0, errors: 0, cacheHits: 0 };
      cur.calls += r.calls;
      cur.requests += r.requests;
      cur.errors += r.errors;
      cur.cacheHits += r.cacheHits;
      this.rows.set(key, cur);
    }
  }

  async totals(fromDay: string, toDay: string): Promise<Partial<Record<MeteredProvider, MeterCounts>>> {
    const out: Partial<Record<MeteredProvider, MeterCounts>> = {};
    for (const r of await this.days(fromDay, toDay)) {
      const t = (out[r.provider] ??= { calls: 0, requests: 0, errors: 0, cacheHits: 0 });
      t.calls += r.calls;
      t.requests += r.requests;
      t.errors += r.errors;
      t.cacheHits += r.cacheHits;
    }
    return out;
  }

  async days(fromDay: string, toDay: string): Promise<MeterRow[]> {
    return [...this.rows.values()]
      .filter((r) => r.day >= fromDay && r.day <= toDay)
      .map((r) => ({ ...r }))
      .sort((a, b) => a.day.localeCompare(b.day) || a.provider.localeCompare(b.provider));
  }
}

/** Postgres `meter_daily` (migration 009): shared by every API and worker process. */
export class PgMeterStore implements MeterStore {
  constructor(private readonly pool: pg.Pool) {}

  async add(rows: readonly MeterRow[]): Promise<void> {
    if (rows.length === 0) return;
    // One statement: all of this batch or none of it.
    const values: unknown[] = [];
    const tuples = rows.map((r, i) => {
      values.push(r.day, r.provider, r.calls, r.requests, r.errors, r.cacheHits);
      const b = i * 6;
      return `($${b + 1}::date, $${b + 2}, $${b + 3}::double precision, $${b + 4}::bigint, $${b + 5}::bigint, $${b + 6}::bigint)`;
    });
    await this.pool.query(
      `INSERT INTO meter_daily (day, provider, calls, requests, errors, cache_hits) VALUES ${tuples.join(', ')}
       ON CONFLICT (day, provider) DO UPDATE SET
         calls = meter_daily.calls + EXCLUDED.calls,
         requests = meter_daily.requests + EXCLUDED.requests,
         errors = meter_daily.errors + EXCLUDED.errors,
         cache_hits = meter_daily.cache_hits + EXCLUDED.cache_hits`,
      values,
    );
  }

  async totals(fromDay: string, toDay: string): Promise<Partial<Record<MeteredProvider, MeterCounts>>> {
    const r = await this.pool.query<{ provider: string; calls: number; requests: string; errors: string; cache_hits: string }>(
      `SELECT provider, SUM(calls)::double precision AS calls, SUM(requests)::text AS requests, SUM(errors)::text AS errors, SUM(cache_hits)::text AS cache_hits
         FROM meter_daily WHERE day BETWEEN $1::date AND $2::date GROUP BY provider`,
      [fromDay, toDay],
    );
    const out: Partial<Record<MeteredProvider, MeterCounts>> = {};
    for (const x of r.rows) {
      if (!isProvider(x.provider)) continue;
      out[x.provider] = { calls: Number(x.calls), requests: Number(x.requests), errors: Number(x.errors), cacheHits: Number(x.cache_hits) };
    }
    return out;
  }

  async days(fromDay: string, toDay: string): Promise<MeterRow[]> {
    const r = await this.pool.query<{ day: string; provider: string; calls: number; requests: string; errors: string; cache_hits: string }>(
      `SELECT to_char(day, 'YYYY-MM-DD') AS day, provider, calls, requests::text, errors::text, cache_hits::text
         FROM meter_daily WHERE day BETWEEN $1::date AND $2::date ORDER BY day, provider`,
      [fromDay, toDay],
    );
    return r.rows
      .filter((x) => isProvider(x.provider))
      .map((x) => ({ day: x.day, provider: x.provider as MeteredProvider, calls: Number(x.calls), requests: Number(x.requests), errors: Number(x.errors), cacheHits: Number(x.cache_hits) }));
  }
}

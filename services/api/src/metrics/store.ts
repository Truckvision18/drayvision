import type pg from 'pg';

/**
 * Product metrics storage (Phase 12). Two kinds of rows, neither with a location:
 *  - daily activity per PSEUDONYM (driver_key = HMAC of the device id and the month, rotated
 *    monthly; the key never leaves the server) — enough to count monthly active drivers and
 *    repeat use, nothing more. Purged after metrics.activityRetentionDays.
 *  - plain daily counters (route sessions).
 * No method returns a driver_key: only counts leave this store.
 */
export interface MetricsStore {
  /** When the pipeline started measuring. The first call records `at`; later calls return the first value. */
  start(at: Date): Promise<string>;
  /** Idempotent: one row per (day, driver_key). */
  touchActivity(day: string, driverKey: string): Promise<void>;
  /** Distinct drivers active in [fromDay, toDay), and how many of them were active on 2+ days. */
  activity(fromDay: string, toDay: string): Promise<{ drivers: number; repeatDrivers: number }>;
  increment(name: string, day: string, by?: number): Promise<void>;
  /** Sum of a counter over [fromDay, toDay). */
  counter(name: string, fromDay: string, toDay: string): Promise<number>;
  /** Deletes activity rows before `beforeDay`. Returns how many. */
  purgeActivity(beforeDay: string): Promise<number>;
}

export class MemoryMetricsStore implements MetricsStore {
  private startedAt: string | null = null;
  private readonly days = new Map<string, Set<string>>();
  private readonly counters = new Map<string, number>();

  async start(at: Date): Promise<string> {
    this.startedAt ??= at.toISOString();
    return this.startedAt;
  }
  async touchActivity(day: string, driverKey: string): Promise<void> {
    const set = this.days.get(day) ?? new Set<string>();
    set.add(driverKey);
    this.days.set(day, set);
  }
  async activity(fromDay: string, toDay: string): Promise<{ drivers: number; repeatDrivers: number }> {
    const perDriver = new Map<string, number>();
    for (const [day, keys] of this.days) {
      if (day < fromDay || day >= toDay) continue;
      for (const k of keys) perDriver.set(k, (perDriver.get(k) ?? 0) + 1);
    }
    return { drivers: perDriver.size, repeatDrivers: [...perDriver.values()].filter((n) => n >= 2).length };
  }
  async increment(name: string, day: string, by = 1): Promise<void> {
    const k = `${name}|${day}`;
    this.counters.set(k, (this.counters.get(k) ?? 0) + by);
  }
  async counter(name: string, fromDay: string, toDay: string): Promise<number> {
    let sum = 0;
    for (const [k, v] of this.counters) {
      const [n, day] = k.split('|') as [string, string];
      if (n === name && day >= fromDay && day < toDay) sum += v;
    }
    return sum;
  }
  async purgeActivity(beforeDay: string): Promise<number> {
    let n = 0;
    for (const [day, keys] of [...this.days]) {
      if (day < beforeDay) {
        n += keys.size;
        this.days.delete(day);
      }
    }
    return n;
  }
}

export class PgMetricsStore implements MetricsStore {
  constructor(private readonly pool: pg.Pool) {}

  async start(at: Date): Promise<string> {
    await this.pool.query('INSERT INTO metrics_pipeline (id, started_at) VALUES (1, $1) ON CONFLICT (id) DO NOTHING', [at.toISOString()]);
    const { rows } = await this.pool.query<{ started_at: Date }>('SELECT started_at FROM metrics_pipeline WHERE id = 1');
    return new Date(rows[0]!.started_at).toISOString();
  }
  async touchActivity(day: string, driverKey: string): Promise<void> {
    await this.pool.query('INSERT INTO driver_activity_days (day, driver_key) VALUES ($1, $2) ON CONFLICT DO NOTHING', [day, driverKey]);
  }
  async activity(fromDay: string, toDay: string): Promise<{ drivers: number; repeatDrivers: number }> {
    const { rows } = await this.pool.query<{ drivers: number; repeat_drivers: number }>(
      `SELECT count(*)::int AS drivers, (count(*) FILTER (WHERE days >= 2))::int AS repeat_drivers
         FROM (SELECT driver_key, count(*) AS days FROM driver_activity_days WHERE day >= $1 AND day < $2 GROUP BY driver_key) t`,
      [fromDay, toDay],
    );
    return { drivers: rows[0]?.drivers ?? 0, repeatDrivers: rows[0]?.repeat_drivers ?? 0 };
  }
  async increment(name: string, day: string, by = 1): Promise<void> {
    await this.pool.query(
      'INSERT INTO metric_counters (name, day, value) VALUES ($1, $2, $3) ON CONFLICT (name, day) DO UPDATE SET value = metric_counters.value + EXCLUDED.value',
      [name, day, by],
    );
  }
  async counter(name: string, fromDay: string, toDay: string): Promise<number> {
    const { rows } = await this.pool.query<{ total: string | null }>('SELECT sum(value) AS total FROM metric_counters WHERE name = $1 AND day >= $2 AND day < $3', [
      name,
      fromDay,
      toDay,
    ]);
    return Number(rows[0]?.total ?? 0);
  }
  async purgeActivity(beforeDay: string): Promise<number> {
    const r = await this.pool.query('DELETE FROM driver_activity_days WHERE day < $1', [beforeDay]);
    return r.rowCount ?? 0;
  }
}

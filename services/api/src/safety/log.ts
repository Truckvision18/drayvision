import { SafetyValidationLogSchema, type SafetyValidationLog } from '@drayvision/shared';
import type pg from 'pg';

/**
 * Every validation — pass or reject — is recorded under its route_id with the restriction
 * dataset version and the exact inputs (geometry, truck dimensions, safety config), so a
 * disputed route can be replayed against the data that judged it (POST /safety/replay).
 *
 * Recording is part of validating: if the log can't be written, the route is not served.
 */
export interface ValidationLogStore {
  record(entry: SafetyValidationLog): Promise<void>;
  get(validationId: string): Promise<SafetyValidationLog | null>;
  byRoute(routeId: string): Promise<SafetyValidationLog[]>;
}

/** In-memory log (tests, dev without a database). Bounded: oldest entries drop first. */
export class MemoryValidationLog implements ValidationLogStore {
  private readonly entries = new Map<string, SafetyValidationLog>();
  constructor(private readonly max = 100_000) {}

  async record(entry: SafetyValidationLog): Promise<void> {
    this.entries.set(entry.validation_id, SafetyValidationLogSchema.parse(entry));
    while (this.entries.size > this.max) this.entries.delete(this.entries.keys().next().value!);
  }

  async get(validationId: string): Promise<SafetyValidationLog | null> {
    return this.entries.get(validationId) ?? null;
  }

  async byRoute(routeId: string): Promise<SafetyValidationLog[]> {
    return [...this.entries.values()].filter((e) => e.route_id === routeId);
  }

  get size(): number {
    return this.entries.size;
  }
}

/** Postgres log (migration 004_safety.sql). Rows are re-validated on read. */
export class PgValidationLog implements ValidationLogStore {
  constructor(private readonly pool: pg.Pool) {}

  async record(e: SafetyValidationLog): Promise<void> {
    await this.pool.query(
      `INSERT INTO safety_validations (validation_id, route_id, candidate_index, account_id, reason, status, restrictions_version, validated_at, entry)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [e.validation_id, e.route_id, e.candidate_index, e.account_id, e.reason, e.result.status, e.restrictions_version, e.validated_at, JSON.stringify(e)],
    );
  }

  async get(validationId: string): Promise<SafetyValidationLog | null> {
    const r = await this.pool.query<{ entry: unknown }>('SELECT entry FROM safety_validations WHERE validation_id = $1', [validationId]);
    return r.rows[0] ? SafetyValidationLogSchema.parse(r.rows[0].entry) : null;
  }

  async byRoute(routeId: string): Promise<SafetyValidationLog[]> {
    const r = await this.pool.query<{ entry: unknown }>('SELECT entry FROM safety_validations WHERE route_id = $1 ORDER BY validated_at', [routeId]);
    return r.rows.map((x) => SafetyValidationLogSchema.parse(x.entry));
  }
}

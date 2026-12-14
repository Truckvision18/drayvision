import { SafetyValidationLogSchema, type SafetyValidationLog } from '@drayvision/shared';
import type pg from 'pg';

/**
 * Every validation — pass or reject — is recorded under its route_id with the restriction
 * dataset version and the exact inputs (geometry, truck dimensions, safety config), so a
 * disputed route can be replayed against the data that judged it (POST /safety/replay).
 *
 * Recording is part of validating: if the log can't be written, the route is not served.
 */
/** Phase 13 daily ops summary: how many candidates were validated / rejected, and the hazards that rejected them. */
export interface ValidationSummary {
  validations: number;
  rejections: number;
  top_hazards: Array<{ hazard_id: string; type: string; source_name: string; rejections: number }>;
}

export interface ValidationLogStore {
  record(entry: SafetyValidationLog): Promise<void>;
  get(validationId: string): Promise<SafetyValidationLog | null>;
  byRoute(routeId: string): Promise<SafetyValidationLog[]>;
  /** Validations in [fromIso, toIso). */
  summary(fromIso: string, toIso: string, topN: number): Promise<ValidationSummary>;
}

function summarize(entries: Iterable<SafetyValidationLog>, fromIso: string, toIso: string, topN: number): ValidationSummary {
  const from = Date.parse(fromIso);
  const to = Date.parse(toIso);
  let validations = 0;
  let rejections = 0;
  const hazards = new Map<string, { hazard_id: string; type: string; source_name: string; rejections: number }>();
  for (const e of entries) {
    const t = Date.parse(e.validated_at);
    if (t < from || t >= to) continue;
    validations++;
    if (e.result.status !== 'REJECT') continue;
    rejections++;
    for (const v of e.result.violations) {
      const h = hazards.get(v.hazard_id) ?? { hazard_id: v.hazard_id, type: v.type, source_name: v.source.source_name, rejections: 0 };
      h.rejections++;
      hazards.set(v.hazard_id, h);
    }
  }
  const top_hazards = [...hazards.values()].sort((a, b) => b.rejections - a.rejections || a.hazard_id.localeCompare(b.hazard_id)).slice(0, topN);
  return { validations, rejections, top_hazards };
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

  async summary(fromIso: string, toIso: string, topN: number): Promise<ValidationSummary> {
    return summarize(this.entries.values(), fromIso, toIso, topN);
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

  async summary(fromIso: string, toIso: string, topN: number): Promise<ValidationSummary> {
    const [counts, top] = await Promise.all([
      this.pool.query<{ validations: number; rejections: number }>(
        `SELECT count(*)::int AS validations, (count(*) FILTER (WHERE status = 'REJECT'))::int AS rejections
           FROM safety_validations WHERE validated_at >= $1 AND validated_at < $2`,
        [fromIso, toIso],
      ),
      this.pool.query<{ hazard_id: string; type: string; source_name: string; rejections: number }>(
        `SELECT v->>'hazard_id' AS hazard_id, v->>'type' AS type, COALESCE(v->'source'->>'source_name', '') AS source_name, count(*)::int AS rejections
           FROM safety_validations s CROSS JOIN LATERAL jsonb_array_elements(s.entry->'result'->'violations') v
          WHERE s.validated_at >= $1 AND s.validated_at < $2 AND s.status = 'REJECT'
          GROUP BY 1, 2, 3 ORDER BY rejections DESC, hazard_id LIMIT $3`,
        [fromIso, toIso, topN],
      ),
    ]);
    return { validations: counts.rows[0]?.validations ?? 0, rejections: counts.rows[0]?.rejections ?? 0, top_hazards: top.rows };
  }
}

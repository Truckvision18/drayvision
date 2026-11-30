import { randomUUID } from 'node:crypto';
import {
  HazardReportSchema,
  type HazardReport,
  type HazardReportCreateSchema,
  type HazardReportStatus,
  type HazardReviewDecisionSchema,
} from '@drayvision/shared';
import type pg from 'pg';
import type { z } from 'zod';

type CreateInput = z.output<typeof HazardReportCreateSchema>;
type Decision = z.output<typeof HazardReviewDecisionSchema>;

/**
 * Driver hazard reports and their review queue (Phase 5). Reports are INPUT, NOT TRUTH:
 * nothing here changes live validation. An ACCEPTED report waits for the restriction pipeline
 * to build it into a new dataset version (with REVIEWED_DRIVER_REPORT provenance); when the API
 * boots on that version the report becomes SHIPPED and the reporter is acknowledged.
 *
 *   SUBMITTED → ACCEPTED → SHIPPED
 *            ↘ REJECTED
 */
export class ReportStateError extends Error {
  constructor(
    readonly id: string,
    readonly from: HazardReportStatus,
    readonly to: string,
  ) {
    super(`Report ${id} is ${from}; it can't move to ${to}`);
  }
}

export interface HazardReportStore {
  create(accountId: string, input: CreateInput, now: Date): Promise<HazardReport>;
  get(id: string): Promise<HazardReport | null>;
  mine(accountId: string): Promise<HazardReport[]>;
  queue(status: HazardReportStatus): Promise<HazardReport[]>;
  /** Reports filed by an account since `since` (rate limit). */
  countSince(accountId: string, since: Date): Promise<number>;
  review(id: string, decision: Decision, now: Date): Promise<HazardReport>;
  /** Mark ACCEPTED reports whose records are in the live dataset as SHIPPED. Returns the ones it changed. */
  markShipped(datasetVersion: string, recordsByReport: Map<string, string[]>, now: Date): Promise<HazardReport[]>;
}

export function newReport(accountId: string, input: CreateInput, now: Date): HazardReport {
  const at = now.toISOString();
  return HazardReportSchema.parse({
    id: randomUUID(),
    account_id: accountId,
    kind: input.kind,
    location: input.location,
    hazard_id: input.hazard_id ?? null,
    route_id: input.route_id ?? null,
    maneuver_index: input.maneuver_index ?? null,
    observed_clearance_m: input.observed_clearance_m ?? null,
    observed_restriction: input.observed_restriction ?? null,
    note: input.note,
    status: 'SUBMITTED',
    created_at: at,
    updated_at: at,
    review: null,
    shipped: null,
    acknowledgement: null,
  });
}

export function applyReview(r: HazardReport, d: Decision, now: Date): HazardReport {
  if (r.status !== 'SUBMITTED') throw new ReportStateError(r.id, r.status, d.decision === 'ACCEPT' ? 'ACCEPTED' : 'REJECTED');
  const at = now.toISOString();
  const review = { decision: d.decision, reviewer: d.reviewer, reason: d.reason, decided_at: at, record: d.decision === 'ACCEPT' ? d.record : null };
  return HazardReportSchema.parse({
    ...r,
    status: d.decision === 'ACCEPT' ? 'ACCEPTED' : 'REJECTED',
    updated_at: at,
    review,
    acknowledgement:
      d.decision === 'ACCEPT'
        ? 'Thanks — a reviewer verified your report. It goes live with the next safety-data update.'
        : `Thanks for reporting. A reviewer could not verify it: ${d.reason}`,
  });
}

export function applyShipped(r: HazardReport, datasetVersion: string, recordIds: string[], now: Date): HazardReport {
  if (r.status !== 'ACCEPTED') throw new ReportStateError(r.id, r.status, 'SHIPPED');
  const at = now.toISOString();
  return HazardReportSchema.parse({
    ...r,
    status: 'SHIPPED',
    updated_at: at,
    shipped: { dataset_version: datasetVersion, shipped_at: at, record_ids: recordIds },
    acknowledgement: `Thank you — your report was verified and is now part of DrayVision's safety checks for every driver (data version ${datasetVersion}).`,
  });
}

export class MemoryHazardReports implements HazardReportStore {
  private readonly reports = new Map<string, HazardReport>();

  async create(accountId: string, input: CreateInput, now: Date): Promise<HazardReport> {
    const r = newReport(accountId, input, now);
    this.reports.set(r.id, r);
    return r;
  }
  async get(id: string): Promise<HazardReport | null> {
    return this.reports.get(id) ?? null;
  }
  async mine(accountId: string): Promise<HazardReport[]> {
    return [...this.reports.values()].filter((r) => r.account_id === accountId).sort((a, b) => b.created_at.localeCompare(a.created_at));
  }
  async queue(status: HazardReportStatus): Promise<HazardReport[]> {
    return [...this.reports.values()].filter((r) => r.status === status).sort((a, b) => a.created_at.localeCompare(b.created_at));
  }
  async countSince(accountId: string, since: Date): Promise<number> {
    return [...this.reports.values()].filter((r) => r.account_id === accountId && Date.parse(r.created_at) >= since.getTime()).length;
  }
  async review(id: string, decision: Decision, now: Date): Promise<HazardReport> {
    const r = this.reports.get(id);
    if (!r) throw new ReportStateError(id, 'SUBMITTED', 'reviewed (not found)');
    const next = applyReview(r, decision, now);
    this.reports.set(id, next);
    return next;
  }
  async markShipped(datasetVersion: string, recordsByReport: Map<string, string[]>, now: Date): Promise<HazardReport[]> {
    const changed: HazardReport[] = [];
    for (const [id, recordIds] of recordsByReport) {
      const r = this.reports.get(id);
      if (r?.status !== 'ACCEPTED') continue;
      const next = applyShipped(r, datasetVersion, recordIds, now);
      this.reports.set(id, next);
      changed.push(next);
    }
    return changed;
  }
}

/** Postgres store (migration 004_safety.sql): the report document as jsonb + indexed columns. */
export class PgHazardReports implements HazardReportStore {
  constructor(private readonly pool: pg.Pool) {}

  private async save(r: HazardReport, client: pg.Pool | pg.PoolClient = this.pool): Promise<void> {
    await client.query(
      `INSERT INTO hazard_reports (id, account_id, status, created_at, updated_at, report) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, updated_at = EXCLUDED.updated_at, report = EXCLUDED.report`,
      [r.id, r.account_id, r.status, r.created_at, r.updated_at, JSON.stringify(r)],
    );
  }
  private rows(r: pg.QueryResult<{ report: unknown }>): HazardReport[] {
    return r.rows.map((x) => HazardReportSchema.parse(x.report));
  }

  async create(accountId: string, input: CreateInput, now: Date): Promise<HazardReport> {
    const r = newReport(accountId, input, now);
    await this.save(r);
    return r;
  }
  async get(id: string): Promise<HazardReport | null> {
    return this.rows(await this.pool.query('SELECT report FROM hazard_reports WHERE id = $1', [id]))[0] ?? null;
  }
  async mine(accountId: string): Promise<HazardReport[]> {
    return this.rows(await this.pool.query('SELECT report FROM hazard_reports WHERE account_id = $1 ORDER BY created_at DESC', [accountId]));
  }
  async queue(status: HazardReportStatus): Promise<HazardReport[]> {
    return this.rows(await this.pool.query('SELECT report FROM hazard_reports WHERE status = $1 ORDER BY created_at', [status]));
  }
  async countSince(accountId: string, since: Date): Promise<number> {
    const r = await this.pool.query<{ n: string }>('SELECT count(*) AS n FROM hazard_reports WHERE account_id = $1 AND created_at >= $2', [accountId, since]);
    return Number(r.rows[0]?.n ?? 0);
  }
  /** One transaction with the row locked, so two reviewers can't both decide the same report. */
  async review(id: string, decision: Decision, now: Date): Promise<HazardReport> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const cur = this.rows(await client.query('SELECT report FROM hazard_reports WHERE id = $1 FOR UPDATE', [id]))[0];
      if (!cur) throw new ReportStateError(id, 'SUBMITTED', 'reviewed (not found)');
      const next = applyReview(cur, decision, now);
      await this.save(next, client);
      await client.query('COMMIT');
      return next;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }
  async markShipped(datasetVersion: string, recordsByReport: Map<string, string[]>, now: Date): Promise<HazardReport[]> {
    const changed: HazardReport[] = [];
    for (const [id, recordIds] of recordsByReport) {
      const r = await this.get(id);
      if (r?.status !== 'ACCEPTED') continue;
      const next = applyShipped(r, datasetVersion, recordIds, now);
      await this.save(next);
      changed.push(next);
    }
    return changed;
  }
}

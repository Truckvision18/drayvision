import type pg from 'pg';

/** Generated reports (Phase 13): the daily ops summary and the weekly one-page cost report. */
export type OpsReportKind = 'DAILY_OPS' | 'WEEKLY_COST';

export interface OpsReport {
  kind: OpsReportKind;
  /** First UTC day covered (YYYY-MM-DD). */
  period_start: string;
  /** Last UTC day covered, inclusive. */
  period_end: string;
  generated_at: string;
  body: Record<string, unknown>;
  /** The human-readable page. */
  text: string;
}

/** One run of a retention / maintenance job and what it deleted (the logged deletion report). */
export interface RetentionRun {
  job: string;
  ran_at: string;
  ok: boolean;
  report: Record<string, unknown>;
  error: string | null;
}

export interface BackupRun {
  kind: 'BACKUP' | 'RESTORE_DRILL';
  started_at: string;
  finished_at: string;
  ok: boolean;
  file: string | null;
  bytes: number | null;
  sha256: string | null;
  details: Record<string, unknown>;
  error: string | null;
}

export interface OpsStore {
  /** Store a report; false when one already exists for that kind + period (generated once). */
  putReport(r: OpsReport): Promise<boolean>;
  report(kind: OpsReportKind, periodStart: string): Promise<OpsReport | null>;
  reports(kind: OpsReportKind | null, limit: number): Promise<OpsReport[]>;
  logRetention(r: RetentionRun): Promise<void>;
  retention(limit: number, job?: string): Promise<RetentionRun[]>;
  logBackup(r: BackupRun): Promise<void>;
  backups(limit: number): Promise<BackupRun[]>;
}

export class MemoryOpsStore implements OpsStore {
  readonly reportRows: OpsReport[] = [];
  readonly retentionRows: RetentionRun[] = [];
  readonly backupRows: BackupRun[] = [];

  async putReport(r: OpsReport): Promise<boolean> {
    if (this.reportRows.some((x) => x.kind === r.kind && x.period_start === r.period_start)) return false;
    this.reportRows.push(structuredClone(r));
    return true;
  }

  async report(kind: OpsReportKind, periodStart: string): Promise<OpsReport | null> {
    return structuredClone(this.reportRows.find((x) => x.kind === kind && x.period_start === periodStart) ?? null);
  }

  async reports(kind: OpsReportKind | null, limit: number): Promise<OpsReport[]> {
    return this.reportRows
      .filter((x) => kind === null || x.kind === kind)
      .sort((a, b) => b.period_start.localeCompare(a.period_start) || a.kind.localeCompare(b.kind))
      .slice(0, limit)
      .map((x) => structuredClone(x));
  }

  async logRetention(r: RetentionRun): Promise<void> {
    this.retentionRows.push(structuredClone(r));
  }

  async retention(limit: number, job?: string): Promise<RetentionRun[]> {
    return this.retentionRows
      .filter((x) => !job || x.job === job)
      .sort((a, b) => b.ran_at.localeCompare(a.ran_at))
      .slice(0, limit);
  }

  async logBackup(r: BackupRun): Promise<void> {
    this.backupRows.push(structuredClone(r));
  }

  async backups(limit: number): Promise<BackupRun[]> {
    return this.backupRows.slice().sort((a, b) => b.started_at.localeCompare(a.started_at)).slice(0, limit);
  }
}

const iso = (d: Date | string): string => new Date(d).toISOString();
const day = (d: Date | string): string => (typeof d === 'string' ? d.slice(0, 10) : d.toISOString().slice(0, 10));

/** Postgres: ops_reports, retention_log, backup_runs (migration 009). */
export class PgOpsStore implements OpsStore {
  constructor(private readonly pool: pg.Pool) {}

  async putReport(r: OpsReport): Promise<boolean> {
    const res = await this.pool.query(
      `INSERT INTO ops_reports (kind, period_start, period_end, generated_at, body, text) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (kind, period_start) DO NOTHING`,
      [r.kind, r.period_start, r.period_end, r.generated_at, JSON.stringify(r.body), r.text],
    );
    return (res.rowCount ?? 0) > 0;
  }

  private toReport(x: { kind: OpsReportKind; period_start: Date | string; period_end: Date | string; generated_at: Date; body: Record<string, unknown>; text: string }): OpsReport {
    return { kind: x.kind, period_start: day(x.period_start), period_end: day(x.period_end), generated_at: iso(x.generated_at), body: x.body, text: x.text };
  }

  async report(kind: OpsReportKind, periodStart: string): Promise<OpsReport | null> {
    const r = await this.pool.query(
      `SELECT kind, to_char(period_start, 'YYYY-MM-DD') AS period_start, to_char(period_end, 'YYYY-MM-DD') AS period_end, generated_at, body, text
         FROM ops_reports WHERE kind = $1 AND period_start = $2`,
      [kind, periodStart],
    );
    return r.rows[0] ? this.toReport(r.rows[0]) : null;
  }

  async reports(kind: OpsReportKind | null, limit: number): Promise<OpsReport[]> {
    const r = await this.pool.query(
      `SELECT kind, to_char(period_start, 'YYYY-MM-DD') AS period_start, to_char(period_end, 'YYYY-MM-DD') AS period_end, generated_at, body, text
         FROM ops_reports WHERE ($1::text IS NULL OR kind = $1) ORDER BY period_start DESC, kind LIMIT $2`,
      [kind, limit],
    );
    return r.rows.map((x) => this.toReport(x));
  }

  async logRetention(r: RetentionRun): Promise<void> {
    await this.pool.query('INSERT INTO retention_log (job, ran_at, ok, report, error) VALUES ($1,$2,$3,$4,$5)', [r.job, r.ran_at, r.ok, JSON.stringify(r.report), r.error]);
  }

  async retention(limit: number, job?: string): Promise<RetentionRun[]> {
    const r = await this.pool.query<{ job: string; ran_at: Date; ok: boolean; report: Record<string, unknown>; error: string | null }>(
      'SELECT job, ran_at, ok, report, error FROM retention_log WHERE ($1::text IS NULL OR job = $1) ORDER BY ran_at DESC, id DESC LIMIT $2',
      [job ?? null, limit],
    );
    return r.rows.map((x) => ({ job: x.job, ran_at: iso(x.ran_at), ok: x.ok, report: x.report, error: x.error }));
  }

  async logBackup(r: BackupRun): Promise<void> {
    await this.pool.query(
      'INSERT INTO backup_runs (kind, started_at, finished_at, ok, file, bytes, sha256, details, error) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
      [r.kind, r.started_at, r.finished_at, r.ok, r.file, r.bytes, r.sha256, JSON.stringify(r.details), r.error],
    );
  }

  async backups(limit: number): Promise<BackupRun[]> {
    const r = await this.pool.query<{ kind: BackupRun['kind']; started_at: Date; finished_at: Date; ok: boolean; file: string | null; bytes: string | null; sha256: string | null; details: Record<string, unknown>; error: string | null }>(
      'SELECT kind, started_at, finished_at, ok, file, bytes::text, sha256, details, error FROM backup_runs ORDER BY started_at DESC, id DESC LIMIT $1',
      [limit],
    );
    return r.rows.map((x) => ({ kind: x.kind, started_at: iso(x.started_at), finished_at: iso(x.finished_at), ok: x.ok, file: x.file, bytes: x.bytes === null ? null : Number(x.bytes), sha256: x.sha256, details: x.details, error: x.error }));
  }
}

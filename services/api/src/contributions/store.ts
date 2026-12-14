import {
  ContributionSchema,
  ContributorSchema,
  ModerationLogEntrySchema,
  OperatorFlagSchema,
  ValidationSchema,
  type Contribution,
  type ContributionKind,
  type ContributionStatus,
  type Contributor,
  type ModerationLogEntry,
  type OperatorFlag,
  type Validation,
  type ValidationTarget,
} from '@drayvision/shared';
import type pg from 'pg';
import { ContributionStateError } from './model.js';

/**
 * Contributions, validations, contributor trust, operator flags and the moderation log (Phase 10).
 * The log is append-only (in Postgres a trigger refuses UPDATE / DELETE on it).
 */
export interface ContributionStore {
  create(c: Contribution): Promise<void>;
  get(id: string): Promise<Contribution | null>;
  /** Atomic read-modify-write (row-locked in Postgres). `fn` may throw to abort. */
  update(id: string, fn: (c: Contribution) => Contribution): Promise<Contribution>;
  byAccount(accountId: string): Promise<Contribution[]>;
  byFacility(facilityId: string, statuses?: readonly ContributionStatus[]): Promise<Contribution[]>;
  byStatus(statuses: readonly ContributionStatus[]): Promise<Contribution[]>;
  /** Photos whose retained original is due for deletion. */
  originalsDue(now: Date): Promise<Contribution[]>;
  countSince(accountId: string, kind: ContributionKind, since: Date): Promise<number>;

  addValidation(v: Validation): Promise<void>;
  validationsFor(target: ValidationTarget): Promise<Validation[]>;
  validationsSince(accountId: string, since: Date): Promise<number>;

  contributor(accountId: string): Promise<Contributor>;
  setContributor(c: Contributor): Promise<void>;

  addFlag(f: OperatorFlag): Promise<void>;
  getFlag(id: string): Promise<OperatorFlag | null>;
  updateFlag(id: string, fn: (f: OperatorFlag) => OperatorFlag): Promise<OperatorFlag>;
  flags(status?: OperatorFlag['status']): Promise<OperatorFlag[]>;
  countFlagsSince(facilityId: string, since: Date): Promise<number>;

  log(entry: ModerationLogEntry): Promise<void>;
  logEntries(filter?: { subjectId?: string; facilityId?: string; limit?: number }): Promise<ModerationLogEntry[]>;
}

export const targetKey = (t: ValidationTarget): string => (t.kind === 'CONTRIBUTION' ? `c:${t.id}` : `e:${t.facility_id}/${t.entrance_id}`);
const newContributor = (accountId: string): Contributor => ({ account_id: accountId, state: 'NEW', changed_by: null, changed_at: null, reason: null });

export class MemoryContributionStore implements ContributionStore {
  private readonly items = new Map<string, Contribution>();
  private readonly validations: Validation[] = [];
  private readonly contributors = new Map<string, Contributor>();
  private readonly operatorFlags = new Map<string, OperatorFlag>();
  private readonly entries: ModerationLogEntry[] = [];

  async create(c: Contribution): Promise<void> {
    if (this.items.has(c.id)) throw new Error(`duplicate contribution ${c.id}`);
    this.items.set(c.id, ContributionSchema.parse(c));
  }
  async get(id: string): Promise<Contribution | null> {
    return this.items.get(id) ?? null;
  }
  async update(id: string, fn: (c: Contribution) => Contribution): Promise<Contribution> {
    const cur = this.items.get(id);
    if (!cur) throw new ContributionStateError(id, 'missing', 'updated', `Contribution ${id} not found`);
    const next = ContributionSchema.parse(fn(cur));
    this.items.set(id, next);
    return next;
  }
  async byAccount(accountId: string): Promise<Contribution[]> {
    return [...this.items.values()].filter((c) => c.account_id === accountId).sort((a, b) => b.created_at.localeCompare(a.created_at));
  }
  async byFacility(facilityId: string, statuses?: readonly ContributionStatus[]): Promise<Contribution[]> {
    return [...this.items.values()]
      .filter((c) => c.facility_id === facilityId && (!statuses || statuses.includes(c.status)))
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
  }
  async byStatus(statuses: readonly ContributionStatus[]): Promise<Contribution[]> {
    return [...this.items.values()].filter((c) => statuses.includes(c.status)).sort((a, b) => a.created_at.localeCompare(b.created_at));
  }
  async originalsDue(now: Date): Promise<Contribution[]> {
    return [...this.items.values()].filter((c) => {
      const o = c.photo?.original;
      return o?.retained === true && o.deleted_at === null && o.delete_by !== null && Date.parse(o.delete_by) <= now.getTime();
    });
  }
  async countSince(accountId: string, kind: ContributionKind, since: Date): Promise<number> {
    return [...this.items.values()].filter((c) => c.account_id === accountId && c.kind === kind && Date.parse(c.created_at) >= since.getTime()).length;
  }

  async addValidation(v: Validation): Promise<void> {
    this.validations.push(ValidationSchema.parse(v));
  }
  async validationsFor(target: ValidationTarget): Promise<Validation[]> {
    const key = targetKey(target);
    return this.validations.filter((v) => targetKey(v.target) === key).sort((a, b) => a.created_at.localeCompare(b.created_at));
  }
  async validationsSince(accountId: string, since: Date): Promise<number> {
    return this.validations.filter((v) => v.account_id === accountId && Date.parse(v.created_at) >= since.getTime()).length;
  }

  async contributor(accountId: string): Promise<Contributor> {
    return this.contributors.get(accountId) ?? newContributor(accountId);
  }
  async setContributor(c: Contributor): Promise<void> {
    this.contributors.set(c.account_id, ContributorSchema.parse(c));
  }

  async addFlag(f: OperatorFlag): Promise<void> {
    this.operatorFlags.set(f.id, OperatorFlagSchema.parse(f));
  }
  async getFlag(id: string): Promise<OperatorFlag | null> {
    return this.operatorFlags.get(id) ?? null;
  }
  async updateFlag(id: string, fn: (f: OperatorFlag) => OperatorFlag): Promise<OperatorFlag> {
    const cur = this.operatorFlags.get(id);
    if (!cur) throw new ContributionStateError(id, 'missing', 'updated', `Operator flag ${id} not found`);
    const next = OperatorFlagSchema.parse(fn(cur));
    this.operatorFlags.set(id, next);
    return next;
  }
  async flags(status?: OperatorFlag['status']): Promise<OperatorFlag[]> {
    return [...this.operatorFlags.values()].filter((f) => !status || f.status === status).sort((a, b) => a.created_at.localeCompare(b.created_at));
  }
  async countFlagsSince(facilityId: string, since: Date): Promise<number> {
    return [...this.operatorFlags.values()].filter((f) => f.facility_id === facilityId && Date.parse(f.created_at) >= since.getTime()).length;
  }

  async log(entry: ModerationLogEntry): Promise<void> {
    this.entries.push(Object.freeze(ModerationLogEntrySchema.parse(entry)));
  }
  async logEntries(filter: { subjectId?: string; facilityId?: string; limit?: number } = {}): Promise<ModerationLogEntry[]> {
    return this.entries
      .filter((e) => (!filter.subjectId || e.subject.id === filter.subjectId) && (!filter.facilityId || e.facility_id === filter.facilityId))
      .slice()
      .sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id))
      .slice(0, filter.limit ?? 500);
  }
}

/** Postgres (migration 006_contributions.sql): each record as jsonb plus indexed columns. */
export class PgContributionStore implements ContributionStore {
  constructor(private readonly pool: pg.Pool) {}

  private static parse(rows: Array<{ doc: unknown }>): Contribution[] {
    return rows.map((r) => ContributionSchema.parse(r.doc));
  }
  private async save(c: Contribution, client: pg.Pool | pg.PoolClient = this.pool): Promise<void> {
    await client.query(
      `INSERT INTO contributions (id, account_id, facility_id, kind, status, created_at, updated_at, doc) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, updated_at = EXCLUDED.updated_at, doc = EXCLUDED.doc`,
      [c.id, c.account_id, c.facility_id, c.kind, c.status, c.created_at, c.updated_at, JSON.stringify(c)],
    );
  }

  async create(c: Contribution): Promise<void> {
    await this.save(ContributionSchema.parse(c));
  }
  async get(id: string): Promise<Contribution | null> {
    return PgContributionStore.parse((await this.pool.query('SELECT doc FROM contributions WHERE id = $1', [id])).rows)[0] ?? null;
  }
  async update(id: string, fn: (c: Contribution) => Contribution): Promise<Contribution> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const cur = PgContributionStore.parse((await client.query('SELECT doc FROM contributions WHERE id = $1 FOR UPDATE', [id])).rows)[0];
      if (!cur) throw new ContributionStateError(id, 'missing', 'updated', `Contribution ${id} not found`);
      const next = ContributionSchema.parse(fn(cur));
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
  async byAccount(accountId: string): Promise<Contribution[]> {
    return PgContributionStore.parse((await this.pool.query('SELECT doc FROM contributions WHERE account_id = $1 ORDER BY created_at DESC', [accountId])).rows);
  }
  async byFacility(facilityId: string, statuses?: readonly ContributionStatus[]): Promise<Contribution[]> {
    const r = statuses
      ? await this.pool.query('SELECT doc FROM contributions WHERE facility_id = $1 AND status = ANY($2) ORDER BY created_at DESC', [facilityId, [...statuses]])
      : await this.pool.query('SELECT doc FROM contributions WHERE facility_id = $1 ORDER BY created_at DESC', [facilityId]);
    return PgContributionStore.parse(r.rows);
  }
  async byStatus(statuses: readonly ContributionStatus[]): Promise<Contribution[]> {
    return PgContributionStore.parse((await this.pool.query('SELECT doc FROM contributions WHERE status = ANY($1) ORDER BY created_at', [[...statuses]])).rows);
  }
  async originalsDue(now: Date): Promise<Contribution[]> {
    const r = await this.pool.query(
      `SELECT doc FROM contributions
        WHERE kind = 'PHOTO' AND (doc->'photo'->'original'->>'retained')::boolean
          AND doc->'photo'->'original'->>'deleted_at' IS NULL
          AND (doc->'photo'->'original'->>'delete_by')::timestamptz <= $1`,
      [now.toISOString()],
    );
    return PgContributionStore.parse(r.rows);
  }
  async countSince(accountId: string, kind: ContributionKind, since: Date): Promise<number> {
    const r = await this.pool.query<{ n: string }>('SELECT count(*) AS n FROM contributions WHERE account_id = $1 AND kind = $2 AND created_at >= $3', [accountId, kind, since]);
    return Number(r.rows[0]?.n ?? 0);
  }

  async addValidation(v: Validation): Promise<void> {
    const ok = ValidationSchema.parse(v);
    await this.pool.query(
      'INSERT INTO contribution_validations (id, account_id, target_key, verdict, created_at, doc) VALUES ($1,$2,$3,$4,$5,$6)',
      [ok.id, ok.account_id, targetKey(ok.target), ok.verdict, ok.created_at, JSON.stringify(ok)],
    );
  }
  async validationsFor(target: ValidationTarget): Promise<Validation[]> {
    const r = await this.pool.query('SELECT doc FROM contribution_validations WHERE target_key = $1 ORDER BY created_at', [targetKey(target)]);
    return r.rows.map((x: { doc: unknown }) => ValidationSchema.parse(x.doc));
  }
  async validationsSince(accountId: string, since: Date): Promise<number> {
    const r = await this.pool.query<{ n: string }>('SELECT count(*) AS n FROM contribution_validations WHERE account_id = $1 AND created_at >= $2', [accountId, since]);
    return Number(r.rows[0]?.n ?? 0);
  }

  async contributor(accountId: string): Promise<Contributor> {
    const r = await this.pool.query('SELECT doc FROM contributors WHERE account_id = $1', [accountId]);
    return r.rows[0] ? ContributorSchema.parse(r.rows[0].doc) : newContributor(accountId);
  }
  async setContributor(c: Contributor): Promise<void> {
    const ok = ContributorSchema.parse(c);
    await this.pool.query(
      'INSERT INTO contributors (account_id, state, doc) VALUES ($1,$2,$3) ON CONFLICT (account_id) DO UPDATE SET state = EXCLUDED.state, doc = EXCLUDED.doc',
      [ok.account_id, ok.state, JSON.stringify(ok)],
    );
  }

  async addFlag(f: OperatorFlag): Promise<void> {
    const ok = OperatorFlagSchema.parse(f);
    await this.pool.query('INSERT INTO operator_flags (id, facility_id, status, created_at, doc) VALUES ($1,$2,$3,$4,$5)', [ok.id, ok.facility_id, ok.status, ok.created_at, JSON.stringify(ok)]);
  }
  async getFlag(id: string): Promise<OperatorFlag | null> {
    const r = await this.pool.query('SELECT doc FROM operator_flags WHERE id = $1', [id]);
    return r.rows[0] ? OperatorFlagSchema.parse(r.rows[0].doc) : null;
  }
  async updateFlag(id: string, fn: (f: OperatorFlag) => OperatorFlag): Promise<OperatorFlag> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const r = await client.query('SELECT doc FROM operator_flags WHERE id = $1 FOR UPDATE', [id]);
      if (!r.rows[0]) throw new ContributionStateError(id, 'missing', 'updated', `Operator flag ${id} not found`);
      const next = OperatorFlagSchema.parse(fn(OperatorFlagSchema.parse(r.rows[0].doc)));
      await client.query('UPDATE operator_flags SET status = $2, doc = $3 WHERE id = $1', [id, next.status, JSON.stringify(next)]);
      await client.query('COMMIT');
      return next;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }
  async flags(status?: OperatorFlag['status']): Promise<OperatorFlag[]> {
    const r = status
      ? await this.pool.query('SELECT doc FROM operator_flags WHERE status = $1 ORDER BY created_at', [status])
      : await this.pool.query('SELECT doc FROM operator_flags ORDER BY created_at');
    return r.rows.map((x: { doc: unknown }) => OperatorFlagSchema.parse(x.doc));
  }
  async countFlagsSince(facilityId: string, since: Date): Promise<number> {
    const r = await this.pool.query<{ n: string }>('SELECT count(*) AS n FROM operator_flags WHERE facility_id = $1 AND created_at >= $2', [facilityId, since]);
    return Number(r.rows[0]?.n ?? 0);
  }

  async log(entry: ModerationLogEntry): Promise<void> {
    const ok = ModerationLogEntrySchema.parse(entry);
    await this.pool.query('INSERT INTO moderation_log (id, at, subject_kind, subject_id, facility_id, doc) VALUES ($1,$2,$3,$4,$5,$6)', [
      ok.id,
      ok.at,
      ok.subject.kind,
      ok.subject.id,
      ok.facility_id,
      JSON.stringify(ok),
    ]);
  }
  async logEntries(filter: { subjectId?: string; facilityId?: string; limit?: number } = {}): Promise<ModerationLogEntry[]> {
    const r = await this.pool.query(
      `SELECT doc FROM moderation_log WHERE ($1::text IS NULL OR subject_id = $1) AND ($2::text IS NULL OR facility_id = $2) ORDER BY at DESC, id DESC LIMIT $3`,
      [filter.subjectId ?? null, filter.facilityId ?? null, filter.limit ?? 500],
    );
    return r.rows.map((x: { doc: unknown }) => ModerationLogEntrySchema.parse(x.doc));
  }
}

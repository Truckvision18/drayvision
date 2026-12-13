import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { scrubText, scrubValue, type OpsLogger } from './log.js';

/**
 * Ops alerts (Phase 13). Every alert is logged (always) and POSTed to the configured webhook
 * (`ALERT_WEBHOOK_URL`, a plain JSON body — no particular chat product is assumed). The same alert
 * isn't repeated within `ops.alerts.repeatAfterMinutes`; budget thresholds go out once a month.
 *
 * Severity is fixed by kind. CRITICAL is reserved for the safety layer — a validation error or a
 * validation outage — and nothing else is CRITICAL: it is the top-severity alert in the system.
 */
export type AlertSeverity = 'CRITICAL' | 'HIGH' | 'WARNING' | 'INFO';

export const ALERT_SEVERITY = {
  /** The safety layer threw, or couldn't record a validation (so no route was served). */
  SAFETY_VALIDATION_ERROR: 'CRITICAL',
  /** The readiness safety self-check failed: routes are not served. */
  SAFETY_VALIDATION_OUTAGE: 'CRITICAL',
  /** A startup / readiness check failed: the API reports not-ready and serves no routes. */
  NOT_READY: 'HIGH',
  READY: 'INFO',
  FEED_STALE: 'HIGH',
  FEED_RECOVERED: 'INFO',
  CAMERA_SOURCE_STALE: 'WARNING',
  BUDGET_THRESHOLD: 'WARNING',
  BUDGET_DEGRADATION: 'HIGH',
  BUDGET_HARD_STOP: 'HIGH',
  DAILY_CALLS: 'WARNING',
  MODERATION_BACKLOG: 'WARNING',
  /** Phase 11 aggregate pipeline: trip sessions → anonymous waits → estimates, and its retention job. */
  PORT_PIPELINE_FAILURE: 'HIGH',
  /** A retention / maintenance job failed (deletions didn't happen on time). */
  RETENTION_FAILURE: 'HIGH',
  BACKUP_FAILURE: 'HIGH',
  REPORT_FAILURE: 'WARNING',
  /** A scheduled report is ready (daily ops summary, weekly cost report). */
  REPORT_READY: 'INFO',
  /** Phase 14: data/rollout turned unreadable or invalid: every route is planning-only until fixed. */
  ROLLOUT_DATA_INVALID: 'HIGH',
} as const satisfies Record<string, AlertSeverity>;
export type AlertKind = keyof typeof ALERT_SEVERITY;

export interface Alert {
  id: string;
  kind: AlertKind;
  severity: AlertSeverity;
  /** De-duplication key: the same key isn't alerted again within the repeat window. */
  key: string;
  summary: string;
  details: Record<string, unknown>;
  raised_at: string;
  environment: string;
}

export interface RaiseInput {
  kind: AlertKind;
  /** Distinguishes alerts of one kind (a feed id, a month + threshold…). Default: none. */
  key?: string;
  summary: string;
  details?: Record<string, unknown>;
  /** 'once': never again for this key (budget thresholds use a month in the key). Default: the repeat window. */
  repeat?: 'once' | 'window';
  /** BUDGET_THRESHOLD at 100 % is HIGH. Never CRITICAL unless the kind is. */
  severity?: Exclude<AlertSeverity, 'CRITICAL'>;
}

export interface AlertStore {
  /** Record the alert unless one with the same key was raised at/after `since` (null = ever). */
  recordUnlessRecent(a: Alert, since: Date | null): Promise<boolean>;
  markDelivered(id: string): Promise<void>;
  recent(opts?: { limit?: number; minSeverity?: AlertSeverity }): Promise<Array<Alert & { delivered: boolean }>>;
}

const RANK: Record<AlertSeverity, number> = { CRITICAL: 3, HIGH: 2, WARNING: 1, INFO: 0 };

export class MemoryAlertStore implements AlertStore {
  readonly alerts: Array<Alert & { delivered: boolean }> = [];

  async recordUnlessRecent(a: Alert, since: Date | null): Promise<boolean> {
    const dup = this.alerts.some((x) => x.key === a.key && (since === null || Date.parse(x.raised_at) >= since.getTime()));
    if (dup) return false;
    this.alerts.push({ ...a, delivered: false });
    return true;
  }

  async markDelivered(id: string): Promise<void> {
    const a = this.alerts.find((x) => x.id === id);
    if (a) a.delivered = true;
  }

  async recent(opts: { limit?: number; minSeverity?: AlertSeverity } = {}): Promise<Array<Alert & { delivered: boolean }>> {
    const min = RANK[opts.minSeverity ?? 'INFO'];
    return this.alerts
      .filter((a) => RANK[a.severity] >= min)
      .slice()
      .sort((a, b) => b.raised_at.localeCompare(a.raised_at))
      .slice(0, opts.limit ?? 100);
  }
}

/** Postgres `ops_alerts` (migration 009). The key check and insert are atomic across processes. */
export class PgAlertStore implements AlertStore {
  constructor(private readonly pool: pg.Pool) {}

  async recordUnlessRecent(a: Alert, since: Date | null): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`ops_alert:${a.key}`]);
      const dup = await client.query('SELECT 1 FROM ops_alerts WHERE dedupe_key = $1 AND ($2::timestamptz IS NULL OR raised_at >= $2) LIMIT 1', [a.key, since?.toISOString() ?? null]);
      if ((dup.rowCount ?? 0) > 0) {
        await client.query('ROLLBACK');
        return false;
      }
      await client.query(
        'INSERT INTO ops_alerts (id, kind, severity, dedupe_key, summary, details, raised_at) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [a.id, a.kind, a.severity, a.key, a.summary, JSON.stringify({ ...a.details, environment: a.environment }), a.raised_at],
      );
      await client.query('COMMIT');
      return true;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  async markDelivered(id: string): Promise<void> {
    await this.pool.query('UPDATE ops_alerts SET delivered = true WHERE id = $1', [id]);
  }

  async recent(opts: { limit?: number; minSeverity?: AlertSeverity } = {}): Promise<Array<Alert & { delivered: boolean }>> {
    const severities = (Object.keys(RANK) as AlertSeverity[]).filter((s) => RANK[s] >= RANK[opts.minSeverity ?? 'INFO']);
    const r = await this.pool.query<{ id: string; kind: AlertKind; severity: AlertSeverity; dedupe_key: string; summary: string; details: Record<string, unknown>; raised_at: Date; delivered: boolean }>(
      'SELECT id, kind, severity, dedupe_key, summary, details, raised_at, delivered FROM ops_alerts WHERE severity = ANY($1) ORDER BY raised_at DESC LIMIT $2',
      [severities, opts.limit ?? 100],
    );
    return r.rows.map((x) => {
      const { environment, ...details } = x.details as Record<string, unknown> & { environment?: string };
      return { id: x.id, kind: x.kind, severity: x.severity, key: x.dedupe_key, summary: x.summary, details, raised_at: new Date(x.raised_at).toISOString(), environment: environment ?? 'unknown', delivered: x.delivered };
    });
  }
}

export type WebhookFetch = (url: string, init: { method: 'POST'; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{ ok: boolean; status: number }>;

export interface AlerterDeps {
  store: AlertStore;
  log: OpsLogger;
  environment: string;
  /** null = log only. */
  webhookUrl: string | null;
  webhookTimeoutMs: number;
  repeatAfterMinutes: number;
  fetch?: WebhookFetch;
  now?: () => Date;
  /**
   * Secret values (secretValues(env)) scrubbed from every alert's summary and details when it is
   * raised — so the alert table, the log and the webhook never carry a key or a driver location.
   */
  secrets?: readonly string[];
}

export class Alerter {
  /** Process-local de-duplication: still works when the database (the shared store) is down. */
  private readonly local = new Map<string, number>();
  private readonly now: () => Date;
  /** Every alert this process delivered (tests, /ops). */
  readonly sent: Alert[] = [];
  private readonly listeners: Array<(a: Alert) => void> = [];

  constructor(private readonly deps: AlerterDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  onAlert(listener: (a: Alert) => void): void {
    this.listeners.push(listener);
  }

  /** Recent alerts from the shared store (ops). */
  recent(opts?: { limit?: number; minSeverity?: AlertSeverity }): Promise<Array<Alert & { delivered: boolean }>> {
    return this.deps.store.recent(opts);
  }

  /** Raise an alert. Never throws; resolves to the alert, or null when it was a repeat. */
  async raise(input: RaiseInput): Promise<Alert | null> {
    try {
      return await this.doRaise(input);
    } catch (e) {
      this.deps.log.error({ err: e, kind: input.kind }, 'alerting failed');
      return null;
    }
  }

  private async doRaise(input: RaiseInput): Promise<Alert | null> {
    const now = this.now();
    // CRITICAL belongs to the safety layer's kinds alone: it can't be lowered there or requested elsewhere.
    const requested = (input.severity as AlertSeverity | undefined) === 'CRITICAL' ? undefined : input.severity;
    const severity: AlertSeverity = ALERT_SEVERITY[input.kind] === 'CRITICAL' ? 'CRITICAL' : (requested ?? ALERT_SEVERITY[input.kind]);
    const key = `${input.kind}:${input.key ?? ''}`;
    const since = input.repeat === 'once' ? null : new Date(now.getTime() - this.deps.repeatAfterMinutes * 60_000);
    const last = this.local.get(key);
    if (last !== undefined && (since === null || last >= since.getTime())) return null;
    const secrets = this.deps.secrets ?? [];
    const alert: Alert = {
      id: randomUUID(),
      kind: input.kind,
      severity,
      key,
      summary: scrubText(input.summary, secrets),
      details: scrubValue(input.details ?? {}, secrets) as Record<string, unknown>,
      raised_at: now.toISOString(),
      environment: this.deps.environment,
    };
    let recorded = true;
    try {
      recorded = await this.deps.store.recordUnlessRecent(alert, since);
    } catch (e) {
      // The store being down must not silence an alert (a DB outage is exactly when alerts matter).
      this.deps.log.warn({ err: e }, 'alert store unavailable; alerting anyway');
    }
    this.local.set(key, now.getTime());
    if (!recorded) return null; // another process raised it
    const level = severity === 'CRITICAL' || severity === 'HIGH' ? 'error' : severity === 'WARNING' ? 'warn' : 'info';
    this.deps.log[level]({ alert: { id: alert.id, kind: alert.kind, severity, key, details: alert.details } }, `ALERT ${severity} ${alert.kind}: ${alert.summary}`);
    this.sent.push(alert);
    for (const l of this.listeners) l(alert);
    if (this.deps.webhookUrl) void this.deliver(alert);
    return alert;
  }

  private async deliver(alert: Alert): Promise<void> {
    const f = this.deps.fetch ?? (globalThis.fetch as unknown as WebhookFetch);
    try {
      const res = await f(this.deps.webhookUrl!, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ source: 'drayvision', environment: alert.environment, alert }),
        signal: AbortSignal.timeout(this.deps.webhookTimeoutMs),
      });
      if (!res.ok) throw new Error(`webhook answered HTTP ${res.status}`);
      await this.deps.store.markDelivered(alert.id).catch(() => undefined);
    } catch (e) {
      this.deps.log.warn({ err: e, alert_id: alert.id }, 'alert webhook delivery failed (the alert is in the log)');
    }
  }
}

const STEP_TEXT = {
  STREET_VIEW_FALLBACK_OFF: 'Street View fallback is OFF (Mapillary only)',
  TILE_PREFETCH_OFF: 'route tile prefetch is OFF (the map still loads as the driver goes)',
  CAMERA_REFRESH_SLOWED: 'traffic camera refresh is SLOWED',
} as const;

const pct = (f: number): string => `${Math.round(f * 100)}%`;
const usd = (n: number): string => `$${n.toFixed(2)}`;

/** The alert for a budget event from the meter (thresholds and steps: once a month; daily calls: once a day). */
export function budgetAlert(e: import('../cache/meter.js').BudgetEvent): RaiseInput {
  switch (e.kind) {
    case 'THRESHOLD':
      return {
        kind: 'BUDGET_THRESHOLD',
        key: `${e.month}:${e.scope}:${e.fraction}`,
        repeat: 'once',
        severity: e.fraction >= 1 ? 'HIGH' : 'WARNING',
        summary: `${e.scope === 'total' ? 'Total' : `"${e.scope}"`} spend reached ${pct(e.fraction)} of the ${e.month} budget (${usd(e.spendUsd)} of ${usd(e.budgetUsd)}).`,
        details: { ...e },
      };
    case 'DEGRADATION':
      return {
        kind: 'BUDGET_DEGRADATION',
        key: `${e.month}:${e.step}`,
        repeat: 'once',
        summary: `Budget at ${pct(e.totalFraction)}: ${STEP_TEXT[e.step]}. Routing, safety validation and traffic alerts are unaffected.`,
        details: { ...e },
      };
    case 'HARD_STOP':
      return {
        kind: 'BUDGET_HARD_STOP',
        key: `${e.month}:${e.scope}`,
        repeat: 'once',
        summary: `${e.scope === 'total' ? 'Total' : `"${e.scope}"`} spend at ${pct(e.fraction)} of budget: priced provider calls are stopped (cache only) until the budget resets or is raised. Routing, safety validation and traffic alerts are unaffected.`,
        details: { ...e },
      };
    case 'DAILY_CALLS':
      return {
        kind: 'DAILY_CALLS',
        key: `${e.day}:${e.provider}`,
        repeat: 'once',
        summary: `${e.provider}: ${e.calls} calls today (alert at ${e.threshold}).`,
        details: { ...e },
      };
  }
}

import { createHmac } from 'node:crypto';
import type { MetricsSummary, SponsoredCounts } from '@drayvision/shared';
import type { AppConfig } from '../../config/index.js';
import type { Cache } from '../cache/cache.js';
import { BadRequestError } from '../errors.js';
import type { SponsoredStore } from '../sponsored/store.js';
import type { MetricsStore } from './store.js';

export interface MetricsDeps {
  config: AppConfig;
  store: MetricsStore;
  /** Sponsored event counts (aggregates only). */
  events: Pick<SponsoredStore, 'eventCounts'>;
  /** "Already counted today" markers — transient, never in the database. */
  cache: Cache;
  /** METRICS_PSEUDONYM_KEY (required in pilot / prod; a fixed dev key in dev / test). */
  pseudonymKey: string;
  now: () => Date;
}

/** Only for dev / test, where METRICS_PSEUDONYM_KEY isn't required. Pilot / prod refuse to boot without the real key. */
export const DEV_METRICS_PSEUDONYM_KEY = 'drayvision-dev-only-metrics-pseudonym-key';

export const FREE_MODEL_NOT_ASSESSED =
  'Not assessed. Until the go-live gate (Phase 14) assesses it from real numbers — enough active drivers and verified advertiser demand — the free model is not described, internally or externally, as self-sustaining.';

/** What each number means — returned with the numbers, so nobody quotes one without its definition. */
export const METRIC_DEFINITIONS: Record<string, string> = {
  monthly_active_drivers:
    'Distinct app installs (phones) that used the app on at least one day of the month. A driver with two phones counts twice; a shared phone counts once. Counted under a monthly pseudonym; no location is kept.',
  repeat_usage_rate: 'Share of the month’s active drivers who used the app on two or more days of that month.',
  route_sessions: 'Routes drivers requested (POST /route that returned a route), not counting reroutes during navigation.',
  sponsored_impressions: 'Times a sponsored listing was shown on a map or in search results — once per phone per listing per impression window.',
  sponsored_detail_views: 'Times a sponsored listing’s detail page was opened — once per phone per listing per detail-view window.',
  advertiser_inquiries: 'Taps on Call or Directions on a sponsored listing, once per phone per listing per inquiry window. Whether a call connected is not known.',
  billable_events: 'All of the above sponsored events from real drivers’ phones (internal / test phones excluded).',
};

const DAY_MS = 86_400_000;
const dayOf = (d: Date): string => d.toISOString().slice(0, 10);
const MONTH_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;

export function monthRange(month: string): { from: Date; to: Date; fromDay: string; toDay: string } {
  const m = MONTH_RE.exec(month);
  if (!m) throw new BadRequestError('month must be YYYY-MM');
  const from = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, 1));
  const to = new Date(Date.UTC(Number(m[1]), Number(m[2]), 1));
  return { from, to, fromDay: dayOf(from), toDay: dayOf(to) };
}

export function zeroCounts(): SponsoredCounts {
  return { impressions: 0, detail_views: 0, calls: 0, directions: 0 };
}

export const COUNT_FIELD = { IMPRESSION: 'impressions', DETAIL_VIEW: 'detail_views', CALL: 'calls', DIRECTIONS: 'directions' } as const;

/**
 * The metrics pipeline (Phase 12): monthly active drivers, repeat usage, route sessions, and the
 * sponsored events that justify (and bill) the rate card. It only ever reports what it measured,
 * from when it started measuring — `measured_since` travels with every number.
 */
export class MetricsService {
  private started: Promise<string> | null = null;

  constructor(private readonly d: MetricsDeps) {}

  /** When measuring began (recorded on first use and kept in the store). */
  measuredSince(): Promise<string> {
    this.started ??= this.d.store.start(this.d.now()).catch((err: unknown) => {
      this.started = null;
      throw err;
    });
    return this.started;
  }

  /** The monthly pseudonym for a device. Not reversible without the key; changes every month. */
  driverKey(deviceId: string, month: string): string {
    return createHmac('sha256', this.d.pseudonymKey).update(`${month}\n${deviceId}`).digest('hex').slice(0, 32);
  }

  /** A driver's phone used the app today. Written once per phone per day. */
  async activity(deviceId: string): Promise<void> {
    await this.measuredSince();
    const now = this.d.now();
    const day = dayOf(now);
    const key = this.driverKey(deviceId, day.slice(0, 7));
    const endOfDay = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) + DAY_MS;
    const ttl = Math.max(60, Math.ceil((endOfDay - now.getTime()) / 1000) + 3_600);
    if (await this.d.cache.setIfAbsent(`metrics:active:${day}:${key}`, '1', ttl)) await this.d.store.touchActivity(day, key);
  }

  /** A driver requested a route (not a reroute). */
  async routeSession(): Promise<void> {
    await this.measuredSince();
    await this.d.store.increment('route_sessions', dayOf(this.d.now()));
  }

  async summary(month: string): Promise<MetricsSummary> {
    const { from, to, fromDay, toDay } = monthRange(month);
    const since = await this.measuredSince();
    const [act, routeSessions, counts] = await Promise.all([
      this.d.store.activity(fromDay, toDay),
      this.d.store.counter('route_sessions', fromDay, toDay),
      this.d.events.eventCounts({ from, to }),
    ]);
    const billable = zeroCounts();
    for (const c of counts) if (c.billable) billable[COUNT_FIELD[c.kind]] += c.count;
    const assessment = this.d.config.metrics.freeModelAssessment;
    return {
      month,
      measured_since: since,
      period_complete: Date.parse(since) <= from.getTime() && this.d.now().getTime() >= to.getTime(),
      metrics: {
        monthly_active_drivers: act.drivers,
        repeat_usage_rate: act.drivers === 0 ? null : Math.round((act.repeatDrivers / act.drivers) * 10_000) / 10_000,
        repeat_drivers: act.repeatDrivers,
        route_sessions: routeSessions,
        sponsored_impressions: billable.impressions,
        sponsored_detail_views: billable.detail_views,
        advertiser_inquiries: { calls: billable.calls, directions: billable.directions },
        billable_events: billable.impressions + billable.detail_views + billable.calls + billable.directions,
      },
      definitions: METRIC_DEFINITIONS,
      free_model: assessment
        ? { assessed: true, message: `${assessment.summary} (assessed ${assessment.assessedAt}; evidence: ${assessment.evidenceRef})` }
        : { assessed: false, message: FREE_MODEL_NOT_ASSESSED },
    };
  }

  /**
   * Phase 13 reports: active drivers and route sessions over [fromDay, toDay]. Drivers are
   * pseudonymous devices whose key changes each month, so a range crossing a month boundary can
   * count one phone twice (reports say so).
   */
  async range(fromDay: string, toDay: string): Promise<{ active_drivers: number; route_sessions: number }> {
    // `toDay` is inclusive here; the store's upper bound is exclusive.
    const until = dayOf(new Date(Date.parse(`${toDay}T00:00:00.000Z`) + DAY_MS));
    const [act, routeSessions] = await Promise.all([this.d.store.activity(fromDay, until), this.d.store.counter('route_sessions', fromDay, until)]);
    return { active_drivers: act.drivers, route_sessions: routeSessions };
  }

  /** Deletes pseudonymous activity rows past metrics.activityRetentionDays. */
  async maintenance(): Promise<{ activity_rows_deleted: number; before: string }> {
    const before = dayOf(new Date(this.d.now().getTime() - this.d.config.metrics.activityRetentionDays * DAY_MS));
    return { activity_rows_deleted: await this.d.store.purgeActivity(before), before };
  }
}

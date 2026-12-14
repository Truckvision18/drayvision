import type { AppConfig } from '../../config/index.js';
import type { BudgetStatus, Meter } from '../cache/meter.js';
import type { ContributionService } from '../contributions/service.js';
import type { CameraService } from '../providers/cameras/service.js';
import type { TrafficService } from '../providers/traffic/service.js';
import type { Alerter } from './alerts.js';

export interface SweepResult {
  feeds: Array<{ feed_id: string; status: string; alert: 'FEED_STALE' | 'FEED_RECOVERED' | null }>;
  camera_sources: Array<{ source_id: string; status: string }>;
  moderation: { items: number; overdue: number; oldest_overdue_s: number | null; sla_hours: number };
  budget: BudgetStatus;
}

/**
 * The ops sweep (Phase 13), run by the worker every `ops.alerts.checkIntervalSeconds` (one replica
 * per interval): stale traffic feeds and camera sources, the moderation backlog against its SLA,
 * and the shared meter (syncing it lets every process's spend cross the budget thresholds, which
 * the meter turns into alerts). Safety errors, readiness failures and port pipeline failures alert
 * where they happen, not here.
 */
export class OpsMonitor {
  /** Feeds we alerted stale, so their recovery is announced once. */
  private readonly staleFeeds = new Set<string>();
  private readonly startedAt: number;

  constructor(
    private readonly deps: {
      config: AppConfig;
      traffic: Pick<TrafficService, 'feeds'>;
      cameras: Pick<CameraService, 'sourceHealth'>;
      contributions: Pick<ContributionService, 'queue'>;
      meter: Meter;
      alerts: Alerter;
      now: () => Date;
    },
  ) {
    this.startedAt = deps.now().getTime();
  }

  async sweep(): Promise<SweepResult> {
    const { config, alerts } = this.deps;
    const now = this.deps.now().getTime();
    const staleS = config.traffic.feedStaleSeconds;

    // 1. Traffic feeds: a feed with no successful poll for longer than the threshold (or none
    //    since we started, past the threshold) is STALE — its incidents aren't shown to drivers.
    const feeds: SweepResult['feeds'] = [];
    for (const f of await this.deps.traffic.feeds()) {
      const neverPastGrace = f.status === 'NEVER' && now - this.startedAt > staleS * 1000;
      let alert: SweepResult['feeds'][number]['alert'] = null;
      if (f.status === 'STALE' || neverPastGrace) {
        const age = f.last_success_at ? `${Math.round((now - Date.parse(f.last_success_at)) / 60_000)} min` : 'ever';
        const raised = await alerts.raise({
          kind: 'FEED_STALE',
          // One outage = the time since its last success: every replica computes the same key, a long
          // outage re-alerts once per repeat window, and a new outage after a recovery alerts again.
          key: `${f.feed_id}:${f.last_success_at ?? 'never'}`,
          summary: `Traffic feed "${f.name}" has had no successful poll for ${age} (threshold ${Math.round(staleS / 60)} min): drivers are not getting its incidents.${f.last_error ? ` Last error: ${f.last_error}` : ''}`,
          details: { feed_id: f.feed_id, status: f.status, last_success_at: f.last_success_at, last_attempt_at: f.last_attempt_at, last_error: f.last_error },
        });
        this.staleFeeds.add(f.feed_id);
        if (raised) alert = 'FEED_STALE';
      } else if (f.status === 'OK' && this.staleFeeds.has(f.feed_id)) {
        this.staleFeeds.delete(f.feed_id);
        await alerts.raise({ kind: 'FEED_RECOVERED', key: `${f.feed_id}:${f.last_success_at}`, summary: `Traffic feed "${f.name}" is polling again (last success ${f.last_success_at}).`, details: { feed_id: f.feed_id } });
        alert = 'FEED_RECOVERED';
      }
      feeds.push({ feed_id: f.feed_id, status: f.status, alert });
    }

    // 2. Camera sources being asked for images but not delivering them.
    const camera_sources = await this.deps.cameras.sourceHealth(config.ops.alerts.cameraSourceStaleSeconds);
    for (const c of camera_sources.filter((x) => x.status === 'STALE')) {
      await alerts.raise({
        kind: 'CAMERA_SOURCE_STALE',
        key: `${c.source_id}:${c.last_success_at ?? 'never'}`,
        summary: `Camera source "${c.source_id}": no image fetched successfully since ${c.last_success_at ?? 'startup'} (last attempt ${c.last_attempt_at}).`,
        details: { ...c },
      });
    }

    // 3. Moderation backlog beyond the SLA.
    const queue = await this.deps.contributions.queue();
    const overdue = queue.filter((i) => i.overdue);
    const oldest = overdue.length ? Math.max(...overdue.map((i) => i.waiting_s)) : null;
    if (overdue.length > 0) {
      await alerts.raise({
        kind: 'MODERATION_BACKLOG',
        key: 'queue',
        summary: `${overdue.length} moderation item(s) waiting longer than the ${config.contributions.moderationSlaHours} h SLA (oldest ${Math.round((oldest ?? 0) / 3600)} h).`,
        details: { overdue: overdue.length, items: queue.length, oldest_overdue_s: oldest, by_priority: countBy(overdue.map((i) => i.priority)) },
      });
    }

    // 4. Budget: sync the shared meter; thresholds / ladder steps crossed become alerts (meter events).
    await this.deps.meter.sync();

    return {
      feeds,
      camera_sources: camera_sources.map((c) => ({ source_id: c.source_id, status: c.status })),
      moderation: { items: queue.length, overdue: overdue.length, oldest_overdue_s: oldest, sla_hours: config.contributions.moderationSlaHours },
      budget: this.deps.meter.budget(),
    };
  }
}

function countBy(xs: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const x of xs) out[x] = (out[x] ?? 0) + 1;
  return out;
}

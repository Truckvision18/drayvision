import { randomUUID } from 'node:crypto';
import type { AppConfig } from '../../../config/index.js';
import type { Cache } from '../../cache/cache.js';
import type { Meter } from '../../cache/meter.js';
import { decideUse } from '../../rights/registry.js';
import { createTrafficAdapter } from './registry.js';
import { FeedStore, type FeedHealth } from './store.js';
import type { FeedConfig, Fetcher, TrafficFeedAdapter } from './types.js';

export interface TickReport {
  /** False when another worker holds the polling lock (this one did nothing). */
  leader: boolean;
  polled: string[];
  deferredByRateLimit: string[];
  failed: Array<{ feed: string; error: string }>;
}

const LOCK_KEY = 'traffic:poller:lock';

/**
 * THE traffic worker (Phase 7). All upstream feed calls happen here — never in a request
 * handler, never per driver, never from a device:
 *  - one leader at a time: a lease in the shared cache (`traffic.lockTtlSeconds`), renewed each
 *    tick, so several API / worker processes still poll each source once;
 *  - each feed polled at most every `pollSeconds`, and NEVER beyond its published rate limit
 *    (sliding window of actual upstream calls; e.g. 511NY "10 calls every 60 seconds");
 *  - the rights registry is checked before calling a source (refused → feed DISABLED);
 *  - every upstream call is metered (`feeds511`); traffic never degrades for cost;
 *  - a successful poll REPLACES the feed's snapshot (cleared events disappear); a failure keeps
 *    the old one, which goes STALE after `traffic.feedStaleSeconds` and is then withheld.
 */
export class TrafficPoller {
  private readonly owner = randomUUID();
  private readonly store: FeedStore;
  private readonly adapters = new Map<string, TrafficFeedAdapter | { error: string }>();
  private readonly calls = new Map<string, number[]>();
  private readonly lastPoll = new Map<string, number>();
  private timer: NodeJS.Timeout | null = null;
  /** Every upstream call this worker made (feed id, epoch ms) — ops / tests. */
  readonly callLog: Array<{ feed: string; at: number }> = [];

  constructor(
    private readonly deps: {
      config: AppConfig;
      cache: Cache;
      meter: Meter;
      env: NodeJS.ProcessEnv;
      fetcher: Fetcher;
      now: () => Date;
      log?: (msg: string, extra?: Record<string, unknown>) => void;
    },
  ) {
    this.store = new FeedStore(deps.cache);
  }

  private get cfg() {
    return this.deps.config.traffic;
  }

  private async adapterFor(feed: FeedConfig): Promise<TrafficFeedAdapter | { error: string }> {
    let a = this.adapters.get(feed.id);
    if (!a) {
      a = await createTrafficAdapter(feed, this.deps.env).catch((e: Error) => ({ error: e.message }));
      this.adapters.set(feed.id, a);
    }
    return a;
  }

  /** Become (or stay) the single polling worker. */
  private async lead(): Promise<boolean> {
    const ttl = this.cfg.lockTtlSeconds;
    if (await this.deps.cache.setIfAbsent(LOCK_KEY, this.owner, ttl)) return true;
    if ((await this.deps.cache.get(LOCK_KEY)) !== this.owner) return false;
    await this.deps.cache.set(LOCK_KEY, this.owner, ttl); // renew our lease
    return true;
  }

  /** Upstream calls in the feed's rate window, after dropping ones that left it. */
  private windowCalls(feed: FeedConfig, nowMs: number): number[] {
    const since = nowMs - feed.rateLimit.perSeconds * 1000;
    const kept = (this.calls.get(feed.id) ?? []).filter((t) => t > since);
    this.calls.set(feed.id, kept);
    return kept;
  }

  async tick(): Promise<TickReport> {
    const report: TickReport = { leader: false, polled: [], deferredByRateLimit: [], failed: [] };
    if (!(await this.lead())) return report;
    report.leader = true;
    for (const feed of this.cfg.feeds) {
      if (!feed.enabled) continue;
      const now = this.deps.now();
      const nowMs = now.getTime();
      const prev = (await this.store.getHealth(feed.id)) ?? null;
      const health: FeedHealth = prev ?? { last_success_at: null, last_attempt_at: null, last_error: null, item_count: 0, provides: [], disabled_reason: null };

      const rights = decideUse(feed.rightsId, 1, this.deps.config.rights.allowUnverified);
      if (!rights.allowed) {
        await this.store.putHealth(feed.id, { ...health, disabled_reason: `rights: ${rights.reason}` });
        continue;
      }
      const adapter = await this.adapterFor(feed);
      if ('error' in adapter) {
        await this.store.putHealth(feed.id, { ...health, disabled_reason: adapter.error });
        continue;
      }
      const last = this.lastPoll.get(feed.id);
      if (last !== undefined && nowMs - last < feed.pollSeconds * 1000) continue; // not due
      const recent = this.windowCalls(feed, nowMs);
      if (recent.length + adapter.callsPerPoll > feed.rateLimit.calls) {
        report.deferredByRateLimit.push(feed.id);
        continue;
      }

      this.lastPoll.set(feed.id, nowMs);
      // Count the calls BEFORE making them: a slow or failing source still spent its budget.
      for (let i = 0; i < adapter.callsPerPoll; i++) {
        recent.push(nowMs);
        this.callLog.push({ feed: feed.id, at: nowMs });
      }
      this.calls.set(feed.id, recent);
      this.deps.meter.recordCall('feeds511', adapter.callsPerPoll);
      const attempt = now.toISOString();
      try {
        const snap = await adapter.poll(this.deps.fetcher, now);
        await this.store.putSnapshot(feed.id, { fetched_at: attempt, items: snap.items, speeds: snap.speeds });
        await this.store.putHealth(feed.id, {
          last_success_at: attempt,
          last_attempt_at: attempt,
          last_error: null,
          item_count: snap.items.length,
          provides: [...adapter.provides],
          disabled_reason: null,
        });
        report.polled.push(feed.id);
      } catch (e) {
        const error = e instanceof Error ? e.message : String(e);
        await this.store.putHealth(feed.id, { ...health, last_attempt_at: attempt, last_error: error, provides: [...adapter.provides], disabled_reason: null });
        report.failed.push({ feed: feed.id, error });
        // The calls were already counted (and priced) above; this only feeds the error rate.
        this.deps.meter.recordError('feeds511', true);
        this.deps.log?.('traffic feed poll failed', { feed: feed.id, error });
      }
    }
    return report;
  }

  /** Run until stopped, ticking every `everyMs` (well under the shortest pollSeconds). */
  start(everyMs = 5_000): void {
    if (this.timer) return;
    const run = () => void this.tick().catch((e: unknown) => this.deps.log?.('traffic tick failed', { error: String(e) }));
    run();
    // Not unref'd: in the worker process this timer IS what keeps the process alive (an unref'd
    // timer let the worker exit after one tick — and a restart loop would hammer the feeds).
    this.timer = setInterval(run, everyMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

/** Node's fetch, as a Fetcher. */
export const nodeFetcher: Fetcher = async (url, init) => {
  const res = await fetch(url, { headers: { 'user-agent': 'DrayVision-traffic-worker/1.0', ...(init?.headers ?? {}) }, signal: AbortSignal.timeout(20_000) });
  return { status: res.status, text: () => res.text() };
};

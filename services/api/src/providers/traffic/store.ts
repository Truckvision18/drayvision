import type { SpeedSegment, TrafficItem } from '@drayvision/shared';
import type { Cache } from '../../cache/cache.js';
import type { Capability } from './types.js';

export interface StoredSnapshot {
  fetched_at: string;
  items: TrafficItem[];
  speeds: SpeedSegment[];
}

export interface FeedHealth {
  last_success_at: string | null;
  last_attempt_at: string | null;
  last_error: string | null;
  item_count: number;
  provides: Capability[];
  /** Set when the worker won't poll this feed at all (rights refused, adapter missing). */
  disabled_reason: string | null;
}

/**
 * Where the traffic worker leaves each feed's latest snapshot and health, and where request
 * handlers read them. Kept (much) longer than the stale threshold so ops can see how old a
 * stale feed's data is — staleness is decided on read, never by the data silently vanishing.
 */
export class FeedStore {
  constructor(
    private readonly cache: Cache,
    private readonly retentionSeconds = 86_400,
  ) {}

  async putSnapshot(feedId: string, s: StoredSnapshot): Promise<void> {
    await this.cache.set(`traffic:snap:${feedId}`, JSON.stringify(s), this.retentionSeconds);
  }

  async getSnapshot(feedId: string): Promise<StoredSnapshot | null> {
    const raw = await this.cache.get(`traffic:snap:${feedId}`).catch(() => null);
    return raw ? (JSON.parse(raw) as StoredSnapshot) : null;
  }

  async putHealth(feedId: string, h: FeedHealth): Promise<void> {
    await this.cache.set(`traffic:health:${feedId}`, JSON.stringify(h), this.retentionSeconds);
  }

  async getHealth(feedId: string): Promise<FeedHealth | null> {
    const raw = await this.cache.get(`traffic:health:${feedId}`).catch(() => null);
    return raw ? (JSON.parse(raw) as FeedHealth) : null;
  }
}

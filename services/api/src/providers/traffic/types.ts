import type { FeedStatus, LineCoordinates, SpeedSegment, TrafficItem } from '@drayvision/shared';
import type { AppConfig } from '../../../config/index.js';

export type FeedConfig = AppConfig['traffic']['feeds'][number];
export type BBox = readonly [west: number, south: number, east: number, north: number];
export type Capability = FeedStatus['provides'][number];

/** A minimal fetch, injectable for tests (no network in unit tests). */
export type Fetcher = (url: string, init?: { headers?: Record<string, string> }) => Promise<{ status: number; text(): Promise<string> }>;

export interface FeedSnapshot {
  items: TrafficItem[];
  speeds: SpeedSegment[];
  /** Records the adapter could not use (no location, unknown type …), for ops. */
  skipped: number;
}

/**
 * One state / agency feed. An adapter knows one source's format and maps it onto the shared
 * TrafficItem type. It is only ever called by the traffic worker (providers/traffic/poller.ts),
 * which enforces the feed's published rate limit — never from a request handler.
 *
 * Adding a state (Washington DOT is the documented example) = one adapter file that registers
 * itself with `registerTrafficAdapter` + one `traffic.feeds` config entry. Nothing else changes.
 */
export interface TrafficFeedAdapter {
  readonly provides: readonly Capability[];
  /** Upstream HTTP requests one poll makes (counted against the rate limit). */
  readonly callsPerPoll: number;
  poll(fetcher: Fetcher, now: Date): Promise<FeedSnapshot>;
}

export type TrafficAdapterFactory = (feed: FeedConfig, env: NodeJS.ProcessEnv) => TrafficFeedAdapter;

/**
 * The traffic provider the rest of the API uses (Phase 7 spec interface). It reads the worker's
 * cached snapshots — fresh feeds only, unexpired items only — and never calls a source.
 */
export interface TrafficProvider {
  getIncidents(area: BBox): Promise<TrafficItem[]>;
  getRoadwork(area: BBox): Promise<TrafficItem[]>;
  getSpeeds(routeCorridor: LineCoordinates): Promise<SpeedSegment[]>;
  getAlerts(area: BBox): Promise<TrafficItem[]>;
}

export class FeedError extends Error {}

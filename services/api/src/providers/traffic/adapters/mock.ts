import { TrafficItemSchema, type TrafficItem } from '@drayvision/shared';
import { registerTrafficAdapter } from '../registry.js';
import type { FeedConfig, TrafficFeedAdapter } from '../types.js';

/**
 * Deterministic mock feed for dev and tests — NOT real traffic. Its items can be replaced at
 * runtime (`setMockTraffic`) so tests can stage incidents, updates and clearances.
 */
let staged: Array<Omit<TrafficItem, 'source' | 'id'> & { source_id: string }> | null = null;

export function setMockTraffic(items: typeof staged): void {
  staged = items;
}

const defaults = (now: Date): NonNullable<typeof staged> => [
  {
    source_id: 'crash-1',
    type: 'INCIDENT',
    location: { lng: -74.12, lat: 40.69 },
    severity: 'MODERATE',
    blocking: false,
    severity_basis: 'SOURCE',
    description: 'Mock crash, right lane blocked',
    roadway: 'I-95',
    direction: 'Northbound',
    lanes: '1 right lane',
    published_at: new Date(now.getTime() - 5 * 60_000).toISOString(),
    starts_at: null,
    expires_at: null,
  },
];

registerTrafficAdapter('mock', (feed: FeedConfig): TrafficFeedAdapter => ({
  provides: ['incidents', 'roadwork', 'alerts'],
  callsPerPoll: 1,
  async poll(_fetcher, now) {
    const items = (staged ?? defaults(now)).map((x) => {
      const { source_id, ...rest } = x;
      return TrafficItemSchema.parse({ ...rest, id: `${feed.id}:${source_id}`, source: { feed_id: feed.id, attribution: feed.attribution, agency: null, source_id } });
    });
    return { items, speeds: [], skipped: 0 };
  },
}));

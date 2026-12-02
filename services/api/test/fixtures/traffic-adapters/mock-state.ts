/**
 * A NEW STATE's traffic adapter, as its own file — the Phase 7 extension point. It is loaded
 * from its feed's config entry (`options.module`) and registers itself; nothing in the API's
 * core changes. (Washington DOT's traveler API would look like this, with its real format.)
 */
import { TrafficItemSchema } from '@drayvision/shared';
import { registerTrafficAdapter } from '../../../src/providers/traffic/registry.js';

registerTrafficAdapter('mock-state', (feed) => ({
  provides: ['incidents'],
  callsPerPoll: 1,
  async poll(fetcher) {
    const res = await fetcher(feed.options.url ?? 'https://example.invalid/state-feed');
    const rows = JSON.parse(await res.text()) as Array<{ ref: string; lat: number; lon: number; what: string; updated: string }>;
    return {
      items: rows.map((r) =>
        TrafficItemSchema.parse({
          id: `${feed.id}:${r.ref}`,
          type: 'INCIDENT',
          location: { lng: r.lon, lat: r.lat },
          severity: 'UNKNOWN',
          blocking: false,
          severity_basis: 'NONE',
          description: r.what,
          roadway: null,
          direction: null,
          lanes: null,
          source: { feed_id: feed.id, attribution: feed.attribution, agency: null, source_id: r.ref },
          published_at: r.updated,
          starts_at: null,
          expires_at: null,
        }),
      ),
      speeds: [],
      skipped: 0,
    };
  },
}));

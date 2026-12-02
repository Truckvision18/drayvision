import { TrafficItemSchema, type TrafficItem, type TrafficSeverity } from '@drayvision/shared';
import { registerTrafficAdapter } from '../registry.js';
import { FeedError, type FeedConfig, type TrafficFeedAdapter } from '../types.js';

/**
 * 511NY traffic events — v2 GET Events (Phase 7, New York).
 *
 * Verified 2026-11-30 from 511NY's official pages:
 *  - Developer Access Agreement (511ny.org "For Developers", updated 2026-09-18): public feeds
 *    are traffic events (JSON), camera inventory (XML), winter road conditions (JSON) and
 *    message-sign messages (JSON); access by request (reviewed weekly), no fee; data may be
 *    redistributed and repackaged but not altered in substance; the published / last-updated
 *    time must be displayed wherever the data is shown; the disclaimer is passed on.
 *  - Developer help: "Requires a developer key … key={developerKey} and format={XmlOrJson}";
 *    "Throttling is enabled. 10 calls every 60 seconds." (→ config traffic.feeds[ny511].rateLimit)
 *  - GET Events (511ny.org/help/endpoint/event): https://511ny.org/api/v2/get/event, `key`
 *    required, `format` optional (JSON default). Fields used here: ID, EventType (roadwork |
 *    closures | accidentsAndIncidents), Severity (default "Unknown"), RoadwayName,
 *    DirectionOfTravel, Description, LanesAffected, IsFullClosure, Reported, LastUpdated,
 *    StartDate, PlannedEndDate (Unix time), Latitude, Longitude.
 * The v2 page loads client-side; its text was read from the official page as indexed by search.
 * Re-confirm against the documentation NYSDOT sends with an approved access request.
 *
 * Not in the current public feed list: speeds and a separate alerts feed — so this adapter
 * provides incidents, closures and roadwork only.
 */
const TYPE: Record<string, TrafficItem['type']> = { accidentsAndIncidents: 'INCIDENT', closures: 'CLOSURE', roadwork: 'ROADWORK' };
const SEVERITY: Record<string, TrafficSeverity> = { minor: 'MINOR', moderate: 'MODERATE', major: 'MAJOR' };

/** Unix time (s, or ms if large) → ISO; null when absent. */
export function unixToIso(v: unknown): string | null {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return null;
  return new Date(n > 1e12 ? n : n * 1000).toISOString();
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);

export function mapNy511Event(e: Record<string, unknown>, feed: FeedConfig): TrafficItem | null {
  const type = TYPE[String(e.EventType)];
  const lat = Number(e.Latitude);
  const lng = Number(e.Longitude);
  const id = str(e.ID) ?? (typeof e.ID === 'number' ? String(e.ID) : null);
  const published = unixToIso(e.LastUpdated) ?? unixToIso(e.Reported);
  if (!type || !id || !published || !Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) return null;
  const sevText = str(e.Severity)?.toLowerCase() ?? '';
  const severity = SEVERITY[sevText] ?? 'UNKNOWN';
  const roadway = str(e.RoadwayName);
  const direction = str(e.DirectionOfTravel);
  return TrafficItemSchema.parse({
    id: `${feed.id}:${id}`,
    type,
    location: { lng, lat },
    severity,
    blocking: e.IsFullClosure === true,
    severity_basis: severity !== 'UNKNOWN' || e.IsFullClosure === true ? 'SOURCE' : 'NONE',
    description: str(e.Description) ?? `${String(e.EventType)} on ${roadway ?? 'roadway'}`,
    roadway,
    direction: direction && direction !== 'None' ? direction : null,
    lanes: str(e.LanesAffected),
    source: { feed_id: feed.id, attribution: feed.attribution, agency: null, source_id: id },
    published_at: published,
    starts_at: unixToIso(e.StartDate),
    expires_at: unixToIso(e.PlannedEndDate),
  });
}

registerTrafficAdapter('ny511-events-v2', (feed, env): TrafficFeedAdapter => {
  const keyEnv = feed.options.keyEnv ?? 'NY511_API_KEY';
  const key = env[keyEnv];
  const baseUrl = feed.options.baseUrl ?? 'https://511ny.org';
  return {
    provides: ['incidents', 'roadwork'],
    callsPerPoll: 1,
    async poll(fetcher) {
      if (!key) throw new FeedError(`${keyEnv} is not set — request 511NY data feed access (511ny.org → For Developers)`);
      const res = await fetcher(`${baseUrl}/api/v2/get/event?key=${encodeURIComponent(key)}&format=json`);
      if (res.status !== 200) throw new FeedError(`511NY answered HTTP ${res.status}`);
      const body: unknown = JSON.parse(await res.text());
      // The documented sample is a list of event objects.
      if (!Array.isArray(body)) throw new FeedError('511NY events response is not a list (check the current documentation)');
      const items: TrafficItem[] = [];
      let skipped = 0;
      for (const e of body) {
        const item = e && typeof e === 'object' ? mapNy511Event(e as Record<string, unknown>, feed) : null;
        if (item) items.push(item);
        else skipped++;
      }
      return { items, speeds: [], skipped };
    },
  };
});

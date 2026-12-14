import { createHash } from 'node:crypto';
import { TrafficItemSchema, type TrafficItem } from '@drayvision/shared';
import { registerTrafficAdapter } from '../registry.js';
import { FeedError, type FeedConfig, type TrafficFeedAdapter } from '../types.js';

/**
 * 511NJ incidents + construction — public RSS feeds (Phase 7, New Jersey / port region).
 *
 * Read 2026-11-30: https://511nj.org/client/rest/rss/RSSActiveIncidents and
 * …/RSSActiveConstruction are RSS 2.0 with GeoRSS. Channel: <ttl>1</ttl>,
 * <copyright>Copyright 511nj.org</copyright>. Each <item> has <title> ("I-280 eastbound :
 * Construction"), <description> ("NJDOT - STMC: Roadwork on …" — agency, then text),
 * <pubDate> (RFC 822) and <georss:point> ("lat lng"). No item id and no end time: the feed is
 * the set of ACTIVE events, so an item that disappears from it is cleared.
 * The feed covers the TRANSCOM region (NJ and parts of NY/CT), so it can overlap 511NY.
 *
 * Terms: no terms of use for the feeds could be found; the channel claims copyright. The
 * rights entry is UNVERIFIED — usable in dev, refused in pilot/prod until NJDOT confirms reuse.
 * Severity is not published: it stays UNKNOWN; `blocking` is read from the item's own text
 * ("all lanes closed / blocked", "road closed") and marked severity_basis SOURCE_TEXT.
 */
const tag = (s: string, name: string): string | null => {
  const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(s);
  if (!m) return null;
  return m[1]!
    .replace(/<!\[CDATA\[|\]\]>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .trim();
};

const BLOCKING = /\ball (?:\w+ )?lanes? (?:closed|blocked)\b|\broad closed\b|\bclosed in both directions\b|\bfull closure\b/i;
const DIRECTION = /\b(north|south|east|west)bound\b|\bboth directions\b/i;

/**
 * The feed has no item ids. An item is identified by kind + title + point, which is stable
 * across polls — but several construction entries can share a title and point (different
 * schedules), so colliding ones get a deterministic suffix (ordered by their text), keeping
 * every id unique within a snapshot (verified against the live feed, 2026-12-02).
 */
function assignIds<T extends { base: string; description: string; published: number }>(rows: T[]): Array<T & { sid: string }> {
  const groups = new Map<string, T[]>();
  for (const r of rows) groups.set(r.base, [...(groups.get(r.base) ?? []), r]);
  const out: Array<T & { sid: string }> = [];
  for (const [base, group] of groups) {
    const ordered = [...group].sort((a, b) => a.description.localeCompare(b.description) || a.published - b.published);
    ordered.forEach((r, i) => out.push({ ...r, sid: i === 0 ? base : `${base}-${i + 1}` }));
  }
  return out;
}

export function parseNj511Rss(xml: string, kind: 'incidents' | 'construction', feed: FeedConfig): { items: TrafficItem[]; skipped: number } {
  const rows: Array<{ base: string; description: string; published: number; build: (sid: string) => TrafficItem }> = [];
  let skipped = 0;
  for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const raw = m[1]!;
    const title = tag(raw, 'title');
    const text = tag(raw, 'description');
    const pub = tag(raw, 'pubDate');
    const point = tag(raw, 'georss:point');
    const [lat, lng] = (point ?? '').split(/\s+/).map(Number);
    const published = pub ? Date.parse(pub) : NaN;
    if (!title || !text || !Number.isFinite(published) || !Number.isFinite(lat) || !Number.isFinite(lng)) {
      skipped++;
      continue;
    }
    const [road, what] = title.split(' : ');
    const agencyMatch = /^([^:]{2,60}):\s+(.*)$/s.exec(text);
    const agency = agencyMatch ? agencyMatch[1]!.trim() : null;
    const description = agencyMatch ? agencyMatch[2]!.trim() : text;
    const type: TrafficItem['type'] = kind === 'construction' ? 'ROADWORK' : /clos/i.test(what ?? '') ? 'CLOSURE' : 'INCIDENT';
    // No id in the feed: kind + title + point identify the item across polls (see assignIds).
    const base = createHash('sha256').update(`${kind}|${title}|${point}`).digest('hex').slice(0, 16);
    const blocking = BLOCKING.test(description);
    const build = (sid: string): TrafficItem =>
      TrafficItemSchema.parse({
        id: `${feed.id}:${sid}`,
        type,
        location: { lng: lng!, lat: lat! },
        severity: 'UNKNOWN',
        blocking,
        severity_basis: blocking ? 'SOURCE_TEXT' : 'NONE',
        description,
        roadway: road?.replace(DIRECTION, '').trim() || null,
        direction: DIRECTION.exec(road ?? '')?.[0] ?? null,
        lanes: null,
        source: { feed_id: feed.id, attribution: feed.attribution, agency, source_id: sid },
        published_at: new Date(published).toISOString(),
        starts_at: null,
        expires_at: null,
      });
    rows.push({ base, description, published, build });
  }
  return { items: assignIds(rows).map((r) => r.build(r.sid)), skipped };
}

registerTrafficAdapter('nj511-rss', (feed): TrafficFeedAdapter => {
  const urls = { incidents: feed.options.incidentsUrl, construction: feed.options.constructionUrl };
  return {
    provides: ['incidents', 'roadwork'],
    callsPerPoll: 2,
    async poll(fetcher) {
      const out: TrafficItem[] = [];
      let skipped = 0;
      for (const kind of ['incidents', 'construction'] as const) {
        const url = urls[kind];
        if (!url) continue;
        const res = await fetcher(url);
        if (res.status !== 200) throw new FeedError(`511NJ ${kind} RSS answered HTTP ${res.status}`);
        const r = parseNj511Rss(await res.text(), kind, feed);
        out.push(...r.items);
        skipped += r.skipped;
      }
      return { items: out, speeds: [], skipped };
    },
  };
});

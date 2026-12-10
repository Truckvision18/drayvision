import { useEffect, useState } from 'react';
import type { LiveFeed, MapApi } from '../api/client';
import { config } from '../config';
import { formatClock } from '../navigation/format';

export interface LiveStatus {
  /** live: every traffic feed polled recently. not-live: any feed stale / never polled / off, no feeds, or no answer. */
  state: 'live' | 'not-live';
  feeds: LiveFeed[];
  /** One sentence for VoiceOver and the Map tab's "Live data" section. */
  summary: string;
}

const WORDS: Record<LiveFeed['status'], string> = { OK: 'live', STALE: 'stale', NEVER: 'not polled yet', DISABLED: 'switched off' };

/** Pure: what the pill says for these feeds (null = the API didn't answer). */
export function liveStatusOf(feeds: LiveFeed[] | null): LiveStatus {
  if (feeds === null) return { state: 'not-live', feeds: [], summary: 'Not live: can’t reach DrayVision to check the live feeds.' };
  if (feeds.length === 0) return { state: 'not-live', feeds, summary: 'Not live: no live traffic feed is connected.' };
  const down = feeds.filter((f) => f.status !== 'OK');
  if (down.length === 0) return { state: 'live', feeds, summary: 'Live: every traffic feed updated recently.' };
  return { state: 'not-live', feeds, summary: `Not live: ${down.map((f) => `${f.feed_id.toUpperCase()} ${WORDS[f.status]}`).join(', ')}. Traffic shown may be out of date.` };
}

/** One feed line for the Live data section. */
export function feedLine(f: LiveFeed): string {
  const when = f.last_success_at ? `, last update ${formatClock(new Date(f.last_success_at))}` : '';
  return `${f.feed_id.toUpperCase()}: ${WORDS[f.status]}${when}`;
}

/** Ask our API (never a feed) how the live feeds are doing, every config.phone.liveStatusSeconds. */
export function useLiveFeeds(api: Pick<MapApi, 'liveFeeds'>): LiveStatus {
  const [feeds, setFeeds] = useState<LiveFeed[] | null>(null);
  useEffect(() => {
    let live = true;
    const load = () =>
      api.liveFeeds().then(
        (f) => live && setFeeds(f),
        () => live && setFeeds(null),
      );
    void load();
    const t = setInterval(load, config.phone.liveStatusSeconds * 1000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [api]);
  return liveStatusOf(feeds);
}

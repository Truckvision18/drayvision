import { fromRoot } from '../../paths.js';
import type { FeedConfig, TrafficAdapterFactory, TrafficFeedAdapter } from './types.js';

/**
 * Traffic adapter registry: `traffic.feeds[].adapter` → adapter.
 *
 * Adapters register themselves when their module loads. A feed's adapter module is found by
 * name — `adapters/<adapter>.ts` — or at `options.module` (a path from the repo root), so a new
 * state (Washington DOT is the documented example) is ONE adapter file + ONE config entry:
 * no registry edit, no import list, no core change.
 */
const ADAPTERS = new Map<string, TrafficAdapterFactory>();

export function registerTrafficAdapter(name: string, factory: TrafficAdapterFactory): void {
  ADAPTERS.set(name, factory);
}

export function knownTrafficAdapters(): string[] {
  return [...ADAPTERS.keys()];
}

export async function createTrafficAdapter(feed: FeedConfig, env: NodeJS.ProcessEnv): Promise<TrafficFeedAdapter> {
  if (!ADAPTERS.has(feed.adapter)) {
    if (!/^[a-z0-9-]+$/.test(feed.adapter)) throw new Error(`traffic feed "${feed.id}": bad adapter name "${feed.adapter}"`);
    try {
      if (feed.options.module) await import(fromRoot(feed.options.module));
      else await import(`./adapters/${feed.adapter}.js`);
    } catch (e) {
      throw new Error(`traffic feed "${feed.id}": adapter "${feed.adapter}" could not be loaded (${(e as Error).message})`);
    }
  }
  const factory = ADAPTERS.get(feed.adapter);
  if (!factory) throw new Error(`traffic feed "${feed.id}": module loaded but adapter "${feed.adapter}" did not register (known: ${knownTrafficAdapters().join(', ')})`);
  return factory(feed, env);
}

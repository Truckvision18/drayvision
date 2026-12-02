import { createContext } from './bootstrap.js';
import { nodeFetcher, TrafficPoller } from './providers/traffic/poller.js';

/**
 * The worker process (pilot / prod): polls every traffic feed — once, for the whole fleet —
 * into the shared cache. Several replicas are safe: only the lock holder polls.
 * Phase 13 adds image processing and aggregates here.
 */
async function main(): Promise<void> {
  const ctx = createContext();
  const log = (msg: string, extra: Record<string, unknown> = {}) => console.log(JSON.stringify({ level: 'warn', msg, ...extra, time: new Date().toISOString() }));
  const poller = new TrafficPoller({ config: ctx.config, cache: ctx.cache, meter: ctx.meter, env: ctx.env, fetcher: nodeFetcher, now: () => new Date(), log });
  poller.start();
  const stop = async (): Promise<void> => {
    poller.stop();
    await Promise.allSettled([ctx.cache.close(), ctx.repo.close()]);
    process.exit(0);
  };
  process.on('SIGTERM', () => void stop());
  process.on('SIGINT', () => void stop());
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});

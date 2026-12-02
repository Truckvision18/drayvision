import { buildApp } from './app.js';
import { createContext } from './bootstrap.js';
import { nodeFetcher, TrafficPoller } from './providers/traffic/poller.js';

async function main(): Promise<void> {
  const ctx = createContext();
  const app = buildApp(ctx, { logger: true });
  // Dev: poll traffic feeds in-process. Pilot/prod run `npm run worker` (one process) instead.
  const poller = ctx.config.traffic.pollInProcess
    ? new TrafficPoller({ config: ctx.config, cache: ctx.cache, meter: ctx.meter, env: ctx.env, fetcher: nodeFetcher, now: () => new Date(), log: (m, x) => app.log.warn(x ?? {}, m) })
    : null;
  poller?.start();
  const close = async (): Promise<void> => {
    poller?.stop();
    await app.close();
    await ctx.mapUsage.close(); // flush buffered usage before the pool closes
    await Promise.allSettled([ctx.cache.close(), ctx.repo.close()]);
    process.exit(0);
  };
  process.on('SIGTERM', () => void close());
  process.on('SIGINT', () => void close());
  await app.listen({ host: ctx.config.server.host, port: ctx.config.server.port });
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});

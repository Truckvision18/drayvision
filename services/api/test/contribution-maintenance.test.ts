import { describe, expect, it } from 'vitest';
import { MemoryCache } from '../src/cache/cache.js';
import { MaintenanceScheduler } from '../src/contributions/scheduler.js';
import type { ContributionService } from '../src/contributions/service.js';

/** The worker's maintenance job: once per interval across every replica; failures never stop it. */
describe('Phase 10 maintenance scheduler', () => {
  function replicas(n: number, opts: { fail?: boolean } = {}) {
    let t = Date.parse('2026-12-06T12:00:00.000Z');
    const cache = new MemoryCache(100, () => t);
    let runs = 0;
    const logs: string[] = [];
    const contributions = {
      async maintenance() {
        runs++;
        if (opts.fail) throw new Error('database unavailable');
        return { ran_at: new Date(t).toISOString(), decayed_entrances: [{ facility_id: 'f', entrance_id: 'e', last_confirmed_at: null }], originals_deleted: [] };
      },
    } as unknown as ContributionService;
    const workers = Array.from({ length: n }, () => new MaintenanceScheduler({ contributions, cache, intervalSeconds: 3600, now: () => new Date(t), log: (m) => logs.push(m) }));
    return { workers, runs: () => runs, logs, advance: (s: number) => (t += s * 1000) };
  }

  it('runs once per interval, whichever replica gets there first', async () => {
    const r = replicas(3);
    const first = await Promise.all(r.workers.map((w) => w.runOnce()));
    expect(first.filter((x) => x.ran)).toEqual([{ ran: true, decayed: 1, originalsDeleted: 0 }]);
    expect(r.runs()).toBe(1);
    r.advance(1800); // same interval
    expect((await Promise.all(r.workers.map((w) => w.runOnce()))).some((x) => x.ran)).toBe(false);
    r.advance(1800); // next interval
    expect((await Promise.all(r.workers.map((w) => w.runOnce()))).filter((x) => x.ran)).toHaveLength(1);
    expect(r.runs()).toBe(2);
    expect(r.logs).toEqual(['contributions maintenance', 'contributions maintenance']);
  });

  it('a failure is logged and does not throw', async () => {
    const r = replicas(1, { fail: true });
    await expect(r.workers[0]!.runOnce()).resolves.toEqual({ ran: true, error: 'database unavailable' });
    expect(r.logs).toEqual(['contributions maintenance failed']);
  });
});

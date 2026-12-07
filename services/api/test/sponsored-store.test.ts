/**
 * Phase 12 store behaviour — sponsored listings / events and the metrics pipeline — run against
 * memory and (opt-in) Postgres + PostGIS so both implementations stay equivalent. Set PG_IT_URL
 * to a migrated database — `make test-pg`. Every Postgres run uses fresh ids (and, for metrics, a
 * random far-future year), so it never depends on existing rows.
 */
import { randomUUID } from 'node:crypto';
import type { SponsoredListingRecord } from '@drayvision/shared';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { MemoryMetricsStore, PgMetricsStore, type MetricsStore } from '../src/metrics/store.js';
import { MemorySponsoredStore, PgSponsoredStore, type SponsoredStore } from '../src/sponsored/store.js';

const T0 = Date.parse('2026-12-06T12:00:00.000Z');
const hour = (h: number) => new Date(T0 + h * 3_600_000).toISOString();

function listing(advertiser_id: string, over: Partial<SponsoredListingRecord> = {}): SponsoredListingRecord {
  return {
    id: `lst-${randomUUID()}`,
    advertiser_id,
    facility_id: null,
    business_name: 'Fixture Yard',
    category: 'CONTAINER_YARD',
    services: ['YARD'],
    location: { lng: -74.1, lat: 40.67 },
    address: '1 Yard Rd, Newark, NJ',
    phone: null,
    website_url: null,
    description: null,
    attributes: [{ key: 'TRUCK_PARKING_SPACES', value: 12, basis: 'ADVERTISER_DECLARED', verified_at: null, label: 'Advertiser says' }],
    verifications: [],
    state: 'ACTIVE',
    active_from: '2026-01-01T00:00:00.000Z',
    active_to: '2027-01-01T00:00:00.000Z',
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
    ...over,
  };
}

const near = { near: { lng: -74.1, lat: 40.67 }, radiusM: 1_000 };

function sponsoredBehaviour(name: string, make: () => SponsoredStore) {
  describe(`Phase 12 sponsored store: ${name}`, () => {
    it('advertisers: create once, read, list, change state', async () => {
      const store = make();
      const id = `adv-${randomUUID()}`;
      const a = { id, name: 'Acme Yards', state: 'ACTIVE' as const, created_at: '2026-12-01T00:00:00.000Z' };
      expect(await store.createAdvertiser(a)).toBe(true);
      expect(await store.createAdvertiser({ ...a, name: 'Other' })).toBe(false);
      expect(await store.advertiser(id)).toEqual(a);
      expect((await store.advertisers()).map((x) => x.id)).toContain(id);
      expect(await store.setAdvertiserState(id, 'SUSPENDED')).toEqual({ ...a, state: 'SUSPENDED' });
      expect(await store.setAdvertiserState(`adv-${randomUUID()}`, 'PAUSED')).toBeNull();
      expect(await store.advertiser(`adv-${randomUUID()}`)).toBeNull();
    });

    it('listings: create once, read, list per advertiser, save changes', async () => {
      const store = make();
      const adv = `adv-${randomUUID()}`;
      await store.createAdvertiser({ id: adv, name: 'A', state: 'ACTIVE', created_at: '2026-12-01T00:00:00.000Z' });
      const l = listing(adv, { phone: '+1 973 555 0100', website_url: 'https://example.com/yard', description: 'Open late' });
      expect(await store.createListing(l)).toBe(true);
      expect(await store.createListing(l)).toBe(false);
      expect(await store.listing(l.id)).toEqual(l);
      expect(await store.listings(adv)).toEqual([l]);
      const changed: SponsoredListingRecord = {
        ...l,
        business_name: 'Renamed Yard',
        state: 'PAUSED',
        attributes: [{ key: 'TRUCK_PARKING_SPACES', value: 10, basis: 'VERIFIED', verified_at: '2026-12-05T00:00:00.000Z', label: 'Verified by DrayVision 2026-12-05' }],
        verifications: [{ key: 'TRUCK_PARKING_SPACES', value: 10, verified_by: 'ops', note: 'Counted on site', at: '2026-12-05T00:00:00.000Z' }],
        active_to: '2026-12-31T00:00:00.000Z',
        updated_at: '2026-12-05T00:00:00.000Z',
      };
      await store.saveListing(changed);
      expect(await store.listing(l.id)).toEqual(changed);
    });

    it('servable: listing ACTIVE and in its window, advertiser ACTIVE, category allowed, inside the area', async () => {
      const store = make();
      const adv = `adv-${randomUUID()}`;
      const paused = `adv-${randomUUID()}`;
      await store.createAdvertiser({ id: adv, name: 'A', state: 'ACTIVE', created_at: '2026-12-01T00:00:00.000Z' });
      await store.createAdvertiser({ id: paused, name: 'P', state: 'PAUSED', created_at: '2026-12-01T00:00:00.000Z' });
      const ok = listing(adv);
      const fuel = listing(adv, { category: 'TRUCK_STOP', services: ['FUEL'] });
      const far = listing(adv, { location: { lng: -74.2, lat: 40.67 } });
      const ended = listing(adv, { state: 'ENDED' });
      const future = listing(adv, { active_from: '2027-01-01T00:00:00.000Z', active_to: '2027-06-01T00:00:00.000Z' });
      const byPaused = listing(paused);
      for (const l of [ok, fuel, far, ended, future, byPaused]) await store.createListing(l);
      const at = new Date(T0);
      const ids = async (cats: Parameters<SponsoredStore['servable']>[1], area: Parameters<SponsoredStore['servable']>[2]) =>
        (await store.servable(at, cats, area)).map((l) => l.id).filter((id) => [ok, fuel, far, ended, future, byPaused].some((x) => x.id === id));
      expect(await ids(['CONTAINER_YARD'], near)).toEqual([ok.id]);
      expect(await ids(['TRUCK_STOP'], near)).toEqual([fuel.id]);
      expect((await ids(['CONTAINER_YARD', 'TRUCK_STOP'], near)).sort()).toEqual([ok.id, fuel.id].sort());
      expect(await ids([], near)).toEqual([]);
      expect((await ids(['CONTAINER_YARD'], { bbox: [-74.25, 40.6, -74.05, 40.7] })).sort()).toEqual([ok.id, far.id].sort());
      expect(await ids(['CONTAINER_YARD'], { bbox: [-74.25, 40.6, -74.15, 40.7] })).toEqual([far.id]);
      // A listing stops being servable the moment its window ends.
      expect((await store.servable(new Date('2027-01-01T00:00:00.000Z'), ['CONTAINER_YARD'], near)).map((l) => l.id)).not.toContain(ok.id);
    });

    it('events: no driver fields; raw rows by range and advertiser; counts per listing, UTC day, kind and billability', async () => {
      const store = make();
      const adv = `adv-${randomUUID()}`;
      const other = `adv-${randomUUID()}`;
      await store.createAdvertiser({ id: adv, name: 'A', state: 'ACTIVE', created_at: '2026-12-01T00:00:00.000Z' });
      await store.createAdvertiser({ id: other, name: 'B', state: 'ACTIVE', created_at: '2026-12-01T00:00:00.000Z' });
      const l1 = listing(adv);
      const l2 = listing(other);
      await store.createListing(l1);
      await store.createListing(l2);
      const e = (h: number, kind: 'IMPRESSION' | 'CALL', billable = true, l = l1) => ({ listing_id: l.id, advertiser_id: l.advertiser_id, kind, context: 'PORT_MOVE' as const, at: hour(h), billable });
      for (const ev of [e(0, 'IMPRESSION'), e(0, 'IMPRESSION'), e(1, 'CALL'), e(1, 'IMPRESSION', false), e(13, 'IMPRESSION'), e(2, 'IMPRESSION', true, l2)]) await store.addEvent(ev);
      const range = { from: new Date(T0 - 3_600_000), to: new Date(T0 + 48 * 3_600_000) };
      const raw = await store.events({ ...range, advertiserId: adv });
      expect(raw).toHaveLength(5);
      expect(raw[0]).toEqual(e(0, 'IMPRESSION'));
      for (const r of raw) expect(Object.keys(r).sort()).toEqual(['advertiser_id', 'at', 'billable', 'context', 'kind', 'listing_id']);
      expect(await store.events({ from: new Date(T0 + 3_600_000), to: new Date(T0 + 2 * 3_600_000), advertiserId: adv })).toEqual([e(1, 'CALL'), e(1, 'IMPRESSION', false)]);
      const counts = (await store.eventCounts({ ...range, advertiserId: adv })).map((c) => `${c.day} ${c.kind} ${c.billable} ${c.count}`).sort();
      // 12:00 + 13 h = 01:00 UTC the next day.
      expect(counts).toEqual(['2026-12-06 CALL true 1', '2026-12-06 IMPRESSION false 1', '2026-12-06 IMPRESSION true 2', '2026-12-07 IMPRESSION true 1']);
      const both = await store.eventCounts(range);
      expect(both.filter((c) => c.listing_id === l2.id).map((c) => c.count)).toEqual([1]);
    });
  });
}

function metricsBehaviour(name: string, make: () => MetricsStore) {
  describe(`Phase 12 metrics store: ${name}`, () => {
    // A random far-future year, so a shared database never mixes runs.
    const Y = 2100 + Math.floor(Math.random() * 7000);
    const d = (m: number, day: number) => `${Y}-${String(m).padStart(2, '0')}-${String(day).padStart(2, '0')}`;

    it('start is recorded once', async () => {
      const store = make();
      const first = await store.start(new Date(T0));
      expect(await store.start(new Date(T0 + 86_400_000))).toBe(first);
    });

    it('activity: one row per driver per day; distinct drivers and repeat drivers per range', async () => {
      const store = make();
      const k = () => randomUUID().replace(/-/g, '');
      const [a, b, c] = [k(), k(), k()];
      await store.touchActivity(d(3, 1), a);
      await store.touchActivity(d(3, 1), a); // idempotent
      await store.touchActivity(d(3, 2), a);
      await store.touchActivity(d(3, 2), b);
      await store.touchActivity(d(3, 31), c);
      await store.touchActivity(d(4, 1), c);
      expect(await store.activity(d(3, 1), d(4, 1))).toEqual({ drivers: 3, repeatDrivers: 1 });
      expect(await store.activity(d(3, 1), d(4, 2))).toEqual({ drivers: 3, repeatDrivers: 2 });
      expect(await store.activity(d(3, 2), d(3, 3))).toEqual({ drivers: 2, repeatDrivers: 0 });
      expect(await store.purgeActivity(d(3, 2))).toBeGreaterThanOrEqual(1);
      expect(await store.activity(d(3, 1), d(4, 2))).toEqual({ drivers: 3, repeatDrivers: 1 });
    });

    it('counters add up per day and over a range', async () => {
      const store = make();
      const name = `route_sessions_${randomUUID()}`;
      await store.increment(name, d(5, 1));
      await store.increment(name, d(5, 1));
      await store.increment(name, d(5, 2), 3);
      await store.increment(name, d(6, 1));
      expect(await store.counter(name, d(5, 1), d(6, 1))).toBe(5);
      expect(await store.counter(name, d(5, 2), d(7, 1))).toBe(4);
      expect(await store.counter(`other_${randomUUID()}`, d(5, 1), d(6, 1))).toBe(0);
    });
  });
}

sponsoredBehaviour('memory', () => new MemorySponsoredStore());
metricsBehaviour('memory', () => new MemoryMetricsStore());

const url = process.env.PG_IT_URL;
if (url) {
  const pool = new pg.Pool({ connectionString: url, max: 4 });
  afterAll(() => pool.end());
  sponsoredBehaviour('postgres', () => new PgSponsoredStore(pool));
  metricsBehaviour('postgres', () => new PgMetricsStore(pool));
} else {
  describe.skip('Phase 12 stores: postgres (set PG_IT_URL — make test-pg)', () => {
    it('skipped', () => undefined);
  });
}

/**
 * Phase 12 — Sponsored Locations & Advertiser System.
 *
 * Acceptance:
 *  1. Context: a fuel advertiser cannot surface in the port context (and vice versa), on every
 *     surface — pins, directory, detail page, inquiries — and more generally a listing surfaces
 *     in a context iff its category is mapped to it in config.
 *  2. Route influence: enabling / disabling all sponsored content produces byte-identical
 *     routes, safety results and wait-time estimates.
 *  3. Metrics: dashboard aggregates reconcile with raw event counts and expose no driver-level rows.
 * (The UI label test at phone size is apps/mobile/__tests__/sponsored.test.tsx.)
 */
import {
  AdvertiserCategorySchema,
  AdvertiserDashboardSchema,
  ADVERTISER_DECLARED_LABEL,
  DirectoryResponseSchema,
  DriverContextSchema,
  MetricsSummarySchema,
  SponsoredListingDetailSchema,
  SponsoredPinsResponseSchema,
  type AdvertiserCategory,
  type DriverContext,
  type SponsoredListing,
  type WaitTimeObservation,
} from '@drayvision/shared';
import { describe, expect, it } from 'vitest';
import { loadConfig, missingRequiredEnv } from '../config/index.js';
import { buildApp } from '../src/app.js';
import { FREE_MODEL_NOT_ASSESSED } from '../src/metrics/service.js';
import { interleave, relevance, type OrganicScored, type Scored } from '../src/sponsored/rank.js';
import { SponsoredService } from '../src/sponsored/service.js';
import { MemorySponsoredStore, type SponsoredStore } from '../src/sponsored/store.js';
import { MemoryProfileRepository } from '../src/profiles/repo.js';
import { auth, createProfile, DEPARTURE, destination, facility, hazard, origin, PROD_BUDGET, sequentialIds, testApp, testContext } from './helpers.js';
import { CATEGORY_SERVICES, listingInput, NEAR_PORT, phone, PORT_BBOX, seedAdvertiser, seedEveryCategory, seedListing } from './sponsoredFixtures.js';

const FUEL: AdvertiserCategory[] = ['TRUCK_STOP', 'FUEL_CARD'];
const PORT: AdvertiserCategory[] = ['CONTAINER_YARD', 'CHASSIS_PROVIDER'];
const parked = { vehicle_state: 'PARKED' } as const;

const pins = async (app: ReturnType<typeof testApp>['app'], context: string, device = 'phone-1') =>
  SponsoredPinsResponseSchema.parse((await app.inject({ url: `/sponsored?context=${context}&bbox=${PORT_BBOX}`, headers: phone(device) })).json());

const search = async (app: ReturnType<typeof testApp>['app'], qs: string, device = 'phone-1') => {
  const r = await app.inject({ url: `/services/search?near=${NEAR_PORT.lng},${NEAR_PORT.lat}&${qs}`, headers: phone(device) });
  return { status: r.statusCode, body: r.json() };
};

const sponsoredIn = (body: unknown): SponsoredListing[] =>
  DirectoryResponseSchema.parse(body).results.flatMap((x) => (x.type === 'SPONSORED' ? [x.listing] : []));

describe('Phase 12 acceptance: a sponsored listing appears only in a context its category is mapped to', () => {
  it('a FUEL advertiser cannot surface in the PORT context — pins, directory, detail page, inquiries', async () => {
    const { app } = testApp();
    await seedEveryCategory(app);

    // Pins in the port context: only port categories, never a truck stop or fuel card.
    const p = await pins(app, 'PORT_MOVE');
    expect(p.listings.map((l) => l.category).sort()).toEqual([...PORT].sort());
    expect(p.listings.every((l) => l.context === 'PORT_MOVE' && l.label === 'Sponsored')).toBe(true);

    // Directory in the port context (yards): no fuel ad.
    const yards = await search(app, 'kind=YARD&context=PORT_MOVE');
    expect(yards.status).toBe(200);
    expect(sponsoredIn(yards.body).map((l) => l.category).every((c) => PORT.includes(c))).toBe(true);
    expect(sponsoredIn(yards.body).some((l) => FUEL.includes(l.category))).toBe(false);
    // A fuel search can't be made in the port context at all.
    expect((await search(app, 'kind=FUEL&context=PORT_MOVE')).status).toBe(400);

    // Detail page and inquiries: the fuel listings don't exist in the port context.
    for (const c of FUEL) {
      expect((await app.inject({ url: `/sponsored/listings/lst-${c}?context=PORT_MOVE`, headers: phone('phone-1') })).statusCode).toBe(404);
      const inq = await app.inject({ method: 'POST', url: `/sponsored/listings/lst-${c}/inquiries`, headers: phone('phone-1'), payload: { kind: 'CALL', context: 'PORT_MOVE', ...parked } });
      expect(inq.statusCode).toBe(404);
    }
  });

  it('…and vice versa: a PORT advertiser (container yard, chassis) cannot surface in the FUEL context', async () => {
    const { app } = testApp();
    await seedEveryCategory(app);
    const p = await pins(app, 'FUEL_STOP');
    expect(p.listings.map((l) => l.category).sort()).toEqual([...FUEL].sort());
    const fuel = await search(app, 'kind=FUEL&context=FUEL_STOP');
    expect(sponsoredIn(fuel.body).length).toBeGreaterThan(0);
    expect(sponsoredIn(fuel.body).every((l) => FUEL.includes(l.category))).toBe(true);
    expect((await search(app, 'kind=YARD&context=FUEL_STOP')).status).toBe(400);
    for (const c of PORT) {
      expect((await app.inject({ url: `/sponsored/listings/lst-${c}?context=FUEL_STOP`, headers: phone('phone-1') })).statusCode).toBe(404);
      const inq = await app.inject({ method: 'POST', url: `/sponsored/listings/lst-${c}/inquiries`, headers: phone('phone-1'), payload: { kind: 'DIRECTIONS', context: 'FUEL_STOP', ...parked } });
      expect(inq.statusCode).toBe(404);
    }
  });

  it('every context × every category: surfaces iff config maps the category to the context (pins and detail pages)', async () => {
    const { app, ctx } = testApp();
    await seedEveryCategory(app);
    const map = ctx.config.sponsored.contextCategories;
    for (const context of DriverContextSchema.options) {
      const shown = (await pins(app, context)).listings.map((l) => l.category).sort();
      expect(shown, context).toEqual([...map[context]].sort());
      for (const category of AdvertiserCategorySchema.options) {
        const r = await app.inject({ url: `/sponsored/listings/lst-${category}?context=${context}`, headers: phone('phone-1') });
        expect(r.statusCode, `${category} in ${context}`).toBe(map[context].includes(category) ? 200 : 404);
      }
    }
  });

  it('every directory search: each sponsored result is in the search context and offers the searched service', async () => {
    const { app, ctx } = testApp();
    await seedEveryCategory(app);
    const { contextCategories, directoryContexts } = ctx.config.sponsored;
    let checked = 0;
    for (const [kind, contexts] of Object.entries(directoryContexts)) {
      for (const context of DriverContextSchema.options) {
        const r = await search(app, `kind=${kind}&context=${context}`);
        if (!contexts.includes(context)) {
          expect(r.status, `${kind} in ${context}`).toBe(400);
          continue;
        }
        expect(r.status).toBe(200);
        for (const item of DirectoryResponseSchema.parse(r.body).results) {
          if (item.type !== 'SPONSORED') continue;
          checked++;
          expect(contextCategories[context]).toContain(item.listing.category);
          expect(item.listing.services).toContain(kind);
          expect(item.listing.context).toBe(context);
        }
      }
    }
    expect(checked).toBeGreaterThan(0);
  });

  it('the map lives in config: re-mapping a context changes what surfaces there', async () => {
    const { app } = testApp({ config: { sponsored: { contextCategories: { PORT_MOVE: ['TRUCK_STOP'] } } } });
    await seedEveryCategory(app);
    expect((await pins(app, 'PORT_MOVE')).listings.map((l) => l.category)).toEqual(['TRUCK_STOP']);
  });

  it('defence in depth: even a store that ignores the category filter can’t make the service serve out of context', async () => {
    const ctx = testContext();
    const real = new MemorySponsoredStore();
    const leaky: SponsoredStore = Object.assign(Object.create(real) as SponsoredStore, {
      servable: (at: Date, _cats: readonly AdvertiserCategory[], area: Parameters<SponsoredStore['servable']>[2]) => real.servable(at, AdvertiserCategorySchema.options, area),
    });
    ctx.sponsored = new SponsoredService({ config: ctx.config, repo: ctx.repo, store: leaky, places: ctx.sponsored.places, cache: ctx.cache, measuredSince: async () => '2026-11-01T00:00:00.000Z', now: () => ctx.now() });
    const app = buildApp(ctx);
    await seedEveryCategory(app);
    expect((await pins(app, 'PORT_MOVE')).listings.map((l) => l.category).sort()).toEqual([...PORT].sort());
    expect(sponsoredIn((await search(app, 'kind=FUEL&context=FUEL_STOP')).body).every((l) => FUEL.includes(l.category))).toBe(true);
    // And turning a record into a driver-facing listing out of context is a hard error, not a quiet pass.
    const fuel = (await real.listing('lst-TRUCK_STOP'))!;
    expect(() => ctx.sponsored.toListing(fuel, 'PORT_MOVE')).toThrow(/BUG/);
  });

  it('a context is required for pins and detail pages; unknown contexts are refused', async () => {
    const { app } = testApp();
    expect((await app.inject({ url: `/sponsored?bbox=${PORT_BBOX}` })).statusCode).toBe(400);
    expect((await app.inject({ url: `/sponsored?context=DRIVING&bbox=${PORT_BBOX}` })).statusCode).toBe(400);
    expect((await app.inject({ url: '/sponsored/listings/x' })).statusCode).toBe(400);
  });
});

describe('Phase 12: labels, ranking and the directory', () => {
  it('every sponsored item carries the "Sponsored" label and why it is shown — pins, directory and detail', async () => {
    const { app } = testApp();
    await seedEveryCategory(app);
    const fromPins = (await pins(app, 'FACILITY_VIEW')).listings;
    const fromSearch = sponsoredIn((await search(app, 'kind=REPAIR&context=BREAKDOWN')).body);
    const detail = SponsoredListingDetailSchema.parse((await app.inject({ url: '/sponsored/listings/lst-TRUCK_PARKING?context=FACILITY_VIEW', headers: phone('p') })).json());
    for (const l of [...fromPins, ...fromSearch, detail.listing]) {
      expect(l.label).toBe('Sponsored');
      expect(l.why).toMatch(/^Sponsored · .+ — shown because /);
    }
    expect(detail.disclosure).toMatch(/doesn’t change your route, safety checks or wait estimates/);
  });

  it('an ad is never ranked above a safety-relevant organic result, even a farther one', async () => {
    const { app } = testApp();
    await seedAdvertiser(app, 'adv-park');
    // A truck-parking ad 100 m away; the designated (safety-relevant) truck parking is 8 km away.
    await seedListing(app, listingInput({ id: 'lst-close-park', advertiser_id: 'adv-park', category: 'TRUCK_PARKING', location: { lng: NEAR_PORT.lng + 0.001, lat: NEAR_PORT.lat } }));
    const r = DirectoryResponseSchema.parse((await search(app, 'kind=PARKING&context=FACILITY_VIEW')).body);
    const order = r.results.map((x) => (x.type === 'ORGANIC' ? x.id : x.listing.id));
    expect(order).toEqual(['osm-parking-lot', 'osm-parking-designated', 'lst-close-park']);
    const ad = r.results.find((x) => x.type === 'SPONSORED')!;
    expect(ad.rank).toBe(3);
    expect(r.organic_count).toBe(2);
    expect(r.sponsored_count).toBe(1);
    expect(r.attributions).toEqual(['© OpenStreetMap contributors']);
  });

  it('an ad goes below clearly more relevant organic results, may sit above less relevant ones, and at most maxSponsored show', () => {
    const o = (key: string, km: number, safety = false): OrganicScored<string> => ({ item: key, key, distance_m: km * 1000, score: relevance(km * 1000, 5), safety_relevant: safety });
    const a = (key: string, km: number): Scored<string> => ({ item: key, key, distance_m: km * 1000, score: relevance(km * 1000, 5) });
    // 1 km organic scores 0.87; an ad at 5 km scores 0.5 → 1.74× → clearly more relevant: ad goes below it.
    // 6 km organic scores 0.44 → less relevant than the ad: the ad may sit above it.
    const out = interleave([o('near', 1), o('far', 6)], [a('ad', 5)], 1.5);
    expect(out.map((x) => x.entry.key)).toEqual(['near', 'ad', 'far']);
    // An ad as relevant as the top organic result may lead (labelled), but never above a safety-relevant one.
    expect(interleave([o('top', 1)], [a('ad', 1)], 1.5).map((x) => x.entry.key)).toEqual(['ad', 'top']);
    expect(interleave([o('top', 1, true), o('x', 9)], [a('ad', 0)], 1.5).map((x) => x.entry.key)).toEqual(['top', 'ad', 'x']);
    // Ads keep their own order.
    expect(interleave([o('o1', 0), o('o2', 9)], [a('a1', 4), a('a2', 5)], 1.5).map((x) => x.entry.key)).toEqual(['o1', 'a1', 'a2', 'o2']);
  });

  it('the directory search caps sponsored results and filters by text the same way for organic and sponsored', async () => {
    const { app } = testApp();
    await seedAdvertiser(app, 'adv-f');
    for (const i of [1, 2, 3, 4]) await seedListing(app, listingInput({ id: `lst-stop-${i}`, advertiser_id: 'adv-f', category: 'TRUCK_STOP', business_name: `Stop ${i} Travel Center` }));
    const all = DirectoryResponseSchema.parse((await search(app, 'kind=FUEL')).body);
    expect(all.context).toBe('FUEL_STOP');
    expect(all.sponsored_count).toBe(2);
    const q = DirectoryResponseSchema.parse((await search(app, 'kind=FUEL&q=doremus')).body);
    expect(q.results.map((x) => (x.type === 'ORGANIC' ? x.name : x.listing.business_name))).toEqual(['Doremus Diesel Plaza']);
  });

  it('with no organic places near, the directory says the results are paid placements', async () => {
    const { app } = testApp();
    await seedAdvertiser(app, 'adv-m');
    await seedListing(app, listingInput({ id: 'lst-mech', advertiser_id: 'adv-m', category: 'MOBILE_MECHANIC', location: { lng: -73.5, lat: 40.9 } }));
    const r = await app.inject({ url: '/services/search?kind=REPAIR&context=BREAKDOWN&near=-73.5,40.9', headers: phone('p') });
    const body = DirectoryResponseSchema.parse(r.json());
    expect(body.organic_count).toBe(0);
    expect(body.message).toMatch(/paid placements, labelled “Sponsored”/);
  });

  it('organic attributes say where they came from; advertiser attributes say "Advertiser says" until DrayVision verifies them', async () => {
    const { app } = testApp();
    await seedAdvertiser(app, 'adv-r');
    await seedListing(app, listingInput({ id: 'lst-rep', advertiser_id: 'adv-r', category: 'REPAIR_SERVICE', attributes: [{ key: 'SERVICE_BAYS', value: 6 }, { key: 'OVERNIGHT_PARKING', value: true }] }));
    const detail = async () => SponsoredListingDetailSchema.parse((await app.inject({ url: '/sponsored/listings/lst-rep?context=FACILITY_VIEW' })).json());
    expect((await detail()).listing.attributes.map((a) => [a.key, a.basis, a.label])).toEqual([
      ['SERVICE_BAYS', 'ADVERTISER_DECLARED', ADVERTISER_DECLARED_LABEL],
      ['OVERNIGHT_PARKING', 'ADVERTISER_DECLARED', ADVERTISER_DECLARED_LABEL],
    ]);
    const v = await app.inject({ method: 'POST', url: '/advertising/listings/lst-rep/attributes/SERVICE_BAYS/verification', payload: { value: 4, verified_by: 'ops@drayvision', note: 'Site visit: 4 bays' } });
    expect(v.statusCode).toBe(200);
    const bays = (await detail()).listing.attributes.find((a) => a.key === 'SERVICE_BAYS')!;
    expect(bays).toMatchObject({ value: 4, basis: 'VERIFIED', label: expect.stringMatching(/^Verified by DrayVision \d{4}-\d{2}-\d{2}$/) });
    // The verification trail is ops-only: never in what drivers see.
    expect(JSON.stringify(await detail())).not.toMatch(/ops@drayvision|Site visit/);
    // Re-declared with the verified value → still verified; with a new value → the advertiser's word again.
    await app.inject({ method: 'PATCH', url: '/advertising/listings/lst-rep', payload: { attributes: [{ key: 'SERVICE_BAYS', value: 4 }] } });
    expect((await detail()).listing.attributes[0]).toMatchObject({ basis: 'VERIFIED' });
    await app.inject({ method: 'PATCH', url: '/advertising/listings/lst-rep', payload: { attributes: [{ key: 'SERVICE_BAYS', value: 10 }] } });
    expect((await detail()).listing.attributes[0]).toMatchObject({ value: 10, basis: 'ADVERTISER_DECLARED', label: 'Advertiser says' });
    const organic = DirectoryResponseSchema.parse((await search(app, 'kind=FUEL')).body).results.find((x) => x.type === 'ORGANIC')!;
    expect(organic.type === 'ORGANIC' && organic.attributes.every((a) => a.basis === 'SOURCE' && a.label === 'From OpenStreetMap')).toBe(true);
  });

  it('only servable listings show: paused / ended listings, suspended advertisers and listings outside their window never surface', async () => {
    const { app } = testApp();
    await seedEveryCategory(app);
    await seedAdvertiser(app, 'adv-late');
    await seedListing(app, listingInput({ id: 'lst-future', advertiser_id: 'adv-late', category: 'CONTAINER_YARD', active_from: '2027-01-01T00:00:00.000Z' }));
    expect((await pins(app, 'PORT_MOVE')).listings.map((l) => l.id)).not.toContain('lst-future');
    await app.inject({ method: 'PATCH', url: '/advertising/listings/lst-CONTAINER_YARD', payload: { state: 'PAUSED' } });
    expect((await pins(app, 'PORT_MOVE')).listings.map((l) => l.id)).toEqual(['lst-CHASSIS_PROVIDER']);
    await app.inject({ method: 'PATCH', url: '/advertising/advertisers/adv-all', payload: { state: 'SUSPENDED' } });
    expect((await pins(app, 'PORT_MOVE')).listings).toEqual([]);
    expect((await app.inject({ url: '/sponsored/listings/lst-CHASSIS_PROVIDER?context=PORT_MOVE' })).statusCode).toBe(404);
  });

  it('inquiries come only from a parked truck', async () => {
    const { app } = testApp();
    await seedEveryCategory(app);
    const r = await app.inject({ method: 'POST', url: '/sponsored/listings/lst-MOBILE_MECHANIC/inquiries', headers: phone('p'), payload: { kind: 'CALL', context: 'BREAKDOWN', vehicle_state: 'DRIVING' } });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toBe('NOT_PARKED');
  });

  it('switched off, or in pilot / prod before the advertising agreement is approved: no sponsored content anywhere, organic results still work', async () => {
    for (const config of [{ sponsored: { enabled: false } }, { rights: { allowUnverified: false } }]) {
      const { app } = testApp({ config });
      await seedEveryCategory(app);
      expect((await pins(app, 'PORT_MOVE')).listings).toEqual([]);
      expect((await app.inject({ url: '/sponsored/listings/lst-CONTAINER_YARD?context=PORT_MOVE' })).statusCode).toBe(404);
      const s = await search(app, 'kind=PARKING&context=FACILITY_VIEW');
      expect(sponsoredIn(s.body)).toEqual([]);
    }
  });
});

// ---------------------------------------------------------------------------------------------

describe('Phase 12 acceptance: sponsored content never influences routes, safety results or wait estimates', () => {
  const FIXED = new Date('2026-11-06T12:00:00.000Z');
  const bridge = hazard({ id: 'b', type: 'LOW_CLEARANCE', value: 4.4, location: { lng: -74, lat: 40.705 } });
  const waits: WaitTimeObservation[] = Array.from({ length: 12 }, (_, i) => ({
    facility_id: 'fac-1',
    observed_at: new Date(FIXED.getTime() - (5 + i * 8) * 60_000).toISOString(),
    wait_minutes: 30 + i,
    source: 'GEOFENCE_DWELL',
  }));
  const line = [
    [-74, 40.7],
    [-74, 40.71],
  ];

  // The truck profile is the driver's INPUT, so every app reads the same one (created once).
  const profiles = new MemoryProfileRepository();
  let profileId: string | null = null;

  /** Builds an app, optionally fills it with sponsored content, and runs the same driver script. */
  async function run(variant: { enabled: boolean; seed: boolean }): Promise<string[]> {
    const ctx = testContext({ restrictions: [bridge], waits, now: () => FIXED, ids: sequentialIds(), config: { sponsored: { enabled: variant.enabled } } });
    ctx.profiles = profiles;
    const app = buildApp(ctx);
    const out: string[] = [];
    const sponsoredNoise = async () => {
      // A separate phone does all the sponsored browsing, so rate limits and dedupe can't couple the two.
      const h = phone('phone-sponsored');
      await app.inject({ url: `/sponsored?context=PORT_MOVE&bbox=${PORT_BBOX}`, headers: h });
      await app.inject({ url: `/sponsored?context=FACILITY_VIEW&bbox=${PORT_BBOX}`, headers: h });
      await app.inject({ url: `/services/search?kind=FUEL&near=${NEAR_PORT.lng},${NEAR_PORT.lat}`, headers: h });
      await app.inject({ url: '/sponsored/listings/lst-CONTAINER_YARD?context=PORT_MOVE', headers: h });
      await app.inject({ method: 'POST', url: '/sponsored/listings/lst-CONTAINER_YARD/inquiries', headers: h, payload: { kind: 'DIRECTIONS', context: 'PORT_MOVE', ...parked } });
    };
    if (variant.seed) await seedEveryCategory(app);
    profileId ??= (await createProfile(app)).id;
    const profile = { id: profileId };
    const h = { ...auth(), ...phone('phone-driver') };
    const record = async (p: Promise<{ statusCode: number; headers: Record<string, unknown>; body: string }>) => {
      const r = await p;
      out.push(`${r.statusCode} ${String(r.headers['content-type'])}\n${r.body}`);
    };
    await sponsoredNoise();
    await record(app.inject({ method: 'POST', url: '/route', headers: h, payload: { origin, destination_coords: destination, truck_profile_id: profile.id, departure_time: DEPARTURE, include_tolls: true } }));
    await sponsoredNoise();
    await record(app.inject({ method: 'POST', url: '/route', headers: h, payload: { origin, destination_facility_id: facility.id, truck_profile_id: profile.id, departure_time: DEPARTURE } }));
    await record(app.inject({ method: 'POST', url: '/route', headers: h, payload: { origin, destination_coords: destination, truck_profile_id: profile.id, departure_time: DEPARTURE, reason: 'reroute' } }));
    await sponsoredNoise();
    await record(app.inject({ method: 'POST', url: '/safety/validate', headers: h, payload: { geometry: line, truck_profile_id: profile.id } }));
    await record(app.inject({ method: 'POST', url: '/tolls', headers: h, payload: { geometry: line, truck_profile_id: profile.id, departure_time: DEPARTURE } }));
    await sponsoredNoise();
    await record(app.inject({ url: '/ports/terminals/fac-1/wait', headers: h }));
    await record(app.inject({ url: '/ports', headers: h }));
    await record(app.inject({ url: '/ports/terminals/fac-1', headers: h }));
    await record(app.inject({ url: '/facilities/fac-1/preview?move=empty-return', headers: h }));
    return out;
  }

  it('sponsored on (with listings in every context) vs. off vs. no advertisers at all → byte-identical responses', async () => {
    const on = await run({ enabled: true, seed: true });
    const off = await run({ enabled: false, seed: true });
    const none = await run({ enabled: true, seed: false });
    expect(on).toHaveLength(9);
    for (const r of on) expect(r).toMatch(/^200 /);
    // Sanity: the script did exercise routing, safety and estimates.
    expect(on[0]).toMatch(/"route_id"/);
    expect(on[3]).toMatch(/"validation_id"/);
    expect(on[5]).toMatch(/"status":"ESTIMATE"/);
    expect(off).toEqual(on);
    expect(none).toEqual(on);
  });

  it('…and the sponsored-on app really did serve sponsored content during that script', async () => {
    const ctx = testContext();
    const app = buildApp(ctx);
    await seedEveryCategory(app);
    expect((await pins(app, 'PORT_MOVE')).listings.length).toBe(2);
  });
});

// ---------------------------------------------------------------------------------------------

describe('Phase 12 acceptance: dashboard aggregates reconcile with raw events; no driver-level rows anywhere', () => {
  const DRIVER_IDS = ['phone-a', 'phone-b', 'phone-c', 'phone-d', 'phone-test'];
  const ACCOUNTS = ['acct-a', 'acct-b'];

  async function simulate() {
    let t = Date.parse('2026-11-02T09:15:00.000Z');
    const ctx = testContext({ config: { sponsored: { nonBillableDeviceIds: ['phone-test'] } }, now: () => new Date(t) });
    const app = buildApp(ctx);
    await seedEveryCategory(app, 'adv-port');
    await seedAdvertiser(app, 'adv-other');
    await seedListing(app, listingInput({ id: 'lst-other-yard', advertiser_id: 'adv-other', category: 'CONTAINER_YARD' }));
    const profile = await createProfile(app, undefined, 'acct-a');
    const routeAs = (device: string, reason: 'initial' | 'reroute' = 'initial') =>
      app.inject({ method: 'POST', url: '/route', headers: { ...auth('acct-a'), ...phone(device) }, payload: { origin, destination_coords: destination, truck_profile_id: profile.id, departure_time: DEPARTURE, reason } });

    // Day 1: a, b, c and the test phone see pins (each phone once per listing per day, however often it pans).
    for (const d of ['phone-a', 'phone-b', 'phone-c', 'phone-test']) for (let i = 0; i < 3; i++) await pins(app, 'PORT_MOVE', d);
    await app.inject({ url: '/sponsored/listings/lst-CONTAINER_YARD?context=PORT_MOVE', headers: phone('phone-a') });
    await app.inject({ url: '/sponsored/listings/lst-CONTAINER_YARD?context=PORT_MOVE', headers: phone('phone-a') }); // deduped
    await app.inject({ method: 'POST', url: '/sponsored/listings/lst-CONTAINER_YARD/inquiries', headers: phone('phone-a'), payload: { kind: 'CALL', context: 'PORT_MOVE', ...parked } });
    await app.inject({ method: 'POST', url: '/sponsored/listings/lst-CONTAINER_YARD/inquiries', headers: phone('phone-test'), payload: { kind: 'CALL', context: 'PORT_MOVE', ...parked } });
    await routeAs('phone-a');
    await routeAs('phone-a', 'reroute');
    await routeAs('phone-b');
    // Day 2: a and d come back.
    t += 86_400_000;
    await pins(app, 'PORT_MOVE', 'phone-a');
    await pins(app, 'PORT_MOVE', 'phone-d');
    await app.inject({ method: 'POST', url: '/sponsored/listings/lst-CHASSIS_PROVIDER/inquiries', headers: phone('phone-d'), payload: { kind: 'DIRECTIONS', context: 'PORT_MOVE', ...parked } });
    await search(app, 'kind=YARD&context=PORT_MOVE', 'phone-d');
    await routeAs('phone-d');
    // Day 3: c comes back; b only uses ops-free driver endpoints.
    t += 86_400_000;
    await app.inject({ url: '/ports', headers: phone('phone-c') });
    await routeAs('phone-c');
    return { app, ctx };
  }

  it('the advertiser dashboard reconciles with the raw event log, per listing, per day and in total', async () => {
    const { app } = await simulate();
    const dash = AdvertiserDashboardSchema.parse((await app.inject({ url: '/advertiser/dashboard?from=2026-11-01&to=2026-11-30', headers: { 'x-advertiser-id': 'adv-port' } })).json());
    const raw = (await app.inject({ url: '/advertising/events?from=2026-11-01&to=2026-11-30&advertiser_id=adv-port' })).json().events as Array<{
      listing_id: string;
      kind: string;
      billable: boolean;
      at: string;
    }>;
    const field = { IMPRESSION: 'impressions', DETAIL_VIEW: 'detail_views', CALL: 'calls', DIRECTIONS: 'directions' } as const;
    const billable = raw.filter((e) => e.billable);
    const expected = { impressions: 0, detail_views: 0, calls: 0, directions: 0 };
    for (const e of billable) expected[field[e.kind as keyof typeof field]]++;
    expect(dash.totals).toEqual(expected);
    // The concrete numbers: impressions — day 1: a, b, c × the 2 port listings (deduped across 3 pans) = 6; the test
    // phone isn't billable; day 2: a is still inside its 24 h window (0), d sees the 2 pins (2), and d's yard search
    // shows one of them again (deduped) plus another advertiser's yard (not ours). Total 8.
    expect(dash.totals).toEqual({ impressions: 8, detail_views: 1, calls: 1, directions: 1 });
    for (const l of dash.listings) {
      const own = billable.filter((e) => e.listing_id === l.listing_id);
      const sum = { impressions: 0, detail_views: 0, calls: 0, directions: 0 };
      for (const e of own) sum[field[e.kind as keyof typeof field]]++;
      expect(l.totals, l.listing_id).toEqual(sum);
      // by_day adds up to the listing total, day by day against the raw rows.
      const byDay = { impressions: 0, detail_views: 0, calls: 0, directions: 0 };
      for (const d of l.by_day) {
        const rawDay = own.filter((e) => e.at.startsWith(d.day));
        expect(d.impressions + d.detail_views + d.calls + d.directions).toBe(rawDay.length);
        byDay.impressions += d.impressions;
        byDay.detail_views += d.detail_views;
        byDay.calls += d.calls;
        byDay.directions += d.directions;
      }
      expect(byDay).toEqual(l.totals);
    }
    // Only the advertiser's own listings.
    expect(dash.listings.map((l) => l.listing_id)).not.toContain('lst-other-yard');
    expect(dash.listings).toHaveLength(AdvertiserCategorySchema.options.length);
    // And the non-billable phone's events are in the raw log, but not in the dashboard.
    expect(raw.some((e) => !e.billable)).toBe(true);
  });

  it('the metrics summary reconciles with what happened, and says when it started measuring', async () => {
    const { app } = await simulate();
    const s = MetricsSummarySchema.parse((await app.inject({ url: '/metrics/summary?month=2026-11' })).json());
    // a, b, c, d and the test phone all used the app; a (days 1–2) and c (days 1, 3) came back.
    expect(s.metrics.monthly_active_drivers).toBe(5);
    expect(s.metrics.repeat_drivers).toBe(2);
    expect(s.metrics.repeat_usage_rate).toBe(0.4);
    // 4 routes requested; the reroute isn't a session.
    expect(s.metrics.route_sessions).toBe(4);
    const all = (await app.inject({ url: '/advertising/events?from=2026-11-01&to=2026-11-30' })).json().events as Array<{ kind: string; billable: boolean }>;
    const n = (k: string) => all.filter((e) => e.billable && e.kind === k).length;
    expect(s.metrics.sponsored_impressions).toBe(n('IMPRESSION'));
    expect(s.metrics.sponsored_detail_views).toBe(n('DETAIL_VIEW'));
    expect(s.metrics.advertiser_inquiries).toEqual({ calls: n('CALL'), directions: n('DIRECTIONS') });
    expect(s.metrics.billable_events).toBe(all.filter((e) => e.billable).length);
    expect(s.measured_since).toBe('2026-11-02T09:15:00.000Z');
    expect(s.period_complete).toBe(false); // measuring began mid-month: partial numbers, and it says so
    expect(Object.keys(s.definitions)).toEqual(expect.arrayContaining(['monthly_active_drivers', 'repeat_usage_rate', 'route_sessions', 'advertiser_inquiries']));
  });

  it('no driver-level rows: no phone, account, pseudonym or position in the dashboard, the summary or the raw event log', async () => {
    const { app, ctx } = await simulate();
    const bodies = [
      (await app.inject({ url: '/advertiser/dashboard?from=2026-11-01&to=2026-11-30', headers: { 'x-advertiser-id': 'adv-port' } })).body,
      (await app.inject({ url: '/metrics/summary?month=2026-11' })).body,
      (await app.inject({ url: '/advertising/events?from=2026-11-01&to=2026-11-30' })).body,
    ];
    const pseudonyms = DRIVER_IDS.map((d) => ctx.metrics.driverKey(d, '2026-11'));
    for (const b of bodies) {
      for (const needle of [...DRIVER_IDS, ...ACCOUNTS, ...pseudonyms]) expect(b).not.toContain(needle);
      expect(b).not.toMatch(/"(lng|lat|location|device|account|driver_key|ip)"/);
    }
    // Raw events: exactly these fields, the time rounded down to the hour.
    const events = JSON.parse(bodies[2]!).events as Array<Record<string, unknown>>;
    expect(events.length).toBeGreaterThan(0);
    for (const e of events) {
      expect(Object.keys(e).sort()).toEqual(['advertiser_id', 'at', 'billable', 'context', 'kind', 'listing_id']);
      expect(String(e.at)).toMatch(/T\d{2}:00:00\.000Z$/);
    }
    // The dashboard: aggregates per listing and day only.
    const dash = JSON.parse(bodies[0]!) as { listings: Array<Record<string, unknown>> };
    for (const l of dash.listings) expect(Object.keys(l).sort()).toEqual(['business_name', 'by_day', 'category', 'listing_id', 'state', 'totals']);
  });

  it('an advertiser sees only their own numbers; another advertiser id, or none, gets nothing', async () => {
    const { app } = await simulate();
    const other = AdvertiserDashboardSchema.parse((await app.inject({ url: '/advertiser/dashboard?from=2026-11-01&to=2026-11-30', headers: { 'x-advertiser-id': 'adv-other' } })).json());
    expect(other.listings.map((l) => l.listing_id)).toEqual(['lst-other-yard']);
    expect((await app.inject({ url: '/advertiser/dashboard' })).statusCode).toBe(401);
    expect((await app.inject({ url: '/advertiser/dashboard', headers: { 'x-advertiser-id': 'adv-nobody' } })).statusCode).toBe(401);
    const page = await app.inject({ url: '/advertiser' });
    expect(page.headers['content-type']).toMatch(/text\/html/);
    expect(page.body).toMatch(/totals only/);
  });

  it('pilot / prod: the dashboard fails closed (no advertiser sign-in yet), ops endpoints need the ops token, and the pseudonym key is required', async () => {
    const { app } = testApp({ config: { auth: { mode: 'token' } } });
    expect((await app.inject({ url: '/advertiser/dashboard', headers: { 'x-advertiser-id': 'adv-1' } })).statusCode).toBe(501);
    const pilot = testApp({ config: { environment: 'pilot' } as never, env: { OPS_TOKEN: 'secret' } });
    expect((await pilot.app.inject({ url: '/metrics/summary' })).statusCode).toBe(401);
    expect((await pilot.app.inject({ url: '/advertising/events?from=2026-11-01&to=2026-11-02' })).statusCode).toBe(401);
    for (const env of ['pilot', 'prod'] as const) expect(missingRequiredEnv(loadConfig(env, PROD_BUDGET, {}), {})).toContain('METRICS_PSEUDONYM_KEY');
  });

  it('honesty: the free model is not described as self-sustaining until the go-live gate assesses it', async () => {
    const { app } = testApp();
    const s = MetricsSummarySchema.parse((await app.inject({ url: '/metrics/summary?month=2026-11' })).json());
    expect(s.free_model).toEqual({ assessed: false, message: FREE_MODEL_NOT_ASSESSED });
    expect(s.free_model.message).toMatch(/is not described, internally or externally, as self-sustaining/);
    const assessed = testApp({ config: { metrics: { freeModelAssessment: { assessedAt: '2027-03-01', summary: 'Covers hosting at current usage', evidenceRef: 'docs/GO_LIVE.md#free-model' } } } });
    const s2 = MetricsSummarySchema.parse((await assessed.app.inject({ url: '/metrics/summary?month=2026-11' })).json());
    expect(s2.free_model.assessed).toBe(true);
  });

  it('maintenance deletes pseudonymous activity past retention', async () => {
    const { app, ctx } = await simulate();
    ctx.now = () => new Date(Date.parse('2026-11-05T00:00:00Z') + ctx.config.metrics.activityRetentionDays * 86_400_000);
    const r = (await app.inject({ method: 'POST', url: '/metrics/maintenance' })).json();
    expect(r.activity_rows_deleted).toBe(7); // day 1: a b c test; day 2: a d; day 3: c
  });
});

describe('Phase 12: config sanity', () => {
  it('every context maps to at least one category, and every directory kind can show at least one category', () => {
    const c = loadConfig('test', {}, {}).sponsored;
    for (const ctx of DriverContextSchema.options) expect(c.contextCategories[ctx as DriverContext].length).toBeGreaterThan(0);
    for (const [kind, contexts] of Object.entries(c.directoryContexts)) {
      const cats = contexts.flatMap((x) => c.contextCategories[x]);
      expect(cats.some((cat) => CATEGORY_SERVICES[cat].includes(kind as never)), kind).toBe(true);
    }
  });
});

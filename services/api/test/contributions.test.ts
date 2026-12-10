import {
  ContributionSchema,
  DestinationPreviewSchema,
  NOT_VERIFIED_NAVIGATING_TO_ADDRESS,
  PublicContributionSchema,
  RouteResponseSchema,
  type Contribution,
  type Facility,
  type LngLat,
  type PhotoContributionCreate,
} from '@drayvision/shared';
import type { FastifyInstance } from 'fastify';
import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../config/index.js';
import type { AppContext } from '../src/context.js';
import { MemoryImageStore } from '../src/contributions/images.js';
import { MemoryRepository } from '../src/db/repo.js';
import { decayEntrance, isDecayed, withPrimary } from '../src/contributions/model.js';
import { createDetector, FixtureDetector, PhotoPipeline, readExifFacts, type RedactionRegion } from '../src/contributions/pipeline.js';
import { ContributionService } from '../src/contributions/service.js';
import { MemoryContributionStore } from '../src/contributions/store.js';
import { NoPhotoZones } from '../src/contributions/zones.js';
import { mockRouting } from '../src/providers/mock.js';
import { DEPARTURE, PROD_BUDGET, auth, createProfile, facility, noEntranceFacility, origin, testApp } from './helpers.js';

/**
 * Phase 10 acceptance: driver-contributed facility intelligence & moderation.
 *  1. Upload: faces / plates are blurred and metadata is stripped (and the original deleted).
 *  2. Entrance state machine: UNVERIFIED → DRIVER_VERIFIED → NEEDS_REVIEW → decayed.
 *  3. A prohibited-location upload is refused in the flow.
 *  4. A verified entrance contribution appears in the Phase 9 preview and becomes the navigation target.
 *  5. Condition reports expire automatically.
 */

const OPS = { 'x-ops-token': 'test' };
const PIN: LngLat = { lng: -74.1512, lat: 40.6912 };
const ADDRESS: LngLat = { lng: -74.15, lat: 40.69 };

/** fac-3: only an UNVERIFIED entrance; navigation goes to the address point. */
const warehouse: Facility = {
  ...facility,
  id: 'fac-3',
  name: 'Harbor Logistics Warehouse',
  kind: 'WAREHOUSE',
  street_address: '200 Port St, Newark, NJ',
  address_location: ADDRESS,
  truck_entrances: [
    { id: 'fac-3-dock-road', coords: { lng: -74.151, lat: 40.6905 }, street: 'Dock Rd', is_primary: true, verified_by: null, verified_at: null, source: 'UNVERIFIED', notes: null, last_confirmed_at: null, review: null, contribution_id: null, decayed_at: null },
  ],
  verification_state: 'UNVERIFIED',
};
/** Inside the fixture no-photo zone (test/fixtures/no-photo-zones.json: -74.2, 40.6, r 1.5 km). */
const ZONE_POINT: LngLat = { lng: -74.2005, lat: 40.6005 };
const zoned: Facility = {
  ...facility,
  id: 'fac-zone',
  name: 'Fixture Naval Annex Gate',
  truck_entrances: [{ ...facility.truck_entrances[0]!, id: 'fac-zone-gate', coords: ZONE_POINT }],
};
const FACILITIES = [facility, noEntranceFacility, warehouse, zoned];

// ---- synthetic photo: a "face", a "plate" and an undetected control patch, all high-detail ----
const W = 800;
const H = 600;
const FACE = { left: 100, top: 120, width: 180, height: 180 };
const PLATE = { left: 430, top: 420, width: 240, height: 80 };
const CONTROL = { left: 560, top: 80, width: 160, height: 160 };
const inBox = (x: number, y: number, b: typeof FACE) => x >= b.left && x < b.left + b.width && y >= b.top && y < b.top + b.height;

async function syntheticPhoto(exif = true): Promise<Buffer> {
  const raw = Buffer.alloc(W * H * 3);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const detailed = inBox(x, y, FACE) || inBox(x, y, PLATE) || inBox(x, y, CONTROL);
      const v = detailed ? ((Math.floor(x / 4) + Math.floor(y / 4)) % 2 === 0 ? 20 : 235) : 110 + Math.round((x / W) * 30);
      raw[(y * W + x) * 3] = v;
      raw[(y * W + x) * 3 + 1] = v;
      raw[(y * W + x) * 3 + 2] = v;
    }
  }
  let img = sharp(raw, { raw: { width: W, height: H, channels: 3 } });
  if (exif) {
    img = img.withExif({
      IFD0: { Make: 'TestCam', Model: 'Plate-Reader 9000', Orientation: '1' },
      IFD2: { DateTimeOriginal: '2026:11:02 08:15:00', OffsetTimeOriginal: '-05:00' },
      // 40° 41' 28" N, 74° 9' 4" W (40.69111, -74.15111): about 12 m from PIN.
      IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '40/1 41/1 28/1', GPSLongitudeRef: 'W', GPSLongitude: '74/1 9/1 4/1' },
    });
  }
  return img.jpeg({ quality: 95 }).toBuffer();
}

const regionsDetector = () =>
  new FixtureDetector((): RedactionRegion[] => [
    { kind: 'FACE', ...FACE, score: 0.98 },
    { kind: 'PLATE', ...PLATE, score: 0.95 },
  ]);

/** Luminance standard deviation inside a box, from the extracted pixels (sharp's stats() ignores extract()). */
async function stdev(img: Buffer, box: typeof FACE): Promise<number> {
  const px = await sharp(img).extract(box).greyscale().raw().toBuffer();
  const mean = px.reduce((a, b) => a + b, 0) / px.length;
  return Math.sqrt(px.reduce((a, b) => a + (b - mean) ** 2, 0) / px.length);
}

function app(opts: Parameters<typeof testApp>[0] = {}) {
  return testApp({ facilities: FACILITIES, detector: regionsDetector(), ...opts });
}

/** Move the test clock (ContributionService reads ctx.now). */
function clock(ctx: AppContext): { advanceDays: (d: number) => void } {
  const base = ctx.now;
  let offset = 0;
  ctx.now = () => new Date(base().getTime() + offset);
  return { advanceDays: (d) => (offset += d * 86_400_000) };
}

const photoBody = async (over: Partial<PhotoContributionCreate> = {}): Promise<PhotoContributionCreate> => ({
  facility_id: 'fac-3',
  labels: ['TRUCK_ENTRANCE'],
  pin: PIN,
  entrance_street: 'Port St',
  captured_at: null,
  image_base64: (await syntheticPhoto()).toString('base64'),
  vehicle_state: 'PARKED',
  ...over,
});

async function upload(a: FastifyInstance, account: string, over: Partial<PhotoContributionCreate> = {}) {
  return a.inject({ method: 'POST', url: '/contributions/photos', headers: auth(account), payload: await photoBody(over) });
}

async function establish(a: FastifyInstance, account: string) {
  const res = await a.inject({ method: 'POST', url: `/moderation/contributors/${account}`, headers: OPS, payload: { state: 'ESTABLISHED', moderator: 'mod-1', reason: 'Known pilot driver' } });
  expect(res.statusCode).toBe(200);
}

const validate = (a: FastifyInstance, account: string, id: string, verdict: string) =>
  a.inject({ method: 'POST', url: `/contributions/${id}/validations`, headers: auth(account), payload: { verdict, vehicle_state: 'PARKED' } });

const preview = async (a: FastifyInstance, id: string) => DestinationPreviewSchema.parse((await a.inject({ method: 'GET', url: `/facilities/${id}/preview` })).json());
const facilityOf = async (a: FastifyInstance, id: string): Promise<Facility> => (await a.inject({ method: 'GET', url: `/facilities/${id}` })).json();

describe('Phase 10 · 1. the upload pipeline blurs faces and plates and strips metadata', () => {
  it('detected faces / plates are pixelated + blurred, the rest is untouched, no metadata survives, the original is deleted', async () => {
    const { app: a, ctx } = app();
    const original = await syntheticPhoto();
    // The fixture really carries what we must strip.
    const before = await sharp(original).metadata();
    expect(before.exif).toBeDefined();
    expect(readExifFacts(before.exif).gps).not.toBeNull();

    const res = await a.inject({ method: 'POST', url: '/contributions/photos', headers: auth('drv-a'), payload: { ...(await photoBody()), image_base64: original.toString('base64') } });
    expect(res.statusCode).toBe(201);
    const c = ContributionSchema.parse(res.json());
    expect(c.status).toBe('PENDING_MODERATION'); // NEW account: nothing public on upload
    expect(c.photo!.redaction).toMatchObject({ detector: 'fixture', faces: 1, plates: 1 });
    // EXIF facts were used for validation: capture time (with its UTC offset) and distance to the pin.
    expect(c.captured_at).toBe('2026-11-02T13:15:00.000Z');
    expect(c.photo!.checks).toMatchObject({ captured_at_source: 'EXIF', exif_gps_present: true, flags: [] });
    expect(c.photo!.checks.exif_distance_m).toBeLessThan(50);
    // …but the raw EXIF location is not kept anywhere in the record.
    expect(JSON.stringify(c)).not.toMatch(/40\.69111|74\.15111|GPSLatitude|TestCam/);

    // The contributor can see their processed copy; it's what everyone will see once approved.
    const own = await a.inject({ method: 'GET', url: c.photo!.image_path, headers: auth('drv-a') });
    expect(own.statusCode).toBe(200);
    expect(own.headers['cache-control']).toBe('no-store');
    const out = own.rawPayload;

    // Metadata stripped: no EXIF / XMP / IPTC / ICC, no camera strings, no EXIF APP1 marker.
    const meta = await sharp(out).metadata();
    expect(meta.exif).toBeUndefined();
    expect(meta.xmp).toBeUndefined();
    expect(meta.iptc).toBeUndefined();
    expect(meta.icc).toBeUndefined();
    expect(out.includes(Buffer.from('Exif\0\0'))).toBe(false);
    expect(out.includes(Buffer.from('TestCam'))).toBe(false);
    expect(out.includes(Buffer.from('Plate-Reader'))).toBe(false);
    expect([meta.width, meta.height]).toEqual([W, H]);

    // Faces and plates blurred: their detail is gone…
    for (const box of [FACE, PLATE]) {
      const [was, now] = [await stdev(original, box), await stdev(out, box)];
      expect(was).toBeGreaterThan(80);
      expect(now).toBeLessThan(was * 0.1);
    }
    // …while an undetected patch of the same pattern keeps its detail (the image isn't just smeared).
    expect(await stdev(out, CONTROL)).toBeGreaterThan((await stdev(original, CONTROL)) * 0.6);

    // The unblurred original was deleted right after processing (no documented moderation need).
    expect(c.photo!.original).toMatchObject({ retained: false, delete_by: null });
    expect(c.photo!.original.deleted_at).not.toBeNull();
    const images = (ctx.contributions as unknown as { d: { images: MemoryImageStore } }).d.images;
    expect(await images.keys('originals/')).toEqual([]);
    expect(await images.keys('public/')).toEqual([`public/${c.id}.jpg`]);

    // Nothing public on upload: no one else can fetch it yet.
    expect((await a.inject({ method: 'GET', url: c.photo!.image_path })).statusCode).toBe(404);
    expect((await a.inject({ method: 'GET', url: c.photo!.image_path, headers: auth('drv-b') })).statusCode).toBe(404);
    const preview3 = await preview(a, 'fac-3');
    expect(preview3.driver_photos).toMatchObject({ status: 'NONE_YET', photos: [] });
  });

  it('applies the EXIF orientation before blurring, so the boxes land on the right pixels', async () => {
    // A landscape photo stored on its side (Orientation 6 = rotate 90° clockwise to view).
    const upright = await syntheticPhoto(false);
    const sideways = await sharp(upright).rotate(-90).withMetadata({ orientation: 6 }).jpeg({ quality: 95 }).toBuffer();
    expect((await sharp(sideways).metadata()).width).toBe(H);
    const pipeline = new PhotoPipeline(loadConfig('test').contributions.photo, regionsDetector());
    const p = await pipeline.process(sideways);
    expect([p.publicCopy.width, p.publicCopy.height]).toEqual([W, H]);
    expect(await stdev(p.publicCopy.bytes, FACE)).toBeLessThan(10);
    expect(await stdev(p.publicCopy.bytes, CONTROL)).toBeGreaterThan(60);
  });

  it('fails closed: with no face / plate detector configured, photos are refused and nothing is stored', async () => {
    const { app: a, ctx } = app({ detector: null });
    const res = await upload(a, 'drv-a');
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ error: 'PHOTO_REDACTION_UNAVAILABLE' });
    expect(await ctx.contributions.mine('drv-a')).toEqual([]);
    // Notes and condition reports still work.
    const note = await a.inject({ method: 'POST', url: '/contributions/notes', headers: auth('drv-a'), payload: { facility_id: 'fac-3', check_in_procedure: 'Window 2, show BOL', vehicle_state: 'PARKED' } });
    expect(note.statusCode).toBe(201);
    // Every real environment ships with 'none'; the fixture detector is refused outside tests.
    for (const env of ['dev', 'pilot', 'prod'] as const) expect(loadConfig(env, env === 'prod' ? PROD_BUDGET : {}).contributions.redaction.detector).toBe('none');
    expect(() => createDetector('fixture', 'dev')).toThrow(/tests only/);
    expect(createDetector('none', 'prod')).toBeNull();
  });

  it('keeps an original only for a documented moderation need, and purges it on its deletion date (logged)', async () => {
    expect(() => loadConfig('test', { contributions: { originals: { retain: true, reason: null } } })).toThrow(/documented moderation reason/);
    const { app: a, ctx } = app({ config: { contributions: { originals: { retain: true, reason: 'Pilot: second look at redaction misses', maxDays: 7 } } } });
    const t = clock(ctx);
    const c = ContributionSchema.parse((await upload(a, 'drv-a')).json());
    expect(c.photo!.original).toMatchObject({ retained: true, deleted_at: null });
    const images = (ctx.contributions as unknown as { d: { images: MemoryImageStore } }).d.images;
    expect(await images.keys('originals/')).toEqual([`originals/${c.id}`]);
    t.advanceDays(6);
    expect((await (await a.inject({ method: 'POST', url: '/moderation/maintenance', headers: OPS })).json()).originals_deleted).toEqual([]);
    t.advanceDays(1.01);
    const report = (await a.inject({ method: 'POST', url: '/moderation/maintenance', headers: OPS })).json();
    expect(report.originals_deleted).toEqual([{ contribution_id: c.id, delete_by: c.photo!.original.delete_by }]);
    expect(await images.keys('originals/')).toEqual([]);
    const log = (await a.inject({ method: 'GET', url: `/moderation/log?subject_id=${c.id}`, headers: OPS })).json().entries;
    expect(log.map((e: { action: string }) => e.action)).toContain('ORIGINAL_DELETED');
  });

  it('refuses what it cannot safely process, and anything while moving', async () => {
    const { app: a } = app();
    const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
    expect((await upload(a, 'drv-a', { image_base64: gif.toString('base64') })).json()).toMatchObject({ error: 'UNSUPPORTED_IMAGE' });
    expect((await upload(a, 'drv-a', { image_base64: Buffer.from('not an image at all').toString('base64') })).json()).toMatchObject({ error: 'UNSUPPORTED_IMAGE' });
    const moving = await a.inject({ method: 'POST', url: '/contributions/photos', headers: auth('drv-a'), payload: { ...(await photoBody()), vehicle_state: 'MOVING' } });
    expect(moving.statusCode).toBe(409);
    expect(moving.json()).toMatchObject({ error: 'NOT_PARKED' });
    // A TRUCK_ENTRANCE photo needs its pin; OTHER needs a note.
    expect((await upload(a, 'drv-a', { pin: null })).statusCode).toBe(400);
    expect((await upload(a, 'drv-a', { labels: ['OTHER'], pin: null, entrance_street: null })).statusCode).toBe(400);
  });
});

describe('Phase 10 · 2. entrance state machine: UNVERIFIED → DRIVER_VERIFIED → NEEDS_REVIEW → decayed', () => {
  it('walks one driver entrance through every state, with the navigation target following it', async () => {
    const { app: a, ctx } = app();
    const t = clock(ctx);
    for (const acct of ['drv-a', 'drv-b', 'drv-d']) await establish(a, acct);

    // UNVERIFIED: an established driver's pin opens for confirmation; navigation still goes to the address.
    const c = ContributionSchema.parse((await upload(a, 'drv-a')).json());
    expect(c.status).toBe('OPEN_FOR_VALIDATION');
    expect((await preview(a, 'fac-3')).target).toMatchObject({ kind: 'ADDRESS_POINT', message: NOT_VERIFIED_NAVIGATING_TO_ADDRESS });
    expect((await facilityOf(a, 'fac-3')).truck_entrances.map((e) => e.id)).toEqual(['fac-3-dock-road']);

    // Only independent, established drivers count.
    expect((await validate(a, 'drv-a', c.id, 'ENTRANCE_CORRECT')).json()).toMatchObject({ error: 'VALIDATION_NOT_ALLOWED' });
    expect((await validate(a, 'drv-new', c.id, 'ENTRANCE_CORRECT')).json()).toMatchObject({ error: 'CONTRIBUTOR_NOT_ESTABLISHED' });
    expect((await validate(a, 'drv-b', c.id, 'ENTRANCE_CORRECT')).json()).toMatchObject({ status: 'OPEN_FOR_VALIDATION', confirmations: 1 });
    expect((await validate(a, 'drv-b', c.id, 'ENTRANCE_CORRECT')).json()).toMatchObject({ error: 'VALIDATION_NOT_ALLOWED' });

    // DRIVER_VERIFIED after 2 independent confirmations: it becomes the primary entrance and the target.
    const verified = (await validate(a, 'drv-d', c.id, 'ENTRANCE_CORRECT')).json();
    expect(verified).toMatchObject({ status: 'APPROVED', confirmations: 2 });
    // The confirming driver gets the public view only: never the contributor's account or the moderation record.
    expect(Object.keys(verified).sort()).toEqual(Object.keys(PublicContributionSchema.shape).sort());
    expect(JSON.stringify(verified)).not.toContain('drv-a');
    expect((await a.inject({ method: 'GET', url: `/moderation/contributions/${c.id}`, headers: OPS })).json()).toMatchObject({ contribution: { verified_via: 'DRIVER_CONFIRMATIONS' } });
    let f = await facilityOf(a, 'fac-3');
    const entrance = f.truck_entrances.find((e) => e.contribution_id === c.id)!;
    expect(entrance).toMatchObject({ source: 'DRIVER_VERIFIED', is_primary: true, coords: PIN, street: 'Port St', review: null });
    expect((await preview(a, 'fac-3')).target).toMatchObject({ kind: 'VERIFIED_ENTRANCE', coords: PIN, entrance_id: entrance.id });

    // NEEDS_REVIEW: ONE "moved / closed" report — even from a brand-new account — flags it at once.
    const report = await upload(a, 'drv-e', { labels: ['ENTRANCE_MOVED_CLOSED'], pin: null, entrance_street: null });
    expect(report.statusCode).toBe(201);
    const reportC = ContributionSchema.parse(report.json());
    expect(reportC).toMatchObject({ status: 'PENDING_MODERATION', photo: { reported_entrance_id: entrance.id } });
    f = await facilityOf(a, 'fac-3');
    expect(f.truck_entrances.find((e) => e.id === entrance.id)!.review).toMatchObject({ state: 'NEEDS_REVIEW', reason: 'REPORTED_MOVED_OR_CLOSED' });
    let p = await preview(a, 'fac-3');
    // Not a navigation target while disputed — and Know Before You Go shows the dispute.
    expect(p.target.kind).toBe('ADDRESS_POINT');
    expect(p.entrance_disputes).toEqual([expect.objectContaining({ entrance_id: entrance.id, reason: 'REPORTED_MOVED_OR_CLOSED' })]);
    expect(p.entrance_disputes[0]!.message).toMatch(/moved or closed.*isn’t used for navigation/);
    expect(p.conditions.reports).toContainEqual(expect.objectContaining({ kind: 'ENTRANCE_CHANGE', validation: 'DISPUTED' }));
    // Disputes are first in the moderation queue.
    const queue = (await a.inject({ method: 'GET', url: '/moderation/queue', headers: OPS })).json();
    expect(queue.items[0]).toMatchObject({ priority: 'ENTRANCE_DISPUTE', facility_id: 'fac-3', entrance: { id: entrance.id } });

    // A reviewer upholds the entrance: the report is rejected (its reason shown to the reporter), the target is back.
    const uphold = await a.inject({ method: 'POST', url: `/moderation/entrances/fac-3/${entrance.id}/decision`, headers: OPS, payload: { decision: 'UPHOLD', moderator: 'mod-1', reason: 'Gate checked on site: open as usual' } });
    expect(uphold.statusCode).toBe(200);
    p = await preview(a, 'fac-3');
    expect(p.target).toMatchObject({ kind: 'VERIFIED_ENTRANCE', entrance_id: entrance.id });
    expect(p.entrance_disputes).toEqual([]);
    const mineE = (await a.inject({ method: 'GET', url: '/contributions/mine', headers: auth('drv-e') })).json().contributions as Contribution[];
    expect(mineE[0]).toMatchObject({ status: 'REJECTED', feedback: 'Not approved: Gate checked on site: open as usual' });
    const log = (await a.inject({ method: 'GET', url: '/moderation/log?facility_id=fac-3', headers: OPS })).json().entries.map((e: { action: string }) => e.action);
    expect(log).toEqual(expect.arrayContaining(['ENTRANCE_VERIFIED', 'ENTRANCE_UPHOLD', 'CONTRIBUTION_REJECT']));

    // A confirmation resets the decay clock…
    t.advanceDays(200);
    expect((await validate(a, 'drv-b', c.id, 'ENTRANCE_CORRECT')).statusCode).toBe(201);
    t.advanceDays(300);
    expect((await (await a.inject({ method: 'POST', url: '/moderation/maintenance', headers: OPS })).json()).decayed_entrances).toEqual([]);
    expect((await preview(a, 'fac-3')).target.kind).toBe('VERIFIED_ENTRANCE');

    // …decayed: 12 months with no confirmation → UNVERIFIED, off navigation, its pin open for re-confirmation.
    t.advanceDays(66);
    const report2 = (await a.inject({ method: 'POST', url: '/moderation/maintenance', headers: OPS })).json();
    expect(report2.decayed_entrances).toEqual([expect.objectContaining({ facility_id: 'fac-3', entrance_id: entrance.id })]);
    f = await facilityOf(a, 'fac-3');
    expect(f.truck_entrances.find((e) => e.id === entrance.id)).toMatchObject({ source: 'UNVERIFIED', decayed_at: expect.any(String) });
    expect((await preview(a, 'fac-3')).target.kind).toBe('ADDRESS_POINT');
    expect((await a.inject({ method: 'GET', url: '/contributions/mine', headers: auth('drv-a') })).json().contributions[0]).toMatchObject({ status: 'OPEN_FOR_VALIDATION', confirmations: 0 });

    // Fresh confirmations re-verify the same entrance.
    await validate(a, 'drv-b', c.id, 'ENTRANCE_CORRECT');
    await validate(a, 'drv-d', c.id, 'ENTRANCE_CORRECT');
    f = await facilityOf(a, 'fac-3');
    expect(f.truck_entrances.find((e) => e.id === entrance.id)).toMatchObject({ source: 'DRIVER_VERIFIED', decayed_at: null });
    expect((await preview(a, 'fac-3')).target).toMatchObject({ kind: 'VERIFIED_ENTRANCE', entrance_id: entrance.id });
  });

  it('"entrance wrong" on a verified entrance puts it under review; retiring removes it for good', async () => {
    const { app: a } = app();
    for (const acct of ['drv-a', 'drv-b']) await establish(a, acct);
    const c = ContributionSchema.parse((await upload(a, 'drv-a')).json());
    await a.inject({ method: 'POST', url: `/moderation/contributions/${c.id}/decision`, headers: OPS, payload: { decision: 'APPROVE', moderator: 'mod-1', reason: 'Matches the aerial view' } });
    const entranceId = `drv-${c.id}`;
    const wrong = await a.inject({ method: 'POST', url: `/facilities/fac-3/entrances/${entranceId}/validations`, headers: auth('drv-b'), payload: { verdict: 'ENTRANCE_WRONG', vehicle_state: 'PARKED' } });
    expect(wrong.statusCode).toBe(201);
    expect((await facilityOf(a, 'fac-3')).truck_entrances.find((e) => e.id === entranceId)!.review).toMatchObject({ reason: 'REPORTED_WRONG' });
    expect((await preview(a, 'fac-3')).target.kind).toBe('ADDRESS_POINT');
    const retire = await a.inject({ method: 'POST', url: `/moderation/entrances/fac-3/${entranceId}/decision`, headers: OPS, payload: { decision: 'RETIRE', moderator: 'mod-2', reason: 'Gate moved to Port St east' } });
    expect(retire.statusCode).toBe(200);
    const f = await facilityOf(a, 'fac-3');
    expect(f.truck_entrances.map((e) => e.id)).toEqual(['fac-3-dock-road']);
    expect(f.truck_entrances[0]!.is_primary).toBe(true);
    expect((await a.inject({ method: 'GET', url: '/contributions/mine', headers: auth('drv-a') })).json().contributions[0]).toMatchObject({ status: 'RETIRED', feedback: 'Retired: Gate moved to Port St east' });
  });

  it('decay and primary rules (pure)', () => {
    const now = new Date('2027-12-06T00:00:00Z');
    const e = { ...warehouse.truck_entrances[0]!, id: 'x', source: 'DRIVER_VERIFIED' as const, verified_by: 'mod', verified_at: '2026-12-01T00:00:00.000Z', is_primary: false };
    expect(isDecayed(e, now, 365)).toBe(true);
    expect(isDecayed({ ...e, last_confirmed_at: '2027-06-01T00:00:00.000Z' }, now, 365)).toBe(false);
    // Directory entrances follow the directory's own verification, not driver decay.
    expect(isDecayed({ ...e, source: 'OFFICIAL' }, now, 365)).toBe(false);
    expect(decayEntrance(e, now)).toMatchObject({ source: 'UNVERIFIED', decayed_at: now.toISOString() });
    const unverifiedPrimary = { ...warehouse.truck_entrances[0]! };
    expect(withPrimary([unverifiedPrimary, e], 'x').find((x) => x.is_primary)!.id).toBe('x');
    const officialPrimary = { ...facility.truck_entrances[0]! };
    expect(withPrimary([officialPrimary, e], 'x').find((x) => x.is_primary)!.id).toBe(officialPrimary.id);
  });
});

describe('Phase 10 · 3. photography-prohibited locations are refused in the flow', () => {
  it('the photo policy says no (and why) before the camera opens, and the upload is refused at every check', async () => {
    const { app: a, ctx } = app();
    const policy = (await a.inject({ method: 'GET', url: '/contributions/photo-policy?facility_id=fac-zone' })).json();
    expect(policy).toMatchObject({ allowed: false, zone: { id: 'zone-test-base', name: 'Fixture Naval Station' } });
    expect(policy.message).toMatch(/Photos aren’t allowed here: Fixture Naval Station\. Photography of this installation is prohibited/);
    // The device's own location counts too.
    expect((await a.inject({ method: 'GET', url: `/contributions/photo-policy?lng=${ZONE_POINT.lng}&lat=${ZONE_POINT.lat}` })).json().allowed).toBe(false);
    expect((await a.inject({ method: 'GET', url: '/contributions/photo-policy?facility_id=fac-3' })).json()).toMatchObject({ allowed: true, zone: null });

    const refused = async (res: Awaited<ReturnType<typeof upload>>) => {
      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ error: 'PHOTO_PROHIBITED_LOCATION' });
      expect(res.json().message).toMatch(/Fixture Naval Station/);
    };
    await refused(await upload(a, 'drv-a', { facility_id: 'fac-zone', pin: null, entrance_street: null, labels: ['SECURITY_GATE'] })); // the facility
    await refused(await upload(a, 'drv-a', { pin: ZONE_POINT })); // the pin
    await refused(await upload(a, 'drv-a', { taken_at: ZONE_POINT })); // where the device was
    // The EXIF location: a photo taken inside the zone, uploaded for an ordinary facility.
    const inZone = await sharp(await syntheticPhoto(false))
      .withExif({ IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '40/1 36/1 180/100', GPSLongitudeRef: 'W', GPSLongitude: '74/1 12/1 180/100' } })
      .jpeg()
      .toBuffer();
    await refused(await upload(a, 'drv-a', { image_base64: inZone.toString('base64') }));
    // Nothing from any refused upload was kept.
    expect(await ctx.contributions.mine('drv-a')).toEqual([]);
    const images = (ctx.contributions as unknown as { d: { images: MemoryImageStore } }).d.images;
    expect(await images.keys('')).toEqual([]);
    // The zone list is public, and every entry names its source.
    const zones = (await a.inject({ method: 'GET', url: '/contributions/no-photo-zones' })).json();
    expect(zones.zones[0]).toMatchObject({ id: 'zone-test-base', source: 'Test fixture' });
    // Production ships the list empty until sourced entries exist.
    expect(NoPhotoZones.load(loadConfig('pilot').contributions.noPhotoZoneFiles).zones).toEqual([]);
  });
});

describe('Phase 10 · 4. a verified entrance contribution appears in the preview and becomes the navigation target', () => {
  it('a facility with no entrance and no address: one moderator approval makes the pin the target and the route goes there', async () => {
    const route = vi.fn(mockRouting.route);
    const { app: a } = app({ providers: { routing: { ...mockRouting, route } } });
    const profile = await createProfile(a);
    const plan = () => a.inject({ method: 'POST', url: '/route', headers: auth(), payload: { origin, destination_facility_id: noEntranceFacility.id, truck_profile_id: profile.id, departure_time: DEPARTURE } });
    expect((await plan()).statusCode).toBe(422);

    const c = ContributionSchema.parse((await upload(a, 'drv-new', { facility_id: noEntranceFacility.id, entrance_street: 'Unmapped Rd' })).json());
    expect(c.status).toBe('PENDING_MODERATION');
    const approved = await a.inject({ method: 'POST', url: `/moderation/contributions/${c.id}/decision`, headers: OPS, payload: { decision: 'APPROVE', moderator: 'mod-1', reason: 'Gate visible in photo and aerial', labels: ['TRUCK_ENTRANCE', 'SECURITY_GATE'] } });
    expect(approved.statusCode).toBe(200);
    expect(approved.json()).toMatchObject({ status: 'APPROVED', verified_via: 'MODERATOR', photo: { labels: ['TRUCK_ENTRANCE', 'SECURITY_GATE'] } });
    // The moderator's approval also opens the validation path for this (formerly NEW) driver.
    expect((await a.inject({ method: 'GET', url: '/contributor/me', headers: auth('drv-new') })).json().contributor).toMatchObject({ state: 'ESTABLISHED' });

    const p = await preview(a, noEntranceFacility.id);
    expect(p.target).toMatchObject({ kind: 'VERIFIED_ENTRANCE', coords: PIN, street: 'Unmapped Rd' });
    expect(p.driver_photos.status).toBe('OK');
    expect(p.driver_photos.photos[0]).toMatchObject({
      id: c.id,
      image_path: `/contributions/${c.id}/photo`,
      labels: ['TRUCK_ENTRANCE', 'SECURITY_GATE'],
      captured_at: '2026-11-02T13:15:00.000Z',
      captured_at_source: 'EXIF',
      last_confirmed_at: expect.any(String),
      verified_via: 'MODERATOR',
      status: 'VERIFIED',
      pin: PIN,
      attribution: 'Photo by a DrayVision driver',
    });
    // The approved copy is public now (blurred, metadata-free), with no account needed.
    const img = await a.inject({ method: 'GET', url: p.driver_photos.photos[0]!.image_path });
    expect(img.statusCode).toBe(200);
    expect(img.headers['content-type']).toBe('image/jpeg');
    expect((await sharp(img.rawPayload).metadata()).exif).toBeUndefined();

    const res = await plan();
    expect(res.statusCode).toBe(200);
    expect(route.mock.calls.at(-1)![0].destination).toEqual(PIN);
    expect(RouteResponseSchema.parse(res.json()).routes[0]!.destination_target).toMatchObject({ kind: 'VERIFIED_ENTRANCE', coords: PIN });
  });

  it('a moderated note joins the facility notes; a rejected one tells the driver why', async () => {
    const { app: a } = app();
    const n1 = (await a.inject({ method: 'POST', url: '/contributions/notes', headers: auth('drv-a'), payload: { facility_id: 'fac-3', hours_observed: 'Gate opens 06:00', check_in_procedure: 'Window 2, show BOL', vehicle_state: 'PARKED' } })).json();
    const n2 = (await a.inject({ method: 'POST', url: '/contributions/notes', headers: auth('drv-a'), payload: { facility_id: 'fac-3', free_text: 'call me 555-0100', vehicle_state: 'PARKED' } })).json();
    expect((await facilityOf(a, 'fac-3')).notes).toEqual([]);
    await a.inject({ method: 'POST', url: `/moderation/contributions/${n1.id}/decision`, headers: OPS, payload: { decision: 'APPROVE', moderator: 'mod-1', reason: 'Consistent with terminal site' } });
    await a.inject({ method: 'POST', url: `/moderation/contributions/${n2.id}/decision`, headers: OPS, payload: { decision: 'REJECT', moderator: 'mod-1', reason: 'Personal contact details are not allowed' } });
    expect((await facilityOf(a, 'fac-3')).notes).toEqual([expect.objectContaining({ text: 'Hours observed: Gate opens 06:00 · Check-in: Window 2, show BOL', source: 'DRIVER_VERIFIED' })]);
    const mine = (await a.inject({ method: 'GET', url: '/contributions/mine', headers: auth('drv-a') })).json().contributions as Contribution[];
    expect(mine.find((c) => c.id === n2.id)).toMatchObject({ status: 'REJECTED', feedback: 'Not approved: Personal contact details are not allowed' });
  });

  it('an operator flag is not a takedown: the photo stays until a reviewer upholds it, and both are logged', async () => {
    const { app: a } = app();
    const c = ContributionSchema.parse((await upload(a, 'drv-a', { labels: ['LOADING_DOCKS'], pin: null, entrance_street: null })).json());
    await a.inject({ method: 'POST', url: `/moderation/contributions/${c.id}/decision`, headers: OPS, payload: { decision: 'APPROVE', moderator: 'mod-1', reason: 'Clear dock photo' } });
    const flag = await a.inject({ method: 'POST', url: '/facilities/fac-3/operator-flags', payload: { organization: 'Harbor Logistics', contact: 'security@harbor.example', contribution_id: c.id, reason: 'SECURITY', details: 'Shows our badge reader layout.' } });
    expect(flag.statusCode).toBe(201);
    expect((await a.inject({ method: 'GET', url: c.photo!.image_path })).statusCode).toBe(200); // still up
    const decided = await a.inject({ method: 'POST', url: `/moderation/operator-flags/${flag.json().id}/decision`, headers: OPS, payload: { decision: 'UPHOLD', moderator: 'mod-2', reason: 'Security layout visible' } });
    expect(decided.json()).toMatchObject({ status: 'UPHELD', decision: { moderator: 'mod-2' } });
    expect((await a.inject({ method: 'GET', url: c.photo!.image_path })).statusCode).toBe(404);
    const actions = (await a.inject({ method: 'GET', url: '/moderation/log?facility_id=fac-3', headers: OPS })).json().entries.map((e: { action: string }) => e.action);
    expect(actions).toEqual(expect.arrayContaining(['OPERATOR_FLAG_UPHOLD', 'CONTRIBUTION_RETIRE']));
  });

  it('per-account limits: NEW accounts get the smaller photo allowance; suspended accounts cannot contribute', async () => {
    const { app: a } = app({ config: { contributions: { perAccountPerDay: { newAccountPhotos: 2 } } } });
    expect((await upload(a, 'drv-a', { labels: ['STAGING_AREA'], pin: null, entrance_street: null })).statusCode).toBe(201);
    expect((await upload(a, 'drv-a', { labels: ['STAGING_AREA'], pin: null, entrance_street: null })).statusCode).toBe(201);
    expect((await upload(a, 'drv-a', { labels: ['STAGING_AREA'], pin: null, entrance_street: null })).json()).toMatchObject({ error: 'RATE_LIMITED' });
    await a.inject({ method: 'POST', url: '/moderation/contributors/drv-x', headers: OPS, payload: { state: 'SUSPENDED', moderator: 'mod-1', reason: 'Repeated fake reports' } });
    expect((await a.inject({ method: 'POST', url: '/facilities/fac-3/conditions', headers: auth('drv-x'), payload: { kind: 'CONSTRUCTION', vehicle_state: 'PARKED' } })).json()).toMatchObject({ error: 'CONTRIBUTOR_SUSPENDED' });
  });

  it('rights first: with the contributor licence unverified (pilot / prod), nothing is collected or shown', async () => {
    const { app: a } = app({ config: { rights: { allowUnverified: false } } });
    const res = await upload(a, 'drv-a');
    expect(res.statusCode).toBe(451);
    expect(res.json()).toMatchObject({ error: 'RIGHTS_DENIED' });
    expect((await a.inject({ method: 'POST', url: '/facilities/fac-3/conditions', headers: auth('drv-a'), payload: { kind: 'CONSTRUCTION', vehicle_state: 'PARKED' } })).statusCode).toBe(451);
    expect((await preview(a, 'fac-3')).driver_photos).toMatchObject({ status: 'NONE_YET' });
    // And in pilot / prod real sign-in isn't built: account-scoped calls fail closed first.
    expect(loadConfig('pilot').auth.mode).toBe('token');
  });
});

describe('Phase 10 · 5. condition reports expire automatically', () => {
  it('a report shows at once (unvalidated), is confirmed by a second driver, and is gone after 72 h without any job', async () => {
    const { app: a, ctx } = app();
    const t = clock(ctx);
    const r = await a.inject({ method: 'POST', url: '/facilities/fac-3/conditions', headers: auth('drv-a'), payload: { kind: 'ENTRANCE_BLOCKED', note: 'Box truck stalled in the gate', vehicle_state: 'PARKED' } });
    expect(r.statusCode).toBe(201);
    const c = ContributionSchema.parse(r.json());
    expect(c.status).toBe('LIVE');
    expect(Date.parse(c.condition!.expires_at) - Date.parse(c.created_at)).toBe(72 * 3_600_000);

    let p = await preview(a, 'fac-3');
    expect(p.conditions.status).toBe('OK');
    expect(p.conditions.reports).toEqual([expect.objectContaining({ kind: 'ENTRANCE_BLOCKED', summary: 'Entrance blocked', validation: 'UNVALIDATED', source: 'Driver report', expires_at: c.condition!.expires_at })]);
    // The free-text note is for moderators only.
    expect(JSON.stringify(p)).not.toMatch(/Box truck stalled/);

    await a.inject({ method: 'POST', url: '/facilities/fac-3/conditions', headers: auth('drv-b'), payload: { kind: 'ENTRANCE_BLOCKED', vehicle_state: 'PARKED' } });
    p = await preview(a, 'fac-3');
    expect(p.conditions.reports[0]).toMatchObject({ kind: 'ENTRANCE_BLOCKED', validation: 'CONFIRMED', summary: 'Entrance blocked (2 drivers)' });

    t.advanceDays(3 + 1 / 86_400 + 0.001);
    p = await preview(a, 'fac-3');
    expect(p.conditions).toMatchObject({ status: 'NO_DATA', reports: [] });
    expect((await a.inject({ method: 'GET', url: '/contributions/mine', headers: auth('drv-a') })).json().contributions[0]).toMatchObject({ id: c.id, status: 'EXPIRED' });
    // Entrance pins, by contrast, are permanent until superseded (only decay or review changes them).
  });

  it('an unusual-wait report needs a duration and shows it', async () => {
    const { app: a } = app();
    expect((await a.inject({ method: 'POST', url: '/facilities/fac-3/conditions', headers: auth('drv-a'), payload: { kind: 'UNUSUAL_WAIT', vehicle_state: 'PARKED' } })).statusCode).toBe(400);
    await a.inject({ method: 'POST', url: '/facilities/fac-3/conditions', headers: auth('drv-a'), payload: { kind: 'UNUSUAL_WAIT', wait_minutes: 95, vehicle_state: 'PARKED' } });
    expect((await preview(a, 'fac-3')).conditions.reports[0]).toMatchObject({ kind: 'WAIT', summary: 'Unusual wait — about 95 min' });
  });
});

describe('Phase 10 · stores', () => {
  it('the memory moderation log is append-only', async () => {
    const store = new MemoryContributionStore();
    await store.log({ id: 'l1', at: '2026-12-06T00:00:00.000Z', actor: 'mod', action: 'X', subject: { kind: 'CONTRIBUTION', id: 'c1' }, facility_id: null, reason: 'r' });
    const [entry] = await store.logEntries();
    expect(() => {
      (entry as { reason: string }).reason = 'rewritten';
    }).toThrow();
  });

  it('builds a working service from config parts (bootstrap shape)', async () => {
    const config = loadConfig('test');
    const svc = new ContributionService({
      config,
      repo: new MemoryRepository(FACILITIES),
      store: new MemoryContributionStore(),
      images: new MemoryImageStore(),
      pipeline: new PhotoPipeline(config.contributions.photo, null),
      zones: NoPhotoZones.load(config.contributions.noPhotoZoneFiles),
      now: () => new Date(),
    });
    expect(svc.photosEnabled).toBe(false);
    expect((await svc.photoPolicy('fac-zone', null)).allowed).toBe(false);
  });
});

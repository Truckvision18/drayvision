/**
 * Phase 10 store behaviour, run against memory and (opt-in) Postgres + PostGIS so both
 * implementations stay equivalent. Set PG_IT_URL to a migrated database — `make test-pg`.
 * Every Postgres run uses fresh ids, so it never touches existing rows.
 */
import { randomUUID } from 'node:crypto';
import { ContributionSchema, navigationTarget, type Contribution, type Facility, type TruckEntrance } from '@drayvision/shared';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../config/index.js';
import { MemoryImageStore } from '../src/contributions/images.js';
import { flagEntrance, withPrimary } from '../src/contributions/model.js';
import { FixtureDetector, PhotoPipeline } from '../src/contributions/pipeline.js';
import { ContributionService } from '../src/contributions/service.js';
import { MemoryContributionStore, PgContributionStore, type ContributionStore } from '../src/contributions/store.js';
import { NoPhotoZones } from '../src/contributions/zones.js';
import { PgRepository } from '../src/db/pg.js';
import { MemoryRepository, type Repository } from '../src/db/repo.js';
import { facility as baseFacility } from './helpers.js';

const T0 = new Date('2026-12-06T12:00:00.000Z');

function contribution(id: string, over: Partial<Contribution> = {}): Contribution {
  return ContributionSchema.parse({
    id,
    account_id: 'acct-1',
    facility_id: 'fac-x',
    kind: 'CONDITION',
    status: 'LIVE',
    captured_at: T0.toISOString(),
    last_confirmed_at: null,
    verified_via: null,
    photo: null,
    note: null,
    condition: { kind: 'CONSTRUCTION', wait_minutes: null, note: null, expires_at: new Date(T0.getTime() + 3_600_000).toISOString() },
    confirmations: 0,
    disputes: 0,
    dispute_reason: null,
    moderation: [],
    feedback: null,
    round_started_at: T0.toISOString(),
    created_at: T0.toISOString(),
    updated_at: T0.toISOString(),
    ...over,
  });
}

interface Harness {
  store: ContributionStore;
  repo: Repository;
  /** A fresh facility (one unverified primary entrance, an address point) that exists in `repo`. */
  facility(): Promise<Facility>;
  /** Try to rewrite a log entry behind the store's back (must fail). */
  tamperLog?(id: string): Promise<void>;
}

function behaviour(name: string, make: () => Harness) {
  describe(`Phase 10 stores: ${name}`, () => {
    it('contributions: create / get / update / queries', async () => {
      const { store } = make();
      const acct = `acct-${randomUUID()}`;
      const fac = `fac-${randomUUID()}`;
      const a = contribution(`c-${randomUUID()}`, { account_id: acct, facility_id: fac });
      const b = contribution(`c-${randomUUID()}`, { account_id: acct, facility_id: fac, status: 'PENDING_MODERATION', kind: 'NOTE', condition: null, note: { hours_observed: 'x', check_in_procedure: null, staging_wait: null, free_text: null }, created_at: new Date(T0.getTime() + 1000).toISOString() });
      await store.create(a);
      await store.create(b);
      expect(await store.get(a.id)).toEqual(a);
      expect((await store.byAccount(acct)).map((c) => c.id)).toEqual([b.id, a.id]);
      expect((await store.byFacility(fac, ['LIVE'])).map((c) => c.id)).toEqual([a.id]);
      expect((await store.byStatus(['PENDING_MODERATION'])).map((c) => c.id)).toContain(b.id);
      expect(await store.countSince(acct, 'CONDITION', T0)).toBe(1);
      expect(await store.countSince(acct, 'NOTE', new Date(T0.getTime() + 5000))).toBe(0);
      const up = await store.update(a.id, (c) => ({ ...c, status: 'REJECTED', feedback: 'Not approved: test' }));
      expect(up.status).toBe('REJECTED');
      expect((await store.get(a.id))!.feedback).toBe('Not approved: test');
      await expect(store.update('nope', (c) => c)).rejects.toThrow(/not found/);
      // An aborted update changes nothing.
      await expect(
        store.update(b.id, () => {
          throw new Error('abort');
        }),
      ).rejects.toThrow('abort');
      expect((await store.get(b.id))!.status).toBe('PENDING_MODERATION');
    });

    it('retained originals come due on their deletion date', async () => {
      const { store } = make();
      const id = `c-${randomUUID()}`;
      const photo = {
        labels: ['STAGING_AREA' as const],
        pin: null,
        entrance_street: null,
        reported_entrance_id: null,
        note: null,
        image_path: `/contributions/${id}/photo`,
        width: 10,
        height: 10,
        checks: { captured_at_source: 'UPLOAD_TIME' as const, exif_gps_present: false, exif_distance_m: null, flags: [] },
        redaction: { detector: 'fixture', faces: 0, plates: 0, processed_at: T0.toISOString() },
        original: { retained: true, delete_by: new Date(T0.getTime() + 86_400_000).toISOString(), deleted_at: null },
        entrance_id: null,
      };
      await store.create(contribution(id, { kind: 'PHOTO', status: 'PENDING_MODERATION', condition: null, photo }));
      expect((await store.originalsDue(T0)).map((c) => c.id)).not.toContain(id);
      expect((await store.originalsDue(new Date(T0.getTime() + 2 * 86_400_000))).map((c) => c.id)).toContain(id);
    });

    it('validations, contributors, operator flags', async () => {
      const { store } = make();
      const acct = `acct-${randomUUID()}`;
      const target = { kind: 'CONTRIBUTION' as const, id: `c-${randomUUID()}` };
      await store.addValidation({ id: randomUUID(), account_id: acct, target, verdict: 'ENTRANCE_CORRECT', note: null, created_at: T0.toISOString() });
      await store.addValidation({ id: randomUUID(), account_id: `${acct}-2`, target, verdict: 'ENTRANCE_WRONG', note: 'gate moved', created_at: new Date(T0.getTime() + 1).toISOString() });
      expect((await store.validationsFor(target)).map((v) => v.verdict)).toEqual(['ENTRANCE_CORRECT', 'ENTRANCE_WRONG']);
      expect(await store.validationsSince(acct, T0)).toBe(1);
      expect(await store.validationsFor({ kind: 'ENTRANCE', facility_id: 'f', entrance_id: 'e' })).toEqual([]);

      expect((await store.contributor(acct)).state).toBe('NEW');
      await store.setContributor({ account_id: acct, state: 'ESTABLISHED', changed_by: 'mod', changed_at: T0.toISOString(), reason: 'ok' });
      expect((await store.contributor(acct)).state).toBe('ESTABLISHED');

      const fac = `fac-${randomUUID()}`;
      const flagId = randomUUID();
      await store.addFlag({ id: flagId, facility_id: fac, organization: 'Op', contact: 'ops@example.com', contribution_id: null, reason: 'INACCURATE', details: 'Gate hours are wrong here', status: 'OPEN', decision: null, created_at: T0.toISOString() });
      expect(await store.countFlagsSince(fac, T0)).toBe(1);
      expect((await store.flags('OPEN')).map((f) => f.id)).toContain(flagId);
      const decided = await store.updateFlag(flagId, (f) => ({ ...f, status: 'DISMISSED', decision: { moderator: 'mod', reason: 'accurate', decided_at: T0.toISOString() } }));
      expect(decided.status).toBe('DISMISSED');
      expect((await store.getFlag(flagId))!.decision).toMatchObject({ moderator: 'mod' });
    });

    it('the moderation log is append-only', async () => {
      const h = make();
      const subject = `c-${randomUUID()}`;
      const id = randomUUID();
      await h.store.log({ id, at: T0.toISOString(), actor: 'mod', action: 'CONTRIBUTION_APPROVE', subject: { kind: 'CONTRIBUTION', id: subject }, facility_id: null, reason: 'ok' });
      expect((await h.store.logEntries({ subjectId: subject })).map((e) => e.action)).toEqual(['CONTRIBUTION_APPROVE']);
      if (h.tamperLog) await expect(h.tamperLog(id)).rejects.toThrow(/append-only/);
    });

    it('facility entrances: add, flag, retire (one primary throughout) and notes', async () => {
      const h = make();
      const f = await h.facility();
      const drv: TruckEntrance = {
        id: `drv-${randomUUID()}`,
        coords: { lng: -74.1512, lat: 40.6912 },
        street: 'Port St',
        is_primary: false,
        verified_by: 'moderator mod-1',
        verified_at: T0.toISOString(),
        source: 'DRIVER_VERIFIED',
        notes: null,
        last_confirmed_at: T0.toISOString(),
        review: null,
        contribution_id: `c-${randomUUID()}`,
        decayed_at: null,
      };
      let next = await h.repo.updateEntrances(f.id, (es) => withPrimary([...es, drv], drv.id));
      expect(next.truck_entrances.find((e) => e.is_primary)!.id).toBe(drv.id);
      const read = (await h.repo.facility(f.id))!;
      expect(read.truck_entrances.find((e) => e.id === drv.id)).toEqual({ ...drv, is_primary: true });
      expect(navigationTarget(read)).toMatchObject({ kind: 'VERIFIED_ENTRANCE', entrance_id: drv.id });

      next = await h.repo.updateEntrances(f.id, (es) => es.map((e) => (e.id === drv.id ? flagEntrance(e, 'REPORTED_MOVED_OR_CLOSED', { kind: 'CONTRIBUTION', id: 'c-r' }, T0) : e)));
      const flagged = (await h.repo.facility(f.id))!;
      expect(flagged.truck_entrances.find((e) => e.id === drv.id)!.review).toEqual({ state: 'NEEDS_REVIEW', reason: 'REPORTED_MOVED_OR_CLOSED', reported_at: T0.toISOString(), raised_by: { kind: 'CONTRIBUTION', id: 'c-r' } });
      expect(navigationTarget(flagged).kind).toBe('ADDRESS_POINT');

      next = await h.repo.updateEntrances(f.id, (es) => withPrimary(es.filter((e) => e.id !== drv.id)));
      expect(next.truck_entrances).toHaveLength(1);
      expect((await h.repo.facility(f.id))!.truck_entrances[0]!.is_primary).toBe(true);
      // Two primaries are refused (schema), and nothing is written.
      await expect(h.repo.updateEntrances(f.id, (es) => [...es, { ...drv, is_primary: true }])).rejects.toThrow();
      expect((await h.repo.facility(f.id))!.truck_entrances).toHaveLength(1);

      await h.repo.addNote(f.id, { text: 'Check-in: window 2', source: 'DRIVER_VERIFIED', created_at: T0.toISOString() });
      expect((await h.repo.facility(f.id))!.notes).toEqual([{ text: 'Check-in: window 2', source: 'DRIVER_VERIFIED', created_at: T0.toISOString() }]);
      await expect(h.repo.addNote(`missing-${randomUUID()}`, { text: 'x', source: 'DRIVER_VERIFIED', created_at: T0.toISOString() })).rejects.toThrow(/not found/);
    });

    it('end to end on this store: moderator-verified pin → dispute → uphold → decay', async () => {
      const h = make();
      const f = await h.facility();
      const config = loadConfig('test');
      let now = new Date(T0);
      const svc = new ContributionService({
        config,
        repo: h.repo,
        store: h.store,
        images: new MemoryImageStore(),
        pipeline: new PhotoPipeline(config.contributions.photo, new FixtureDetector()),
        zones: NoPhotoZones.load(config.contributions.noPhotoZoneFiles),
        now: () => now,
      });
      const sharp = (await import('sharp')).default;
      const jpeg = await sharp({ create: { width: 64, height: 48, channels: 3, background: '#777777' } }).jpeg().toBuffer();
      const acct = `acct-${randomUUID()}`;
      const c = await svc.submitPhoto(
        acct,
        { facility_id: f.id, labels: ['TRUCK_ENTRANCE'], pin: { lng: -74.1512, lat: 40.6912 }, entrance_street: 'Port St', entrance_id: null, note: null, captured_at: null, image_base64: jpeg.toString('base64'), taken_at: null, vehicle_state: 'PARKED' },
        null,
      );
      await svc.decide(c.id, { decision: 'APPROVE', moderator: 'mod-1', reason: 'Clear photo of the gate' });
      let read = (await h.repo.facility(f.id))!;
      const entranceId = `drv-${c.id}`;
      expect(navigationTarget(read)).toMatchObject({ kind: 'VERIFIED_ENTRANCE', entrance_id: entranceId });
      expect((await svc.contributor(acct)).state).toBe('ESTABLISHED');

      const reporter = `acct-${randomUUID()}`;
      await svc.submitPhoto(
        reporter,
        { facility_id: f.id, labels: ['ENTRANCE_MOVED_CLOSED'], pin: null, entrance_street: null, entrance_id: null, note: null, captured_at: null, image_base64: jpeg.toString('base64'), taken_at: null, vehicle_state: 'PARKED' },
        null,
      );
      read = (await h.repo.facility(f.id))!;
      expect(read.truck_entrances.find((e) => e.id === entranceId)!.review?.reason).toBe('REPORTED_MOVED_OR_CLOSED');
      expect(navigationTarget(read).kind).toBe('ADDRESS_POINT');

      await svc.decideEntrance(f.id, entranceId, { decision: 'UPHOLD', moderator: 'mod-2', reason: 'Open as usual' });
      read = (await h.repo.facility(f.id))!;
      expect(navigationTarget(read)).toMatchObject({ kind: 'VERIFIED_ENTRANCE', entrance_id: entranceId });
      expect((await svc.mine(reporter))[0]!.status).toBe('REJECTED');

      now = new Date(T0.getTime() + 366 * 86_400_000);
      const report = await svc.maintenance();
      expect(report.decayed_entrances.map((d) => d.entrance_id)).toContain(entranceId);
      read = (await h.repo.facility(f.id))!;
      expect(read.truck_entrances.find((e) => e.id === entranceId)).toMatchObject({ source: 'UNVERIFIED' });
      expect(navigationTarget(read).kind).toBe('ADDRESS_POINT');
      expect((await svc.log({ facilityId: f.id })).map((e) => e.action)).toEqual(expect.arrayContaining(['ENTRANCE_VERIFIED', 'ENTRANCE_UPHOLD', 'ENTRANCE_DECAYED']));
    });
  });
}

const freshFacility = (): Facility => {
  const id = `fac-${randomUUID()}`;
  return {
    ...baseFacility,
    id,
    name: 'Store Test Warehouse',
    kind: 'WAREHOUSE',
    address_location: { lng: -74.15, lat: 40.69 },
    truck_entrances: [{ ...baseFacility.truck_entrances[0]!, id: `${id}-dock`, source: 'UNVERIFIED', verified_by: null, verified_at: null }],
    verification_state: 'UNVERIFIED',
  };
};

behaviour('memory', () => {
  const repo = new MemoryRepository([]);
  const byId = (repo as unknown as { byId: Map<string, Facility> }).byId;
  return {
    store: new MemoryContributionStore(),
    repo,
    async facility() {
      const f = freshFacility();
      byId.set(f.id, f);
      return f;
    },
  };
});

const url = process.env.PG_IT_URL;
if (url) {
  const pool = new pg.Pool({ connectionString: url, max: 4 });
  afterAll(() => pool.end());
  behaviour('postgres', () => ({
    store: new PgContributionStore(pool),
    repo: new PgRepository(pool),
    async facility() {
      const f = freshFacility();
      const e = f.truck_entrances[0]!;
      await pool.query(
        `INSERT INTO facilities (id, name, kind, geom, street_address, verification_state, requires_twic) VALUES ($1,$2,$3, ST_SetSRID(ST_MakePoint($4,$5),4326)::geography, $6, $7, false)`,
        [f.id, f.name, f.kind, f.address_location!.lng, f.address_location!.lat, f.street_address, f.verification_state],
      );
      await pool.query(`INSERT INTO truck_entrances (id, facility_id, geom, street, is_primary, source) VALUES ($1,$2, ST_SetSRID(ST_MakePoint($3,$4),4326)::geography, $5, true, 'UNVERIFIED')`, [
        e.id,
        f.id,
        e.coords.lng,
        e.coords.lat,
        e.street,
      ]);
      return f;
    },
    async tamperLog(id: string) {
      await pool.query(`UPDATE moderation_log SET doc = '{}'::jsonb WHERE id = $1`, [id]);
    },
  }));
} else {
  describe.skip('Phase 10 stores: postgres (set PG_IT_URL — make test-pg)', () => {
    it('skipped', () => undefined);
  });
}

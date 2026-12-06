/**
 * Phase 11 store behaviour, run against memory and (opt-in) Postgres + PostGIS so both
 * implementations stay equivalent. Set PG_IT_URL to a migrated database — `make test-pg`.
 * Every Postgres run uses fresh ids, so it never touches existing rows.
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import type { TracePoint } from '../src/ports/dwell.js';
import { MemoryPortStore, PgPortStore, type PortStore, type TrackingSessionRow } from '../src/ports/store.js';

const T0 = Date.parse('2026-12-06T12:00:00.000Z');
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();

interface Harness {
  store: PortStore;
  /** A fresh facility id that exists (observations reference facilities). */
  facility(): Promise<string>;
}

function session(over: Partial<TrackingSessionRow> = {}): TrackingSessionRow {
  return {
    id: `s-${randomUUID()}`,
    account_id: `acct-${randomUUID()}`,
    terminal_id: 'fac-x',
    move_id: null,
    state: 'ACTIVE',
    started_at: at(0),
    expires_at: at(8 * 60),
    ended_at: null,
    zone: { center: { lng: -74.1, lat: 40.67 }, radius_m: 2000 },
    contributed: false,
    ...over,
  };
}

const point = (min: number): TracePoint => ({ t: at(min), lng: -74.1, lat: 40.67 + min * 1e-4, accuracy_m: min % 2 ? null : 5 });

function behaviour(name: string, make: () => Harness) {
  describe(`Phase 11 stores: ${name}`, () => {
    it('anonymous observations and corrections: add, read by facility and time', async () => {
      const { store, facility } = make();
      const a = await facility();
      const b = await facility();
      await store.addObservation({ facility_id: a, observed_at: at(-200), wait_minutes: 50, source: 'DRIVER_REPORT' });
      await store.addObservation({ facility_id: a, observed_at: at(-10), wait_minutes: 30, source: 'GEOFENCE_DWELL' });
      await store.addObservation({ facility_id: b, observed_at: at(-5), wait_minutes: 20, source: 'DRIVER_GATE_TIMES' });
      expect(await store.observations([a], new Date(T0 - 60 * 60_000))).toEqual([{ facility_id: a, observed_at: at(-10), wait_minutes: 30, source: 'GEOFENCE_DWELL' }]);
      expect((await store.observations([a, b], new Date(T0 - 300 * 60_000))).map((o) => o.wait_minutes).sort()).toEqual([20, 30, 50]);
      expect(await store.observations([], new Date(0))).toEqual([]);
      await store.addCorrection({ facility_id: a, at: at(-3), kind: 'STOPPED' });
      expect(await store.corrections([a], new Date(T0 - 60 * 60_000))).toEqual([{ facility_id: a, at: at(-3), kind: 'STOPPED' }]);
      expect(await store.corrections([b], new Date(0))).toEqual([]);
    });

    it('tracking sessions: one active per account, closed once, points kept in order', async () => {
      const { store, facility } = make();
      const terminal = await facility();
      const s = session({ terminal_id: terminal });
      await store.createSession(s);
      await expect(store.createSession(session({ account_id: s.account_id, terminal_id: terminal }))).rejects.toThrow();
      expect(await store.session(s.id)).toEqual(s);
      expect(await store.activeSession(s.account_id)).toEqual(s);
      expect(await store.sessionsStartedSince(s.account_id, new Date(T0 - 1000))).toBe(1);
      await store.addPoints(s.id, [point(3), point(1), point(2)]);
      await store.addPoints(s.id, []);
      expect(await store.countPoints(s.id)).toBe(3);
      expect((await store.points(s.id)).map((p) => p.t)).toEqual([at(1), at(2), at(3)]);
      expect((await store.points(s.id))[0]).toEqual(point(1));
      // Whoever closes first gets the row; the second close is a no-op.
      const closed = await store.closeSession(s.id, 'STOPPED', at(40));
      expect(closed).toMatchObject({ state: 'STOPPED', ended_at: at(40) });
      expect(await store.closeSession(s.id, 'EXPIRED', at(41))).toBeNull();
      await store.markContributed(s.id);
      expect(await store.session(s.id)).toMatchObject({ state: 'STOPPED', contributed: true });
      expect(await store.activeSession(s.account_id)).toBeNull();
    });

    it('overdue sessions are found for expiry', async () => {
      const { store, facility } = make();
      const terminal = await facility();
      const due = session({ terminal_id: terminal, expires_at: at(60) });
      const notYet = session({ terminal_id: terminal, expires_at: at(600) });
      await store.createSession(due);
      await store.createSession(notYet);
      const ids = (await store.overdueSessions(new Date(T0 + 61 * 60_000))).map((s) => s.id);
      expect(ids).toContain(due.id);
      expect(ids).not.toContain(notYet.id);
    });

    it('gate arrivals pair once with "cleared" (the latest in range), then are gone', async () => {
      const { store, facility } = make();
      const f = await facility();
      const acct = `acct-${randomUUID()}`;
      await store.addArrival({ account_id: acct, facility_id: f, at: at(-30) });
      await store.addArrival({ account_id: acct, facility_id: f, at: at(-20) });
      expect(await store.takeArrival(acct, f, new Date(T0 - 600 * 60_000))).toEqual({ account_id: acct, facility_id: f, at: at(-20) });
      expect(await store.takeArrival(acct, f, new Date(T0 - 600 * 60_000))).toBeNull();
      await store.addArrival({ account_id: acct, facility_id: f, at: at(-700) });
      expect(await store.takeArrival(acct, f, new Date(T0 - 600 * 60_000))).toBeNull(); // too old to pair (and consumed)
    });

    it('purge deletes closed raw sessions + points before retention and stale arrivals; active sessions and observations stay', async () => {
      const { store, facility } = make();
      const f = await facility();
      const old = session({ terminal_id: f, started_at: at(-31 * 24 * 60), expires_at: at(-31 * 24 * 60 + 480) });
      const active = session({ terminal_id: f });
      await store.createSession(old);
      await store.addPoints(old.id, [point(1), point(2)]);
      await store.closeSession(old.id, 'STOPPED', at(-31 * 24 * 60 + 60));
      await store.createSession(active);
      await store.addPoints(active.id, [point(1)]);
      await store.addArrival({ account_id: active.account_id, facility_id: f, at: at(-700) });
      await store.addObservation({ facility_id: f, observed_at: at(-31 * 24 * 60), wait_minutes: 40, source: 'GEOFENCE_DWELL' });
      const counts = await store.purge({ rawBefore: new Date(T0 - 30 * 86_400_000), arrivalsBefore: new Date(T0 - 600 * 60_000) });
      expect(counts.sessions).toBeGreaterThanOrEqual(1);
      expect(counts.points).toBeGreaterThanOrEqual(2);
      expect(counts.gateEvents).toBeGreaterThanOrEqual(1);
      expect(await store.session(old.id)).toBeNull();
      expect(await store.points(old.id)).toEqual([]);
      expect(await store.session(active.id)).not.toBeNull();
      expect(await store.countPoints(active.id)).toBe(1);
      expect(await store.observations([f], new Date(0))).toHaveLength(1);
    });
  });
}

behaviour('memory', () => ({ store: new MemoryPortStore(), facility: async () => `fac-${randomUUID()}` }));

const url = process.env.PG_IT_URL;
if (url) {
  const pool = new pg.Pool({ connectionString: url, max: 4 });
  afterAll(() => pool.end());
  behaviour('postgres', () => ({
    store: new PgPortStore(pool),
    async facility() {
      const id = `fac-${randomUUID()}`;
      await pool.query(
        `INSERT INTO facilities (id, name, kind, geom, street_address, verification_state, requires_twic) VALUES ($1, 'Port store fixture', 'PORT_TERMINAL', ST_SetSRID(ST_MakePoint(-74.1, 40.67), 4326)::geography, '1 Fixture Way', 'VERIFIED', true)`,
        [id],
      );
      return id;
    },
  }));
} else {
  describe.skip('Phase 11 stores: postgres (set PG_IT_URL — make test-pg)', () => {
    it('skipped', () => undefined);
  });
}

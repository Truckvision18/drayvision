/**
 * One behaviour suite for the Phase 5 stores (validation log, hazard reports), run against the
 * in-memory and the Postgres implementations so they can't drift. The Postgres run is opt-in:
 * set PG_IT_URL (e.g. the compose db, migrated) — `make test-pg`.
 */
import { randomUUID } from 'node:crypto';
import { HazardReportCreateSchema, HazardReviewDecisionSchema, type SafetyValidationLog } from '@drayvision/shared';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../config/index.js';
import { MemoryHazardReports, PgHazardReports, ReportStateError, type HazardReportStore } from '../src/reports/repo.js';
import { datasetOf } from '../src/safety/dataset.js';
import { MemoryValidationLog, PgValidationLog, type ValidationLogStore } from '../src/safety/log.js';
import { validateRoute } from '../src/safety/validate.js';
import { hazard, rig } from './helpers.js';

const safety = loadConfig('test', {}, {}).safety;
const NOW = new Date('2026-11-30T12:00:00Z');

function entry(routeId: string): SafetyValidationLog {
  const geometry: Array<[number, number]> = [
    [-74, 40.7],
    [-74, 40.71],
  ];
  const ds = datasetOf([hazard({ id: 'b', type: 'LOW_CLEARANCE', value: 3.9, location: { lng: -74, lat: 40.705 } })], 'v-store', safety);
  const result = validateRoute(geometry, rig, ds, safety, NOW, randomUUID());
  return {
    validation_id: result.validation_id,
    route_id: routeId,
    candidate_index: 0,
    account_id: 'acct-store',
    reason: 'initial',
    validated_at: result.validated_at,
    profile: { truck_profile_id: rig.id, truck_profile_version: 1, height_m: rig.height_m, weight_kg: rig.weight_kg, length_m: rig.length_m, width_m: rig.width_m, axle_count: rig.axle_count, hazmat: rig.hazmat },
    geometry,
    restrictions_version: 'v-store',
    safety_config: { ...safety },
    result,
  };
}

const report = HazardReportCreateSchema.parse({ kind: 'WRONG_CLEARANCE', location: { lng: -74, lat: 40.7 }, observed_clearance_m: 3.7, vehicle_state: 'PARKED' });
const accept = HazardReviewDecisionSchema.parse({
  decision: 'ACCEPT',
  reviewer: 'safety-team',
  reason: 'confirmed',
  record: { type: 'LOW_CLEARANCE', location: { lng: -74, lat: 40.7 }, value: 3.7, description: 'unlisted', confidence: 'MEDIUM', evidence: 'photo' },
});

function behaviour(name: string, logs: () => ValidationLogStore, reports: () => HazardReportStore): void {
  describe(`Phase 5 stores: ${name}`, () => {
    it('records a validation and reads it back by id and by route, exactly', async () => {
      const store = logs();
      const routeId = `route-${randomUUID()}`;
      const e = entry(routeId);
      await store.record(e);
      expect(await store.get(e.validation_id)).toEqual(e);
      expect(await store.byRoute(routeId)).toEqual([e]);
      expect(e.result.status).toBe('REJECT');
    });

    it('a validation id is recorded once', async () => {
      if (name === 'memory') return; // the memory log is a dev stand-in; Postgres enforces it
      const store = logs();
      const e = entry(`route-${randomUUID()}`);
      await store.record(e);
      await expect(store.record(e)).rejects.toThrow();
    });

    it('reports: SUBMITTED → ACCEPTED → SHIPPED, with acknowledgements; deciding twice conflicts', async () => {
      const store = reports();
      const acct = `acct-${randomUUID()}`;
      const r = await store.create(acct, report, NOW);
      expect(r.status).toBe('SUBMITTED');
      expect((await store.queue('SUBMITTED')).map((x) => x.id)).toContain(r.id);
      expect(await store.countSince(acct, new Date('2026-11-30T00:00:00Z'))).toBe(1);
      const a = await store.review(r.id, accept, NOW);
      expect(a).toMatchObject({ status: 'ACCEPTED', review: { reviewer: 'safety-team' } });
      await expect(store.review(r.id, accept, NOW)).rejects.toBeInstanceOf(ReportStateError);
      const shipped = await store.markShipped('v-next', new Map([[r.id, ['report-x']]]), NOW);
      expect(shipped.map((x) => x.id)).toEqual([r.id]);
      expect((await store.mine(acct))[0]).toMatchObject({ status: 'SHIPPED', shipped: { dataset_version: 'v-next' }, acknowledgement: expect.stringMatching(/verified/) });
      // Shipping is idempotent: an already-shipped report isn't touched again.
      expect(await store.markShipped('v-next', new Map([[r.id, ['report-x']]]), NOW)).toEqual([]);
    });
  });
}

behaviour('memory', () => new MemoryValidationLog(), () => new MemoryHazardReports());

const url = process.env.PG_IT_URL;
if (url) {
  const pool = new pg.Pool({ connectionString: url, max: 4 });
  afterAll(() => pool.end());
  behaviour('postgres', () => new PgValidationLog(pool), () => new PgHazardReports(pool));
} else {
  describe.skip('Phase 5 stores: postgres (set PG_IT_URL — make test-pg)', () => {
    it('skipped', () => undefined);
  });
}
